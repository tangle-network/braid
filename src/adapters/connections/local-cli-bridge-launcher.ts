import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { CLI_BRIDGE_MISSING_NOTICE, CLI_BRIDGE_SETUP_URL } from '../../domain/cli-bridge-setup.js'
import { redactSensitiveText } from '../../domain/redaction.js'
import {
  cliBridgeLogPath,
  type LaunchedCliBridge,
  launchCliBridge,
  loopbackTarget,
  readCliBridgeSeatsOutput,
  resolveCliBridgeCommand,
  takeEarlyCliBridge,
} from './local-cli-bridge-process.js'

export { type CliBridgeCommand, resolveCliBridgeCommand } from './local-cli-bridge-process.js'

/** Bytes read from the end of the Bridge log to quote its last line. */
const LOG_TAIL_BYTES = 4_096
const PROBE_TIMEOUT_MS = 1_500
/** A health probe of a loopback address costs under a millisecond while nothing listens. */
const POLL_INTERVAL_MS = 50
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

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** One runner's local sign-in state as the Bridge reads it (`GET /v1/seats`, `--seats --json`). */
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
 * The seats in the Bridge's seat inventory: the JSON array `cli-bridge --seats --json` prints and
 * `GET /v1/seats` answers. Rows Braid cannot read are left out; undefined when it is not an array.
 */
export function parseCliBridgeSeats(text: string): readonly CliBridgeSeat[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text.trim().split('\n').at(-1) ?? '')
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
 * Reads which runners are installed and signed in by running `cli-bridge --seats --json` from the
 * package installed beside Braid. The Bridge runs each runner's own status command; Braid reads
 * only its JSON answer and never a credential. An older `cli-bridge` on PATH is not asked: it may
 * not know `--seats` and start serving instead. Undefined when that Bridge is absent or did not
 * answer. Setup asks the running Bridge's `GET /v1/seats` first; this is for a Bridge without it.
 */
export async function readCliBridgeSeats(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<readonly CliBridgeSeat[] | undefined> {
  const stdout = await readCliBridgeSeatsOutput(environment)
  return stdout === undefined ? undefined : parseCliBridgeSeats(stdout)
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

  const logPath = cliBridgeLogPath(options.dataDirectory)
  // The entry may have started this Bridge before the application loaded; wait for that one.
  let launched: LaunchedCliBridge | undefined = takeEarlyCliBridge(target)
  if (launched === undefined) {
    try {
      launched = launchCliBridge(target, command, options.dataDirectory, environment)
    } catch {
      return {
        status: 'failed',
        notice: startFailureNotice('CLI Bridge could not be started', logPath),
      }
    }
  }

  const timeoutMs = options.startTimeoutMs ?? DEFAULT_LOCAL_BRIDGE_START_TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    // A bridge another Braid started on the same port at the same moment also counts.
    if (await answers(target.healthUrl, request)) return { status: 'started' }
    if (launched.exited) break
    await delay(POLL_INTERVAL_MS)
  }
  return {
    status: 'failed',
    notice: startFailureNotice(
      launched.exited
        ? 'CLI Bridge exited while starting'
        : `CLI Bridge did not answer within ${Math.round(timeoutMs / 1000)} s`,
      launched.logPath,
    ),
  }
}
