import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { redactSensitiveText } from '../../domain/secret-sanitizer.js'
import { AGENT_EVAL_VERSION } from './agent-eval-version.js'

// A published Braid installs uv, a 55 MB binary only analysis uses, on first analysis use instead
// of with Braid. Its build defines the pinned version (scripts/build-bundle.mjs); unbundled code
// has no such global and resolves the devDependency.
declare const __BRAID_ON_DEMAND_PACKAGE_VERSIONS__: Readonly<Record<string, string>> | undefined

const ON_DEMAND_UV_VERSION =
  typeof __BRAID_ON_DEMAND_PACKAGE_VERSIONS__ === 'undefined'
    ? undefined
    : __BRAID_ON_DEMAND_PACKAGE_VERSIONS__['@dataiku/uv']

const AGENT_EVAL_RPC_VERSION = AGENT_EVAL_VERSION
const PYTHON_VERSION = '3.12'
// Resolve the Python cohort after the pinned RPC wheel and source archive were published.
// Move this past the last artifact upload whenever the agent-eval pin changes:
// https://pypi.org/pypi/agent-eval-rpc/<AGENT_EVAL_VERSION>/json
// agent-eval-rpc 3.0.6: wheel 2026-12-06T09:46:50.818380Z, sdist 2026-12-06T09:46:52.467593Z.
const RESOLUTION_CUTOFF = '2026-12-06T09:46:53Z'
const RUNTIME_PROBE = [
  'import importlib.metadata',
  'import sys',
  'import agent_eval_rpc.dspy_rlm_bridge',
  'import dspy',
  `assert sys.version_info[:2] == (${PYTHON_VERSION.replace('.', ', ')})`,
  `assert importlib.metadata.version("agent-eval-rpc") == "${AGENT_EVAL_RPC_VERSION}"`,
].join('\n')

const SUPPORTED_TARGETS = new Set([
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
  'win32-arm64',
  'win32-ia32',
  'win32-x64',
])

type PackageResolver = (specifier: string) => string

export interface ManagedAnalysisRuntimeOptions {
  readonly platform?: NodeJS.Platform
  readonly architecture?: string
  readonly resolvePackage?: PackageResolver
}

export interface ManagedAnalysisRunner {
  readonly command: string
  readonly args: readonly string[]
  readonly launcherProbeArgs: readonly string[]
  readonly runtimeProbeArgs: readonly string[]
}

function environmentArgs(launcher: string): readonly string[] {
  return [
    launcher,
    'run',
    '--no-project',
    '--no-config',
    '--no-env-file',
    '--isolated',
    '--managed-python',
    '--python',
    PYTHON_VERSION,
    '--with',
    `agent-eval-rpc[dspy]==${AGENT_EVAL_RPC_VERSION}`,
    '--exclude-newer',
    RESOLUTION_CUTOFF,
    '--default-index',
    'https://pypi.org/simple',
    '--keyring-provider',
    'disabled',
    '--color',
    'never',
    '--no-progress',
    'python',
  ]
}

function supportedTarget(options: ManagedAnalysisRuntimeOptions): boolean {
  const platform = options.platform ?? process.platform
  const architecture = options.architecture ?? process.arch
  return SUPPORTED_TARGETS.has(`${platform}-${architecture}`)
}

/** Resolve the installed uv launcher and its immutable Agent Eval invocation. */
export function managedAnalysisRunner(
  options: ManagedAnalysisRuntimeOptions = {},
): ManagedAnalysisRunner | undefined {
  if (!supportedTarget(options)) return undefined

  const resolvePackage = options.resolvePackage ?? createRequire(import.meta.url).resolve
  let launcher: string
  try {
    launcher = resolvePackage('@dataiku/uv/bin.cjs')
  } catch {
    return undefined
  }

  const environment = environmentArgs(launcher)
  return {
    command: process.execPath,
    args: [...environment, '-m', 'agent_eval_rpc.dspy_rlm_bridge'],
    launcherProbeArgs: [launcher, '--version'],
    runtimeProbeArgs: [...environment, '-c', RUNTIME_PROBE],
  }
}

/** Where a published Braid keeps the uv it installed on first analysis use. */
export function managedUvDirectory(version: string, environment = process.env): string {
  return join(environment.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'braid', `uv-${version}`)
}

/** npm's own CLI beside this Node, as installs from nodejs.org, nvm, and Homebrew lay it out. */
function npmCommand(): { readonly file: string; readonly args: readonly string[] } {
  const cli = join(
    dirname(process.execPath),
    '..',
    'lib',
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  )
  return existsSync(cli) ? { file: process.execPath, args: [cli] } : { file: 'npm', args: [] }
}

/**
 * Install `@dataiku/uv@<version>` into `directory` with the user's npm and return its launcher.
 * npm installs into a staging directory that is renamed into place, so concurrent first uses
 * share one complete installation.
 */
export async function installManagedUv(options: {
  readonly version: string
  readonly directory: string
  readonly environment?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
}): Promise<string> {
  const launcher = join(options.directory, 'node_modules', '@dataiku', 'uv', 'bin.cjs')
  if (existsSync(launcher)) return launcher
  await mkdir(dirname(options.directory), { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(`${options.directory}.partial-`)
  try {
    const npm = npmCommand()
    const args = [
      ...npm.args,
      'install',
      '--prefix',
      staging,
      '--no-save',
      '--no-package-lock',
      '--no-audit',
      '--no-fund',
      '--loglevel=error',
      `@dataiku/uv@${options.version}`,
    ]
    await new Promise<void>((resolve, reject) => {
      const child = spawn(npm.file, args, {
        env: options.environment ?? process.env,
        shell: false,
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      let stderr = ''
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        stderr = `${stderr}${chunk}`.slice(-4_096)
      })
      child.once('error', reject)
      child.once('close', (code) => {
        if (code === 0) return resolve()
        const cause = stderr.trim().split('\n').at(-1) ?? ''
        reject(new Error(redactSensitiveText(`npm exited ${String(code)}: ${cause}`, 1_024)))
      })
    })
    try {
      await rename(staging, options.directory)
    } catch (error) {
      // Another first use finished its installation first.
      if (!existsSync(launcher)) throw error
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  if (!existsSync(launcher)) throw new Error(`npm installed no uv launcher in ${options.directory}`)
  return launcher
}

/** The managed runner and whether its uv is still to be installed on the first analysis. */
export interface ManagedAnalysisRunnerState {
  readonly runner: ManagedAnalysisRunner | undefined
  readonly uvPending: boolean
}

/**
 * The managed runner. A published Braid uses the uv it installed on the first analysis, and with
 * `install` installs it now if it has none; without `install` it names where uv will be and says
 * it is pending. Unbundled code uses the uv devDependency.
 */
export async function ensureManagedAnalysisRunner(
  options: ManagedAnalysisRuntimeOptions & {
    readonly install: boolean
    readonly environment?: NodeJS.ProcessEnv
    readonly signal?: AbortSignal
  },
): Promise<ManagedAnalysisRunnerState> {
  if (ON_DEMAND_UV_VERSION === undefined || !supportedTarget(options))
    return { runner: managedAnalysisRunner(options), uvPending: false }
  const environment = options.environment ?? process.env
  const directory = managedUvDirectory(ON_DEMAND_UV_VERSION, environment)
  const planned = join(directory, 'node_modules', '@dataiku', 'uv', 'bin.cjs')
  const launcher = options.install
    ? await installManagedUv({
        version: ON_DEMAND_UV_VERSION,
        directory,
        environment,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
    : planned
  return {
    runner: managedAnalysisRunner({ ...options, resolvePackage: () => launcher }),
    uvPending: !existsSync(launcher),
  }
}
