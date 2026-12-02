import { spawn } from 'node:child_process'
import { accessSync, closeSync, constants, mkdirSync, openSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { CLI_BRIDGE_MISSING_NOTICE, CLI_BRIDGE_SETUP_URL } from '../../domain/cli-bridge-setup.js'
import { appendHealthPath, stripCliBridgeVersion } from './production-connection-endpoints.js'

/** Backends Braid asks a bridge it starts to serve, unless BRIDGE_BACKENDS says otherwise. */
const STARTED_BRIDGE_BACKENDS = 'claude,codex,opencode,pi'
const PROBE_TIMEOUT_MS = 1_500
const POLL_INTERVAL_MS = 200
export const DEFAULT_LOCAL_BRIDGE_START_TIMEOUT_MS = 30_000

export type LocalCliBridgeOutcome =
  /** The endpoint is not a loopback HTTP address, so Braid never starts anything for it. */
  | { readonly status: 'remote' }
  /** Something already answers; Braid leaves it alone. */
  | { readonly status: 'answering' }
  | { readonly status: 'started' }
  | { readonly status: 'missing'; readonly notice: string }
  | { readonly status: 'failed'; readonly notice: string }

export interface LocalCliBridgeLaunchOptions {
  /** Braid's data directory; the started bridge logs and keeps its data under `cli-bridge/`. */
  readonly dataDirectory: string
  readonly environment?: NodeJS.ProcessEnv
  readonly fetch?: typeof fetch
  readonly startTimeoutMs?: number
}

interface LoopbackTarget {
  readonly healthUrl: string
  readonly host: string
  readonly port: string
}

function loopbackTarget(endpoint: string): LoopbackTarget | undefined {
  let url: URL
  try {
    url = new URL(stripCliBridgeVersion(endpoint))
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:') return undefined
  const hostname = url.hostname.replace(/^\[|\]$/gu, '').toLowerCase()
  const host =
    hostname === 'localhost'
      ? '127.0.0.1'
      : hostname === '::1' || /^127(?:\.\d{1,3}){3}$/u.test(hostname)
        ? hostname
        : undefined
  if (host === undefined) return undefined
  return {
    healthUrl: appendHealthPath(url.toString()),
    host,
    port: url.port === '' ? '80' : url.port,
  }
}

/** Any HTTP answer means a bridge, or something else, owns the address. */
async function answers(healthUrl: string, request: typeof fetch): Promise<boolean> {
  try {
    const response = await request(healthUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    await response.body?.cancel().catch(() => undefined)
    return true
  } catch {
    return false
  }
}

function executableOnPath(name: string, environment: NodeJS.ProcessEnv): string | undefined {
  for (const directory of (environment.PATH ?? '').split(delimiter)) {
    if (directory === '' || !isAbsolute(directory)) continue
    const candidate = join(directory, name)
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Not an executable file in this directory; keep searching PATH.
    }
  }
  return undefined
}

function bridgeEnvironment(
  environment: NodeJS.ProcessEnv,
  target: LoopbackTarget,
  bridgeDirectory: string,
): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(environment).filter(([key]) => !key.startsWith('BRAID_')),
  )
  return {
    ...inherited,
    BRIDGE_HOST: target.host,
    BRIDGE_PORT: target.port,
    BRIDGE_BACKENDS: environment.BRIDGE_BACKENDS?.trim() || STARTED_BRIDGE_BACKENDS,
    BRIDGE_DATA_DIR: environment.BRIDGE_DATA_DIR?.trim() || join(bridgeDirectory, 'data'),
  }
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Starts `cli-bridge` from PATH when nothing answers on a loopback endpoint.
 *
 * The started bridge is detached and outlives Braid: it may hold native sessions a later
 * Braid resumes, and another Braid window may be using it. Braid never stops a bridge.
 */
export async function ensureLocalCliBridge(
  endpoint: string,
  options: LocalCliBridgeLaunchOptions,
): Promise<LocalCliBridgeOutcome> {
  const target = loopbackTarget(endpoint)
  if (target === undefined) return { status: 'remote' }
  const request = options.fetch ?? globalThis.fetch
  if (await answers(target.healthUrl, request)) return { status: 'answering' }
  const environment = options.environment ?? process.env
  const executable = executableOnPath('cli-bridge', environment)
  if (executable === undefined) return { status: 'missing', notice: CLI_BRIDGE_MISSING_NOTICE }

  const bridgeDirectory = join(options.dataDirectory, 'cli-bridge')
  let exited = false
  try {
    mkdirSync(bridgeDirectory, { recursive: true, mode: 0o700 })
    const log = openSync(join(bridgeDirectory, 'cli-bridge.log'), 'a', 0o600)
    try {
      const child = spawn(executable, [], {
        cwd: bridgeDirectory,
        detached: true,
        stdio: ['ignore', log, log],
        env: bridgeEnvironment(environment, target, bridgeDirectory),
      })
      child.once('error', () => {
        exited = true
      })
      child.once('exit', () => {
        exited = true
      })
      child.unref()
    } finally {
      closeSync(log)
    }
  } catch {
    return {
      status: 'failed',
      notice: `CLI Bridge could not be started; see cli-bridge/cli-bridge.log in Braid's data directory. Setup: ${CLI_BRIDGE_SETUP_URL}`,
    }
  }

  const timeoutMs = options.startTimeoutMs ?? DEFAULT_LOCAL_BRIDGE_START_TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    // A bridge another process started on the same port also counts.
    if (await answers(target.healthUrl, request)) return { status: 'started' }
    if (exited) break
    await delay(POLL_INTERVAL_MS)
  }
  return {
    status: 'failed',
    notice: exited
      ? `CLI Bridge exited while starting; see cli-bridge/cli-bridge.log in Braid's data directory. Setup: ${CLI_BRIDGE_SETUP_URL}`
      : `CLI Bridge did not answer within ${Math.round(timeoutMs / 1000)} s; see cli-bridge/cli-bridge.log in Braid's data directory.`,
  }
}
