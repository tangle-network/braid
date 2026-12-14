import { execFile, spawn } from 'node:child_process'
import {
  accessSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLI_BRIDGE_MISSING_NOTICE, CLI_BRIDGE_SETUP_URL } from '../../domain/cli-bridge-setup.js'
import { redactSensitiveText } from '../../domain/redaction.js'
import { appendHealthPath, stripCliBridgeVersion } from './production-connection-endpoints.js'

/** Backends Braid asks a bridge it starts to serve, unless BRIDGE_BACKENDS says otherwise. */
const STARTED_BRIDGE_BACKENDS = 'claude,codex,opencode,pi'
/** The Bridge package Braid installs beside itself. */
const CLI_BRIDGE_PACKAGE = '@tangle-network/cli-bridge'
/** Bytes read from the end of the Bridge log to quote its last line. */
const LOG_TAIL_BYTES = 4_096
const PROBE_TIMEOUT_MS = 1_500
const POLL_INTERVAL_MS = 200
export const DEFAULT_LOCAL_BRIDGE_START_TIMEOUT_MS = 30_000

export type LocalCliBridgeOutcome =
  /** The endpoint is not a loopback HTTP address, so Braid never starts anything for it. */
  | { readonly status: 'remote' }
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

/** The last non-empty line the Bridge logged, redacted, so a start failure shows its own reason. */
function lastLogLine(logPath: string): string | undefined {
  let descriptor: number | undefined
  try {
    descriptor = openSync(logPath, 'r')
    const size = statSync(logPath).size
    const length = Math.min(size, LOG_TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    readSync(descriptor, buffer, 0, length, size - length)
    const line = buffer
      .toString('utf8')
      .split('\n')
      .map((entry) => entry.trim())
      .findLast((entry) => entry.length > 0)
    return line === undefined ? undefined : redactSensitiveText(line, 400)
  } catch {
    return undefined
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

function startFailureNotice(summary: string, logPath: string): string {
  const last = lastLogLine(logPath)
  return [
    `${summary}; its log is ${logPath}.`,
    ...(last === undefined ? [] : [`Last line: ${last}`]),
    `Setup: ${CLI_BRIDGE_SETUP_URL}`,
  ].join(' ')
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

/** One runner's local sign-in state as the Bridge reads it (`cli-bridge --seats --json`). */
export interface CliBridgeSeat {
  readonly harness: string
  readonly provider: string | null
  readonly status: 'authenticated' | 'configured' | 'signed_out' | 'missing' | 'unknown'
  readonly authMode: 'subscription' | 'free' | 'api_key' | 'unknown'
  readonly defaultModel?: string
  /** The command that makes this seat usable, when the Bridge knows one. */
  readonly fix?: string
}

const SEAT_STATUSES = new Set(['authenticated', 'configured', 'signed_out', 'missing', 'unknown'])
const SEAT_AUTH_MODES = new Set(['subscription', 'free', 'api_key', 'unknown'])
const SEATS_TIMEOUT_MS = 25_000
const MAX_SEATS_OUTPUT_BYTES = 256 * 1024

function seatText(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text.length === 0 ? undefined : redactSensitiveText(text, limit)
}

function parseSeat(value: unknown): CliBridgeSeat | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const harness = seatText(record.harness, 64)
  if (
    harness === undefined ||
    typeof record.status !== 'string' ||
    !SEAT_STATUSES.has(record.status) ||
    typeof record.authMode !== 'string' ||
    !SEAT_AUTH_MODES.has(record.authMode)
  )
    return undefined
  const fix = seatText(record.fix, 200)
  const defaultModel = seatText(record.defaultModel, 200)
  return {
    harness,
    provider: seatText(record.provider, 64) ?? null,
    status: record.status as CliBridgeSeat['status'],
    authMode: record.authMode as CliBridgeSeat['authMode'],
    ...(defaultModel === undefined ? {} : { defaultModel }),
    ...(fix === undefined ? {} : { fix }),
  }
}

/**
 * Reads which runners are installed and signed in from the Bridge Braid would start. The Bridge
 * runs each runner's own status command; Braid reads only its JSON answer and never a credential.
 * Only the package installed beside Braid is asked: an older `cli-bridge` on PATH may not know
 * `--seats` and start serving instead. Undefined when that Bridge is absent or did not answer.
 */
export async function readCliBridgeSeats(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<readonly CliBridgeSeat[] | undefined> {
  const command = resolveCliBridgeCommand(environment)
  if (command?.source !== 'package') return undefined
  const inherited = Object.fromEntries(
    Object.entries(environment).filter(([key]) => !key.startsWith('BRAID_')),
  )
  const stdout = await new Promise<string | undefined>((done) => {
    execFile(
      command.file,
      [...command.args, '--seats', '--json'],
      {
        env: inherited,
        timeout: SEATS_TIMEOUT_MS,
        maxBuffer: MAX_SEATS_OUTPUT_BYTES,
        windowsHide: true,
      },
      (error, output) => done(error === null ? String(output) : undefined),
    )
  })
  if (stdout === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '')
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed)) return undefined
  return parsed.flatMap((entry) => {
    const seat = parseSeat(entry)
    return seat === undefined ? [] : [seat]
  })
}

/**
 * Starts the installed Bridge package (or `cli-bridge` from PATH) for a loopback endpoint where
 * nothing accepted a connection.
 * The caller has already probed with its own credential; this never contacts a remote address.
 *
 * The started bridge is detached and outlives Braid: it may hold native sessions a later
 * Braid resumes, and another Braid window may be using it. Braid never stops a bridge.
 */
export async function startLocalCliBridge(
  endpoint: string,
  options: LocalCliBridgeLaunchOptions,
): Promise<LocalCliBridgeOutcome> {
  const target = loopbackTarget(endpoint)
  if (target === undefined) return { status: 'remote' }
  const request = options.fetch ?? globalThis.fetch
  const environment = options.environment ?? process.env
  const command = resolveCliBridgeCommand(environment)
  if (command === undefined) return { status: 'missing', notice: CLI_BRIDGE_MISSING_NOTICE }

  const bridgeDirectory = resolve(options.dataDirectory, 'cli-bridge')
  const logPath = join(bridgeDirectory, 'cli-bridge.log')
  let exited = false
  try {
    mkdirSync(bridgeDirectory, { recursive: true, mode: 0o700 })
    const log = openSync(logPath, 'a', 0o600)
    try {
      const child = spawn(command.file, [...command.args], {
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
      notice: startFailureNotice('CLI Bridge could not be started', logPath),
    }
  }

  const timeoutMs = options.startTimeoutMs ?? DEFAULT_LOCAL_BRIDGE_START_TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    // A bridge another Braid started on the same port at the same moment also counts.
    if (await answers(target.healthUrl, request)) return { status: 'started' }
    if (exited) break
    await delay(POLL_INTERVAL_MS)
  }
  return {
    status: 'failed',
    notice: startFailureNotice(
      exited
        ? 'CLI Bridge exited while starting'
        : `CLI Bridge did not answer within ${Math.round(timeoutMs / 1000)} s`,
      logPath,
    ),
  }
}
