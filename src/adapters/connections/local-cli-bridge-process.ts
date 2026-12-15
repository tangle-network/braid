import { execFile, spawn } from 'node:child_process'
import {
  accessSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
} from 'node:fs'
import { connect } from 'node:net'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appendHealthPath, stripCliBridgeVersion } from './production-connection-endpoints.js'

// The processes Braid starts for a local Bridge. This module loads nothing beyond Node's own
// modules and the endpoint helper, so the entry can start the Bridge before the application
// modules load: on a clean machine those took 1.3 s, all of it added to the wait for setup.

/** The Bridge address Braid uses unless BRAID_CLI_BRIDGE_ENDPOINT names another. */
export const DEFAULT_CLI_BRIDGE_ENDPOINT = 'http://127.0.0.1:3344'
/** Backends Braid asks a bridge it starts to serve, unless BRIDGE_BACKENDS says otherwise. */
const STARTED_BRIDGE_BACKENDS = 'claude,codex,opencode,pi'
/**
 * How long a Bridge Braid starts reuses a runner's readiness probe, unless
 * BRIDGE_HEALTH_READY_CACHE_TTL_MS says otherwise. The Bridge's default, 0, runs `opencode --version`
 * and an executor check on every `GET /v1/capabilities` and `POST /v1/sessions`: 0.42 to 0.62 s each,
 * about 0.9 s of every task Braid sends. With 30 s they took 2 to 27 ms, and a fresh Bridge's first
 * task went from 3.0 to 1.9 s (Sandbox gate sandbox-17ee4e44d9f98257433f28b535223949, 2026-12-15).
 * A runner that signs out inside the window fails in its turn instead of at admission.
 */
const STARTED_BRIDGE_READY_CACHE_TTL_MS = '30000'
/** The Bridge package Braid installs beside itself. */
const CLI_BRIDGE_PACKAGE = '@tangle-network/cli-bridge'
const SEATS_TIMEOUT_MS = 25_000
const MAX_SEATS_OUTPUT_BYTES = 256 * 1024
/** A loopback address refuses or accepts at once; anything slower is left to discovery. */
const LISTENER_PROBE_TIMEOUT_MS = 250

export interface LoopbackTarget {
  readonly healthUrl: string
  readonly host: string
  readonly port: string
}

export function loopbackTarget(endpoint: string): LoopbackTarget | undefined {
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

/** How Braid starts the Bridge: the installed package's bin under Node, or `cli-bridge` on PATH. */
export interface CliBridgeCommand {
  readonly file: string
  readonly args: readonly string[]
  readonly source: 'package' | 'path'
}

/**
 * The bin of the installed Bridge package, found through the package's main export so it works
 * wherever npm placed the package (nested under Braid or hoisted beside it). The package does not
 * export its package.json, so the manifest is found by walking up from the resolved entry.
 */
function packagedBridgeBin(): string | undefined {
  let entry: string
  try {
    entry = fileURLToPath(import.meta.resolve(CLI_BRIDGE_PACKAGE))
  } catch {
    return undefined
  }
  for (let directory = dirname(entry); ; directory = dirname(directory)) {
    let manifest: unknown
    try {
      manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
    } catch {
      manifest = undefined
    }
    if (
      manifest !== null &&
      typeof manifest === 'object' &&
      (manifest as { name?: unknown }).name === CLI_BRIDGE_PACKAGE
    ) {
      const bin = (manifest as { bin?: unknown }).bin
      const relative =
        typeof bin === 'string'
          ? bin
          : bin !== null && typeof bin === 'object'
            ? (bin as Record<string, unknown>)['cli-bridge']
            : undefined
      if (typeof relative !== 'string') return undefined
      const path = resolve(directory, relative)
      try {
        return statSync(path).isFile() ? path : undefined
      } catch {
        return undefined
      }
    }
    if (dirname(directory) === directory) return undefined
  }
}

/** The installed Bridge package first, then `cli-bridge` on PATH; undefined when neither exists. */
export function resolveCliBridgeCommand(
  environment: NodeJS.ProcessEnv = process.env,
): CliBridgeCommand | undefined {
  const packaged = packagedBridgeBin()
  if (packaged !== undefined) {
    return { file: process.execPath, args: [packaged], source: 'package' }
  }
  const onPath = executableOnPath('cli-bridge', environment)
  return onPath === undefined ? undefined : { file: onPath, args: [], source: 'path' }
}

/** The environment a Bridge process inherits: everything but Braid's own settings. */
function inheritedEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment).filter(([key]) => !key.startsWith('BRAID_')),
  )
}

/** A Bridge process this Braid started; `exited` turns true if it ends or never ran. */
export interface LaunchedCliBridge {
  readonly logPath: string
  exited: boolean
}

export function cliBridgeLogPath(dataDirectory: string): string {
  return join(resolve(dataDirectory, 'cli-bridge'), 'cli-bridge.log')
}

/**
 * Starts the Bridge detached, logging under `<dataDirectory>/cli-bridge/`, and returns without
 * waiting for it to answer. Throws when its directory, log or process cannot be created.
 */
export function launchCliBridge(
  target: LoopbackTarget,
  command: CliBridgeCommand,
  dataDirectory: string,
  environment: NodeJS.ProcessEnv,
): LaunchedCliBridge {
  const bridgeDirectory = resolve(dataDirectory, 'cli-bridge')
  const launched: LaunchedCliBridge = { logPath: cliBridgeLogPath(dataDirectory), exited: false }
  mkdirSync(bridgeDirectory, { recursive: true, mode: 0o700 })
  const log = openSync(launched.logPath, 'a', 0o600)
  try {
    const child = spawn(command.file, [...command.args], {
      cwd: bridgeDirectory,
      detached: true,
      stdio: ['ignore', log, log],
      env: {
        ...inheritedEnvironment(environment),
        BRIDGE_HOST: target.host,
        BRIDGE_PORT: target.port,
        BRIDGE_BACKENDS: environment.BRIDGE_BACKENDS?.trim() || STARTED_BRIDGE_BACKENDS,
        BRIDGE_DATA_DIR: environment.BRIDGE_DATA_DIR?.trim() || join(bridgeDirectory, 'data'),
        BRIDGE_HEALTH_READY_CACHE_TTL_MS:
          environment.BRIDGE_HEALTH_READY_CACHE_TTL_MS?.trim() || STARTED_BRIDGE_READY_CACHE_TTL_MS,
      },
    })
    child.once('error', () => {
      launched.exited = true
    })
    child.once('exit', () => {
      launched.exited = true
    })
    child.unref()
  } finally {
    closeSync(log)
  }
  return launched
}

/**
 * The raw answer of `cli-bridge --seats --json` from the package installed beside Braid; undefined
 * when that Bridge is absent or did not answer. An older `cli-bridge` on PATH is not asked: it may
 * not know `--seats` and start serving instead.
 */
export function readCliBridgeSeatsOutput(
  environment: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const command = resolveCliBridgeCommand(environment)
  if (command?.source !== 'package') return Promise.resolve(undefined)
  return new Promise<string | undefined>((done) => {
    execFile(
      command.file,
      [...command.args, '--seats', '--json'],
      {
        env: inheritedEnvironment(environment),
        timeout: SEATS_TIMEOUT_MS,
        maxBuffer: MAX_SEATS_OUTPUT_BYTES,
        windowsHide: true,
      },
      (error, output) => done(error === null ? String(output) : undefined),
    )
  })
}

/** What the entry began before the application loaded, each handed to its one later reader. */
const early: {
  bridges: Map<string, LaunchedCliBridge>
  seats?: { readonly environment: NodeJS.ProcessEnv; readonly output: Promise<string | undefined> }
} = { bridges: new Map() }

function targetKey(target: LoopbackTarget): string {
  return `${target.host}:${target.port}`
}

/** True only when the address refused the connection: nothing listens there. */
function refusesConnections(target: LoopbackTarget): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: target.host, port: Number(target.port) })
    const finish = (refused: boolean) => {
      socket.destroy()
      done(refused)
    }
    socket.setTimeout(LISTENER_PROBE_TIMEOUT_MS, () => finish(false))
    socket.once('connect', () => finish(false))
    socket.once('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ECONNREFUSED'))
  })
}

/**
 * Begins what first-run setup will ask of a loopback Bridge, without waiting for either answer:
 * the read of each runner's sign-in state, and the Bridge itself when its address refuses
 * connections. Setup's own discovery still decides everything; when it finds the address
 * unreachable it waits for this process instead of starting a second one. Resolves once the
 * processes exist, in a few milliseconds, and never rejects.
 */
export async function beginLocalCliBridge(
  endpoint: string,
  options: { readonly dataDirectory: string; readonly environment?: NodeJS.ProcessEnv },
): Promise<void> {
  try {
    const target = loopbackTarget(endpoint)
    if (target === undefined) return
    const environment = options.environment ?? process.env
    // The Bridge first: its start is the longer wait.
    if (await refusesConnections(target)) {
      const command = resolveCliBridgeCommand(environment)
      if (command !== undefined) {
        try {
          early.bridges.set(
            targetKey(target),
            launchCliBridge(target, command, options.dataDirectory, environment),
          )
        } catch {
          // Setup's own discovery starts the Bridge and reports why it could not.
        }
      }
    }
    early.seats = { environment, output: readCliBridgeSeatsOutput(environment) }
  } catch {
    // Nothing was begun; setup's own discovery does all of it.
  }
}

/** The Bridge begun early for this address, once, while it is still running. */
export function takeEarlyCliBridge(target: LoopbackTarget): LaunchedCliBridge | undefined {
  const key = targetKey(target)
  const launched = early.bridges.get(key)
  early.bridges.delete(key)
  return launched === undefined || launched.exited ? undefined : launched
}

/** The seats read begun early in this environment, once; a later read asks the Bridge again. */
export function takeEarlyCliBridgeSeatsOutput(
  environment: NodeJS.ProcessEnv,
): Promise<string | undefined> | undefined {
  const seats = early.seats
  if (seats === undefined || seats.environment !== environment) return undefined
  delete early.seats
  return seats.output
}
