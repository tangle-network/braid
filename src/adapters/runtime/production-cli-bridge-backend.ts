import { bridgeRunnerRefusal } from '../../domain/cli-bridge-runner-availability.js'
import type {
  AgentEnvironmentCapabilities,
  AgentExactRunControlRef,
  AgentProfile,
  HarnessType,
} from '@tangle-network/agent-interface'
import {
  canonicalAgentProfileDigest,
  contextTransferResultMatchesRequest,
} from '@tangle-network/agent-interface'
import type { CliBridgeProvider } from '@tangle-network/agent-provider-cli-bridge'
import { ConnectionError } from '../../app/connection-errors.js'
import type { ConnectionId } from '../../domain/ids.js'
import { canonicalDigest } from '../../domain/canonical.js'
import { snapshotWorkspaceRequest } from '../../app/workspace-request.js'
import type { ExecuteTurnInput } from '../../ports/execution.js'
import { snapHarnessToModel } from '@tangle-network/agent-interface/harness-capabilities'
import {
  bridgeRunnerSupportsModel,
  materializeBridgeModelRoute,
} from '../connections/cli-bridge-model-route.js'
import { readConnectionCredential } from '../connections/production-connection-credentials.js'
import type { OriginBoundBridgeModelCredential } from '../connections/production-connection-types.js'
import {
  isLoopbackEndpoint,
  normalizeCliBridgeProviderBaseUrl,
} from '../connections/production-connection-endpoints.js'
import { endpointLocation, staticExecutionObservation } from './execution-observation-source.js'
import type { PreparedExecution } from './prepared-execution.js'
import {
  connectionRecord,
  exactExecutionProfile,
  freezeExecution,
  type ProductionBackendResolverOptions,
  type ProductionExecutionSelection,
  requiredProfileModel,
  requiredProfileRunner,
  requiredWorkspaceCwd,
  stableProviderId,
} from './production-backend-common.js'

const LOCAL_BRIDGE_BEARER = 'braid-local-cli-bridge'

export interface PreparedCliBridgeConnection {
  readonly profile: Readonly<AgentProfile>
  readonly model: string
  readonly runner: HarnessType
  readonly route: string
  readonly workspace: string
  readonly bridgeUrl: string
  readonly bearerToken: string
  readonly bridgeModelCredential?: OriginBoundBridgeModelCredential
  readonly fetch?: typeof fetch
  readonly providerSessionId: string
  /** The runner's own session the Bridge session resumes; sent with every create of it. */
  readonly nativeSessionId?: string
  readonly closeSession?: PreparedCliBridgeProviderRoute['closeSession']
  readonly provider: CliBridgeProvider
  readonly capabilities: AgentEnvironmentCapabilities
  readonly contextTransfer?: ExecuteTurnInput['contextTransfer']
  readonly contextTransferReceipt?: ExecuteTurnInput['contextTransferReceipt']
  readonly observation: NonNullable<PreparedExecution['observation']>
  readonly materializationReceipt: Readonly<Record<string, unknown>>
}

export interface PreparedCliBridgeProviderRoute {
  readonly bridgeUrl: string
  readonly bearerToken: string
  readonly provider: CliBridgeProvider
  readonly capabilities: AgentEnvironmentCapabilities
  /** The provider's own reading of its document: the route keeps one native session. */
  readonly nativeSession: boolean
  /** Ends a native session's runner process and frees the Bridge executor slot it holds. */
  readonly closeSession?: (
    controlRef: AgentExactRunControlRef,
    signal?: AbortSignal,
  ) => Promise<void>
}

export async function prepareCliBridgeConnection(
  options: ProductionBackendResolverOptions,
  input: ExecuteTurnInput,
  selection: ProductionExecutionSelection,
  connectionId: ConnectionId,
  endpoint: string,
): Promise<PreparedCliBridgeConnection> {
  const profile = await exactExecutionProfile(input.profile, selection, connectionId, {
    requireProvider: false,
  })
  const model = requiredProfileModel(profile, connectionId)
  const runner = requiredProfileRunner(profile, connectionId)
  if (!bridgeRunnerSupportsModel(runner, model)) {
    const suggestedRunner = snapHarnessToModel(runner, model)
    const runnerChoice =
      suggestedRunner === runner
        ? 'choose a runner compatible with this model'
        : `choose runner=${suggestedRunner} to keep model=${model}`
    throw new ConnectionError(
      'CONNECTION_MODEL_HARNESS_MISMATCH',
      `Profile runner=${runner} does not support model=${model}. The authored profile was not changed; ${runnerChoice}, or choose a model advertised for runner=${runner}.`,
      { connectionId },
    )
  }

  const providerSessionId =
    input.contextTransferReceipt?.sessionId ??
    input.sessionId ??
    stableProviderId('session-braid-', input.runId)
  const route = materializeBridgeModelRoute(runner, model, profile.model?.provider)
  const workspace = requiredWorkspaceCwd(input.workspaceRoot, options.workspaceCwd)
  const workspaceRequest = snapshotWorkspaceRequest(input.workspaceRequest)
  const hostWorkspace = { cwd: { base: 'host', path: workspace } }
  if (
    (workspaceRequest !== undefined &&
      canonicalDigest(workspaceRequest) !== canonicalDigest(hostWorkspace)) ||
    (input.contextTransfer !== undefined &&
      canonicalDigest(input.contextTransfer.workspace ?? null) !== canonicalDigest(hostWorkspace))
  ) {
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      'CLI Bridge requires the exact host workspace accepted for this run',
      { connectionId },
    )
  }
  const preparedProvider = await prepareCliBridgeProviderRoute(
    options,
    connectionId,
    endpoint,
    runner,
    route,
    input.sessionEnvironment,
    input.mode === 'interactive',
  )
  const bridgeLocation = endpointLocation(preparedProvider.bridgeUrl)
  const createdAt = new Date().toISOString()
  const { provider, capabilities } = preparedProvider
  // Only a native session can continue the runner's own session; one process per turn would
  // start a new one and answer without the history the user asked for.
  if (input.nativeSessionId !== undefined && !preparedProvider.nativeSession)
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      `This connection cannot resume a ${runner} session: its route keeps no native session`,
      { connectionId },
    )
  assertContextTransferDestination(input, provider.name, profile, runner, model)
  if (input.contextTransfer !== undefined && capabilities.contextTransfer?.attach !== true)
    throw new Error('The selected CLI Bridge deployment cannot attach an accepted context transfer')
  return freezeExecution({
    profile,
    model,
    runner,
    route,
    workspace,
    bridgeUrl: preparedProvider.bridgeUrl,
    bearerToken: preparedProvider.bearerToken,
    ...(options.bridgeModelCredential === undefined
      ? {}
      : { bridgeModelCredential: options.bridgeModelCredential }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    provider,
    capabilities,
    ...(input.contextTransfer === undefined ? {} : { contextTransfer: input.contextTransfer }),
    ...(input.contextTransferReceipt === undefined
      ? {}
      : { contextTransferReceipt: input.contextTransferReceipt }),
    providerSessionId,
    ...(input.nativeSessionId === undefined ? {} : { nativeSessionId: input.nativeSessionId }),
    ...(preparedProvider.closeSession === undefined
      ? {}
      : { closeSession: preparedProvider.closeSession }),
    observation: staticExecutionObservation({
      kind: bridgeLocation.location === 'local' ? 'local-process' : 'remote-service',
      provider: 'cli-bridge',
      lifecycle: 'ready',
      lifecycleMode: 'retained',
      cleanup: 'explicit',
      continuity: 'session',
      ...bridgeLocation,
      createdAt,
      unavailable: [
        'cli-subscription-and-quota:not-exposed-by-provider',
        'effective-resources:not-exposed-by-provider',
        'machine-specs:not-exposed-by-provider',
        'runtime-cpu-memory-usage:not-exposed-by-provider',
      ],
    }),
    materializationReceipt: {
      provider: 'cli-bridge',
      backend: 'executor',
      connectionId,
      sessionId: providerSessionId,
      lifecycle: 'retained-session',
      cleanup: 'explicit',
      portableContext:
        capabilities.contextTransfer?.freshSession === true &&
        capabilities.contextTransfer.requestIdempotency === true &&
        capabilities.contextTransfer.lookup === true &&
        capabilities.contextTransfer.attach === true
          ? 'provider-owned'
          : 'unavailable',
      workspace,
      model,
      route,
      runner,
    },
  })
}

/**
 * Resolve one exact Bridge route without requiring an AgentProfile.
 *
 * `sessionEnvironment` is the document the turn's session last ran under. The Bridge binds a
 * session id to the way its first turn ran and refuses to turn a session of one process per turn
 * into a native one, so a session whose document proves no native session keeps running one
 * process per turn. A new session takes whatever the Bridge reports for the route.
 *
 * `terminal` asks the Bridge whether it runs this runner's own terminal. Only a native terminal
 * run asks: the document of a structured run stays what the route alone reports.
 */
export async function prepareCliBridgeProviderRoute(
  options: ProductionBackendResolverOptions,
  connectionId: ConnectionId,
  endpoint: string,
  runner: HarnessType,
  route: string,
  sessionEnvironment?: AgentEnvironmentCapabilities,
  terminal = false,
): Promise<PreparedCliBridgeProviderRoute> {
  const record = connectionRecord(connectionId, options)
  if (record.kind !== 'cli-bridge') {
    throw new Error('The CLI Bridge provider route received another connection kind')
  }
  const refusal = bridgeRunnerRefusal(record.kind, runner)
  if (refusal) throw new ConnectionError('CONNECTION_UNSUPPORTED', refusal, { connectionId })
  const credential = await readConnectionCredential(record, options, endpoint)
  const bridgeUrl = normalizeCliBridgeProviderBaseUrl(endpoint, connectionId)
  const bridgeProvider = await import('@tangle-network/agent-provider-cli-bridge')
  const oneProcessPerTurn =
    sessionEnvironment !== undefined &&
    !bridgeProvider.cliBridgeControls(sessionEnvironment).retainedSession
  const providerFetch =
    options.bridgeModelCredential === undefined
      ? options.fetch
      : bridgeCredentialFetch(
          bridgeUrl,
          options.bridgeModelCredential,
          options.fetch ?? globalThis.fetch,
        )
  const providerOptions = {
    baseUrl: bridgeUrl,
    bearerToken: credential ?? LOCAL_BRIDGE_BEARER,
    defaultModel: route,
    // Braid's user answers every admitted permission prompt; the Bridge never approves beneath it.
    interactionPolicy: 'interactive' as const,
    ...(runner === 'pi'
      ? {
          defaultExecution: {
            kind: 'host' as const,
            jail: { mode: 'fs-jail' as const },
          },
        }
      : {}),
    ...(providerFetch === undefined ? {} : { fetch: providerFetch }),
    ...(terminal ? { interactiveAgent: true as const } : {}),
    // The provider's own declaration of a route with no native session.
    ...(oneProcessPerTurn
      ? { capabilities: bridgeProvider.defaultCliBridgeCapabilities(runner) }
      : {}),
  }
  const provider = bridgeProvider.createCliBridgeProvider(providerOptions)
  const capabilities = await provider.capabilities()
  const nativeSession = bridgeProvider.cliBridgeControls(capabilities).retainedSession
  return freezeExecution({
    bridgeUrl,
    bearerToken: credential ?? LOCAL_BRIDGE_BEARER,
    provider,
    capabilities,
    nativeSession,
    // One process per turn keeps nothing between turns, so only a native session has a close.
    ...(nativeSession
      ? {
          closeSession: (controlRef: AgentExactRunControlRef, signal?: AbortSignal) =>
            bridgeProvider.closeExactCliBridgeSession(providerOptions, controlRef, signal),
        }
      : {}),
  })
}

function assertContextTransferDestination(
  input: ExecuteTurnInput,
  providerName: string,
  profile: AgentProfile,
  runner: HarnessType,
  model: string,
): void {
  const transfer = input.contextTransfer
  const receipt = input.contextTransferReceipt
  if (transfer === undefined) {
    if (receipt !== undefined)
      throw new Error('A context transfer receipt requires its accepted request')
    return
  }
  if (receipt === undefined || !contextTransferResultMatchesRequest(transfer, receipt))
    throw new Error('The transferred CLI Bridge session requires its exact accepted receipt')
  const destination = transfer.plan.destination
  if (
    destination.provider !== providerName ||
    destination.runner !== runner ||
    (destination.model !== undefined && destination.model !== model) ||
    destination.profileDigest !== canonicalAgentProfileDigest(profile) ||
    (input.sessionId !== undefined && destination.sessionId !== input.sessionId)
  ) {
    throw new Error(
      'The portable context destination does not match the selected provider, runner, model, profile, or session',
    )
  }
}

function bridgeCredentialFetch(
  bridgeUrl: string,
  credential: OriginBoundBridgeModelCredential,
  fetcher: typeof fetch,
): typeof fetch {
  if (!isLoopbackEndpoint(bridgeUrl)) {
    throw new Error('A request-scoped CLI Bridge model credential requires a loopback endpoint')
  }
  const bridgeOrigin = new URL(bridgeUrl).origin
  if (credential.bridgeOrigin !== bridgeOrigin) {
    throw new Error(
      'The CLI Bridge model credential is not authorized for the selected Bridge origin',
    )
  }
  return async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
    )
    if (url.origin !== bridgeOrigin) {
      throw new Error('A CLI Bridge model credential request must use the selected Bridge origin')
    }
    // Fetch strips Authorization on redirects but preserves the model credential header.
    const requestInit = { ...init, redirect: 'error' as const }
    if (!usesBridgeModelCredential(url, init)) return fetcher(input, requestInit)
    const [token, baseUrl] = await Promise.all([
      credentialValue(credential, credential.key),
      credentialValue(credential, credential.baseUrlKey),
    ])
    const upstream = safeModelBaseUrl(baseUrl)
    const headers = new Headers(init?.headers)
    headers.set('x-cli-bridge-model-credential', token)
    headers.set('x-cli-bridge-model-base-url', upstream)
    return fetcher(input, { ...requestInit, headers })
  }
}

function usesBridgeModelCredential(url: URL, init?: RequestInit): boolean {
  const method = init?.method?.toUpperCase() ?? 'GET'
  if (method !== 'POST') return false
  return (
    url.pathname === '/v1/chat/completions' ||
    url.pathname === '/v1/sessions' ||
    /^\/v1\/sessions\/[^/]+\/(?:turns|continue)$/u.test(url.pathname)
  )
}

async function credentialValue(
  credential: OriginBoundBridgeModelCredential,
  key: string,
): Promise<string> {
  let value: string | undefined
  try {
    value = await credential.provider.get(key)
  } catch {
    throw new Error(`The CLI Bridge model credential provider failed for ${key}`)
  }
  if (typeof value !== 'string' || value.length === 0 || /[\r\n\0]/u.test(value)) {
    throw new Error(`The CLI Bridge model credential provider has no usable value for ${key}`)
  }
  return value
}

function safeModelBaseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('The CLI Bridge model credential base URL is invalid')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(
      'The CLI Bridge model credential base URL must be an HTTPS URL without credentials',
    )
  }
  return url.toString().replace(/\/$/u, '')
}
