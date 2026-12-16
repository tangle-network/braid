import { parseCliBridgeHealth } from '../adapters/connections/cli-bridge-health.js'
import {
  type CliBridgeSeat,
  parseCliBridgeSeats,
  readCliBridgeSeats,
} from '../adapters/connections/local-cli-bridge-launcher.js'
import { isLoopbackEndpoint } from '../adapters/connections/production-connection-endpoints.js'
import type { ConnectionHealth } from '../domain/entities.js'
import { redactSensitiveText } from '../domain/redaction.js'
import {
  DEFAULT_BRIDGE_DISCOVERY_TIMEOUT_MS,
  MAX_BRIDGE_DISCOVERY_BODY_BYTES,
  ProductionBridgeRequestError,
  requestBridge,
  safeBridgeDetail,
} from './production-bridge-client.js'
import type { ProductionStartupLoadOptions } from './production-startup.js'
import { startupCredentialForEndpoint } from './production-setup-auth.js'

/** The Bridge's sign-in facts for one catalog route; never a credential. */
export interface BridgeModelAuthentication {
  readonly status: string
  readonly authMode?: string
  readonly fix?: string
}

export interface BridgeModel {
  readonly id: string
  readonly backend?: string
  readonly authentication?: BridgeModelAuthentication
  /** The Bridge marks a route as its default or recommended choice. */
  readonly preferred?: true
}

export interface BridgeDiscoveryResult {
  readonly health: ConnectionHealth
  readonly readyRunners?: readonly string[]
  readonly models: readonly BridgeModel[]
  readonly diagnostics: readonly string[]
  /** Nothing accepted a connection at the endpoint; a timeout or an HTTP error is an answer. */
  readonly unreachable?: true
  /** Each local runner's sign-in state, when asked for and the Bridge or its command answered. */
  readonly seats?: readonly CliBridgeSeat[]
}

function refused(result: PromiseSettledResult<unknown>): boolean {
  return (
    result.status === 'rejected' &&
    result.reason instanceof ProductionBridgeRequestError &&
    result.reason.code === 'BRIDGE_UNREACHABLE'
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function modelAuthentication(value: unknown): BridgeModelAuthentication | undefined {
  if (!isRecord(value) || typeof value.status !== 'string' || value.status.trim().length === 0)
    return undefined
  const text = (field: unknown, limit: number) =>
    typeof field === 'string' && field.trim().length > 0
      ? redactSensitiveText(field.trim(), limit)
      : undefined
  const authMode = text(value.authMode, 32)
  const fix = text(value.fix, 200)
  return {
    status: value.status.trim().slice(0, 32),
    ...(authMode === undefined ? {} : { authMode }),
    ...(fix === undefined ? {} : { fix }),
  }
}

function discoveryTimeout(options: ProductionStartupLoadOptions): number {
  return options.discoveryTimeoutMs ?? DEFAULT_BRIDGE_DISCOVERY_TIMEOUT_MS
}

function discoveryDiagnostic(endpoint: string, path: string, error: unknown): string {
  const detail =
    error instanceof Error ? error.message : 'the bridge returned an unavailable discovery result'
  return redactSensitiveText(`CLI Bridge discovery ${path} at ${endpoint} failed: ${detail}`, 512)
}

function responseDiagnostic(endpoint: string, path: string, status: number, body: string): string {
  const detail = safeBridgeDetail(body)
  return [
    `CLI Bridge discovery ${path} at ${endpoint} returned HTTP ${status}`,
    ...(detail === undefined ? [] : [`(${detail})`]),
  ].join(' ')
}

/** Nothing listened when the seats were asked for; discovery asks again once the Bridge starts. */
const SEATS_REFUSED = Symbol('seats refused')

/**
 * The seat rows the Bridge answers at `GET /v1/seats` (cli-bridge 0.4.8 and later), or, when it
 * answers anything else or fails, those of `cli-bridge --seats --json`: a Bridge an earlier Braid
 * started can outlive it and answer 404.
 */
async function askSeats(
  options: ProductionStartupLoadOptions,
  endpoint: string,
  auth: string | undefined,
): Promise<readonly CliBridgeSeat[] | undefined | typeof SEATS_REFUSED> {
  try {
    const response = await requestBridge({
      endpoint,
      path: 'seats',
      ...(options.fetch === undefined ? {} : { fetcher: options.fetch }),
      ...(auth === undefined ? {} : { auth }),
      timeoutMs: discoveryTimeout(options),
      maxBodyBytes: MAX_BRIDGE_DISCOVERY_BODY_BYTES,
    })
    const rows = response.status === 200 ? parseCliBridgeSeats(response.body) : undefined
    if (rows !== undefined) return rows
  } catch (error) {
    if (refused({ status: 'rejected', reason: error })) return SEATS_REFUSED
  }
  return readCliBridgeSeats()
}

export interface BridgeDiscoveryRequest {
  /** A route confirmed by models and readiness can proceed while seats are pending. */
  readonly onSeats?: (seats: readonly CliBridgeSeat[]) => void
  readonly onCatalog?: (result: BridgeDiscoveryResult) => void
  readonly selection?: Promise<string>
  readonly seats?: boolean
}

/**
 * Reads the bounded bridge health and model catalogs used by first-run setup. With `seats`, a
 * loopback Bridge is asked for its seat inventory at the same moment, so the inventory shares the
 * OpenCode reads the Bridge makes for its catalog.
 */
export async function discoverBridge(
  options: ProductionStartupLoadOptions,
  endpoint: string,
  request: BridgeDiscoveryRequest = {},
): Promise<BridgeDiscoveryResult> {
  const auth = startupCredentialForEndpoint(options, 'cli-bridge', endpoint)
  const seats =
    request.seats === true && isLoopbackEndpoint(endpoint)
      ? askSeats(options, endpoint, auth).then((rows): typeof rows => {
          if (rows !== SEATS_REFUSED && rows !== undefined) request.onSeats?.(rows)
          return rows
        })
      : undefined
  const result = await discoverCatalog(options, endpoint, auth)
  if (result.unreachable === true) return result
  request.onCatalog?.(result)
  if (seats === undefined) return result
  const answer = request.selection
    ? await Promise.race([seats, request.selection.then(() => undefined)])
    : await seats
  // The seats request alone found nothing listening, while the catalog was answered.
  const rows = answer === SEATS_REFUSED ? await readCliBridgeSeats() : answer
  return rows === undefined ? result : { ...result, seats: rows }
}

async function discoverCatalog(
  options: ProductionStartupLoadOptions,
  endpoint: string,
  auth: string | undefined,
): Promise<BridgeDiscoveryResult> {
  const [healthResult, modelsResult] = await Promise.allSettled([
    requestBridge({
      endpoint,
      path: 'readiness',
      ...(options.fetch === undefined ? {} : { fetcher: options.fetch }),
      ...(auth === undefined ? {} : { auth }),
      timeoutMs: discoveryTimeout(options),
      maxBodyBytes: MAX_BRIDGE_DISCOVERY_BODY_BYTES,
    }),
    requestBridge({
      endpoint,
      path: 'models',
      ...(options.fetch === undefined ? {} : { fetcher: options.fetch }),
      ...(auth === undefined ? {} : { auth }),
      timeoutMs: discoveryTimeout(options),
      maxBodyBytes: MAX_BRIDGE_DISCOVERY_BODY_BYTES,
    }),
  ])
  const diagnostics: string[] = []
  const checkedAt = new Date().toISOString()
  let readyRunners: readonly string[] = []
  let health: ConnectionHealth = { status: 'unknown' }
  if (healthResult.status === 'fulfilled') {
    const parsed = parseCliBridgeHealth(
      `${endpoint}`,
      healthResult.value.status,
      healthResult.value.body,
      checkedAt,
    )
    readyRunners = parsed.readyRunners ?? []
    health = parsed.health
    if (!healthResult.value.ok || parsed.diagnostic !== undefined) {
      diagnostics.push(
        parsed.diagnostic ??
          responseDiagnostic(
            endpoint,
            '/health?ready=1',
            healthResult.value.status,
            healthResult.value.body,
          ),
      )
    }
  } else {
    diagnostics.push(discoveryDiagnostic(endpoint, '/health?ready=1', healthResult.reason))
    health = {
      status: 'unreachable',
      checkedAt,
      message: 'The bridge health check could not be completed',
    }
  }

  if (modelsResult.status === 'rejected') {
    diagnostics.push(discoveryDiagnostic(endpoint, '/v1/models', modelsResult.reason))
    return {
      health,
      models: [],
      diagnostics,
      ...(refused(healthResult) && refused(modelsResult) ? { unreachable: true as const } : {}),
    }
  }
  const modelsResponse = modelsResult.value
  if (!modelsResponse.ok) {
    diagnostics.push(
      responseDiagnostic(endpoint, '/v1/models', modelsResponse.status, modelsResponse.body),
    )
    return { health, models: [], diagnostics }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(modelsResponse.body)
  } catch (error) {
    diagnostics.push(
      discoveryDiagnostic(
        endpoint,
        '/v1/models',
        new Error('the response was not valid JSON', { cause: error }),
      ),
    )
    return { health, models: [], diagnostics }
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.data)) {
    diagnostics.push(
      `CLI Bridge discovery /v1/models at ${endpoint}/v1/models returned no model list; choose a configured bridge backend and retry`,
    )
    return { health, models: [], diagnostics }
  }
  const models = parsed.data.flatMap((entry): BridgeModel[] => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || entry.id.trim().length === 0) return []
    const authentication = modelAuthentication(entry.authentication)
    return [
      {
        id: entry.id.trim(),
        ...(typeof entry.backend === 'string' && entry.backend.trim().length > 0
          ? { backend: entry.backend.trim() }
          : {}),
        ...(authentication === undefined ? {} : { authentication }),
        ...(entry.default === true || entry.recommended === true
          ? { preferred: true as const }
          : {}),
      },
    ]
  })
  if (models.length === 0) {
    diagnostics.push(
      `CLI Bridge discovery /v1/models at ${endpoint}/v1/models returned no usable model ids; start or configure a bridge backend`,
    )
  }
  return { health, readyRunners, models, diagnostics }
}
