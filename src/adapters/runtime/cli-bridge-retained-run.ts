import type {
  AgentEnvironmentCapabilities,
  AgentExactRunControlRef,
  WorkspaceRequest,
} from '@tangle-network/agent-interface'
import type { CliBridgeProvider } from '@tangle-network/agent-provider-cli-bridge'
import {
  type RetainedRunHandle,
  reconnectRetainedRun,
  startRetainedRun,
} from '@tangle-network/agent-runtime/kernel'
import { canonicalDigest } from '../../domain/canonical.js'
import { publicMaterializationReceipt } from '../../domain/materialization-receipt.js'
import { holdsRedactedText } from '../../domain/redaction.js'
import { parseRunnerCommands } from '../../domain/runner-commands.js'
import type { RuntimeEventEnvelope } from '../../domain/runtime-events.js'
import {
  type ExecuteTurnInput,
  NativeContinuationRefusedError,
  type RetainedExecutionRecoveryContext,
  type RetainedRunAdmissionRecord,
  type RetainedRunAdmissionRecorder,
  RunStartRefusedError,
  withObservedBoundaryAdmission,
} from '../../ports/execution.js'
import { canonicalAgentProfileDigestHex } from '../agent-interface/profile-runtime.js'
import { bridgeStartFailure } from './cli-bridge-start-failure.js'
import { exactTurnId, safeExecutionId, stableProviderId } from './production-backend-common.js'
import type { PreparedCliBridgeConnection } from './production-cli-bridge-backend.js'
import type {
  RetainedExecutionPlan,
  RetainedResultProjection,
} from './retained-execution-contract.js'
import {
  finalRetainedEnvelope,
  isTerminalRetainedStatus,
  modelRequestsFromResult,
  retainedCapabilities,
  retainedStatus,
  retainedTurnUsage,
} from './retained-execution-projection.js'
import { providerTurnContent } from './turn-content.js'

export interface CliBridgeRetainedPlan extends RetainedExecutionPlan {
  readonly prepared: PreparedCliBridgeConnection
  readonly provider: CliBridgeProvider
  readonly environmentId?: string
  readonly environmentIdempotencyKey: string
  readonly executionId: string
}

type HeadlessRetainedAdmission = Extract<
  RetainedRunAdmissionRecord,
  { readonly phase: 'intent' | 'environment' | 'dispatched' }
>

export async function createCliBridgeRetainedPlan(
  prepared: PreparedCliBridgeConnection,
  runId: string,
  controlRef?: AgentExactRunControlRef,
  recovery?: RetainedExecutionRecoveryContext,
): Promise<CliBridgeRetainedPlan> {
  const provider = prepared.provider
  const admission = headlessRetainedAdmission(recovery?.retainedAdmission)
  if (admission !== undefined && admissionProvider(admission) !== provider.name) {
    throw new Error('retained CLI Bridge admission belongs to another provider')
  }
  const persistedControlRef = admission?.phase === 'dispatched' ? admission.controlRef : undefined
  if (
    controlRef !== undefined &&
    persistedControlRef !== undefined &&
    canonicalDigest(controlRef) !== canonicalDigest(persistedControlRef)
  ) {
    throw new Error('retained CLI Bridge control reference conflicts with the persisted run')
  }
  const exactControlRef = controlRef ?? persistedControlRef
  const contextDestination = prepared.contextTransfer?.plan.destination
  const environmentId =
    exactControlRef?.environmentId ??
    (admission?.phase === 'environment' ? admission.environmentId : undefined) ??
    prepared.contextTransferReceipt?.environmentId ??
    contextDestination?.environmentId
  const executionId =
    exactControlRef?.executionId ??
    (admission?.phase === 'intent' || admission?.phase === 'environment'
      ? admission.executionId
      : undefined) ??
    prepared.contextTransferReceipt?.executionId ??
    contextDestination?.executionId ??
    safeExecutionId(runId)
  const providerSessionId =
    exactControlRef?.sessionId ??
    (admission?.phase === 'intent' || admission?.phase === 'environment'
      ? admission.sessionId
      : prepared.providerSessionId)
  // Never the admission's own key: the journal masks every field named like a key, and a create
  // with the masked one names another environment than the first send did.
  const environmentIdempotencyKey = retainedEnvironmentIdempotencyKey(providerSessionId)
  const providerName = provider.name
  // The provider projects its own document: no runner name decides what a route can do.
  const { cliBridgeControls } = await import('@tangle-network/agent-provider-cli-bridge')
  const environment = await turnEnvironmentDocument(prepared, environmentId)
  const controls = cliBridgeControls(environment)
  const capabilities = retainedCapabilities(environment, {
    steer: controls.steer,
    inputParts: controls.inputParts,
  })
  const materializationReceipt = publicMaterializationReceipt({
    ...prepared.materializationReceipt,
    backend: 'environment-provider',
    ...(environmentId === undefined ? {} : { environmentId }),
    providerRunId: exactControlRef?.runId ?? prepared.contextTransferReceipt?.runId ?? executionId,
    retainedControl: 'exact-after-dispatch',
  })
  const plan: CliBridgeRetainedPlan = {
    prepared,
    provider,
    ...(environmentId === undefined ? {} : { environmentId }),
    environmentIdempotencyKey,
    executionId,
    providerName,
    providerSessionId,
    model: prepared.route,
    capabilities,
    materializationReceipt,
    start: (input) => startCliBridgeRetainedRun(plan, input),
    reconnect: (controlRef) => reconnectCliBridgeRetainedRun(plan, controlRef),
    recover: (input) => recoverCliBridgeRetainedRun(plan, input),
    resumesUndispatchedTurn: true,
    discover: (braidRunId, signal) => discoverCliBridgeControlRef(plan, braidRunId, signal),
    observe: () => prepared.observation.snapshot(),
    runnerCommands: runnerCommandReader(provider, providerSessionId),
    ...(prepared.closeSession === undefined ? {} : { closeSession: prepared.closeSession }),
    turnOptions: cliBridgeTurnOptions,
    admitsObservedBoundary: () => bridgeAdmitsObservedBoundary(prepared),
    projectStatus: ({ status, detached }) => retainedStatus(status, detached),
    isTerminalStatus: isTerminalRetainedStatus,
    projectResult: (result): RetainedResultProjection => ({
      text: result.text,
      usage: retainedTurnUsage(result.usage, prepared.route, modelRequestsFromResult(result)),
      ...(result.error === undefined ? {} : { error: result.error }),
    }),
    projectFinal: ({ runId: braidRunId, sequence, result }): RuntimeEventEnvelope =>
      finalRetainedEnvelope(
        braidRunId,
        sequence,
        prepared.route,
        result,
        'Execute the retained CLI Bridge turn',
      ),
  }
  return Object.freeze(plan)
}

/**
 * The capability document of the environment this turn runs in.
 *
 * A conversation carried in from another model or runner runs in the environment its accepted
 * transfer attached, and only that environment's own document says what the turn can do. The
 * provider runs an imported session one process per turn and advertises neither a native session
 * nor prompts there, because the Bridge admits an imported session on that route only. The route's
 * document would ask for prompts the attached turn refuses before dispatch, and it would record a
 * native session that the Bridge refuses on the conversation's next turn (409).
 */
async function turnEnvironmentDocument(
  prepared: PreparedCliBridgeConnection,
  environmentId: string | undefined,
): Promise<AgentEnvironmentCapabilities> {
  const transfer = prepared.contextTransfer
  if (transfer === undefined) return prepared.provider.capabilities()
  if (environmentId === undefined || prepared.provider.get === undefined)
    throw new Error('The accepted context transfer names no CLI Bridge environment to attach')
  const attached = await prepared.provider.get(environmentId, { contextTransfer: transfer })
  const capabilities = attached?.capabilities
  if (capabilities === undefined)
    throw new Error('The CLI Bridge does not hold the environment of the accepted context transfer')
  return capabilities
}

export async function startCliBridgeRetainedRun(
  plan: CliBridgeRetainedPlan,
  input: ExecuteTurnInput,
): Promise<RetainedRunHandle> {
  if (input.onRetainedAdmission === undefined) {
    throw new Error('Retained CLI Bridge execution requires a durable admission recorder')
  }
  return dispatchCliBridgeTurn(plan, {
    text: input.text,
    attachments: input.attachments,
    interactions: input.interactions,
    contextTransfer: input.contextTransfer,
    contextTransferReceipt: input.contextTransferReceipt,
    turnId: exactTurnId(input),
    idempotencyKey: plan.environmentIdempotencyKey,
    sessionId: plan.prepared.providerSessionId,
    executionId: plan.executionId,
    signal: input.signal,
    onAdmission: input.onRetainedAdmission,
  })
}

interface CliBridgeTurn {
  readonly text: string
  readonly attachments: ExecuteTurnInput['attachments']
  readonly interactions: ExecuteTurnInput['interactions']
  readonly contextTransfer: ExecuteTurnInput['contextTransfer']
  readonly contextTransferReceipt: ExecuteTurnInput['contextTransferReceipt']
  readonly turnId: string
  readonly idempotencyKey: string
  readonly sessionId: string
  readonly executionId: string
  readonly signal: AbortSignal | undefined
  readonly onAdmission: RetainedRunAdmissionRecorder
  /** The persisted intent a recovery replays; Runtime refuses material that differs from it. */
  readonly intent?: Extract<RetainedRunAdmissionRecord, { readonly phase: 'intent' }>
}

/**
 * Sends one turn. The Bridge keys a turn by its execution, so sending the same turn again after
 * its reply was lost returns the run the first request started.
 */
async function dispatchCliBridgeTurn(
  plan: CliBridgeRetainedPlan,
  turn: CliBridgeTurn,
): Promise<RetainedRunHandle> {
  try {
    return await startRetainedRun({
      provider: plan.provider,
      ...(turn.intent === undefined ? {} : { intent: turn.intent }),
      ...(turn.contextTransferReceipt === undefined
        ? {}
        : { contextTransferReceipt: turn.contextTransferReceipt }),
      environment: {
        profile: plan.prepared.profile,
        backend: plan.prepared.runner,
        workspace: cliBridgeWorkspace(plan),
        idempotencyKey: turn.idempotencyKey,
        ...nativeSessionOptions(plan),
      },
      turn: {
        ...providerTurnContent(turn.text, turn.attachments),
        turnId: turn.turnId,
        interactions: turn.interactions ?? {},
        ...turnProviderOptions(turn.interactions),
        ...(turn.signal === undefined ? {} : { signal: turn.signal }),
        ...(turn.contextTransfer === undefined ? {} : { contextTransfer: turn.contextTransfer }),
      },
      identity: { sessionId: turn.sessionId, executionId: turn.executionId },
      // The environment is this process's handle on a session that every turn shares. Without this,
      // Runtime stops the handle and its runs when a reply is lost, and no later turn can use it.
      preserveEnvironment: true,
      onAdmission: turn.onAdmission,
    })
  } catch (error) {
    const refusal = bridgeStartFailure(error, plan.prepared.runner)
    if (!(refusal instanceof NativeContinuationRefusedError)) throw refusal
    throw await withObservedBoundaryAdmission(refusal, () =>
      bridgeAdmitsObservedBoundary(plan.prepared),
    )
  }
}

/**
 * The Bridge's root document names `capabilities.nativeContinuation` when it admits a native
 * continuation that names the boundary it observed after refusing a turn whose session the
 * runner moved on. Braid keys on that answer, never on the Bridge's version.
 */
export const CLI_BRIDGE_OBSERVED_BOUNDARY_CONTINUATION =
  'cli-bridge.native-continuation.observed-boundary.v1'

async function bridgeAdmitsObservedBoundary(
  prepared: PreparedCliBridgeConnection,
): Promise<boolean> {
  const fetcher = prepared.fetch ?? globalThis.fetch
  const response = await fetcher(`${prepared.bridgeUrl.replace(/\/+$/u, '')}/`, {
    headers: { authorization: `Bearer ${prepared.bearerToken}` },
    signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok) return false
  const document: unknown = await response.json()
  const capabilities = Reflect.get(Object(document), 'capabilities')
  return (
    Reflect.get(Object(capabilities), 'nativeContinuation') ===
    CLI_BRIDGE_OBSERVED_BOUNDARY_CONTINUATION
  )
}

export async function reconnectCliBridgeRetainedRun(
  plan: CliBridgeRetainedPlan,
  controlRef: AgentExactRunControlRef,
): Promise<RetainedRunHandle | null> {
  return reconnectRetainedRun({ provider: plan.provider, controlRef })
}

/**
 * Follow a turn whose dispatch Braid never saw confirmed: the run it started, when the Bridge
 * holds one, and otherwise the same turn sent again.
 */
async function recoverCliBridgeRetainedRun(
  plan: CliBridgeRetainedPlan,
  input: RetainedExecutionRecoveryContext & {
    readonly admission: RetainedRunAdmissionRecord
    readonly onRetainedAdmission?: RetainedRunAdmissionRecorder
    readonly signal?: AbortSignal
  },
): Promise<RetainedRunHandle | null> {
  const admission = headlessRetainedAdmission(input.admission)
  if (admission === undefined || admission.phase === 'dispatched') return null
  // Only a caller that records admissions may send the turn; a status read just looks it up.
  if (input.receipt === undefined || input.onRetainedAdmission === undefined) return null
  if (admission.phase === 'environment') {
    const controlRef = await discoverCliBridgeControlRef(plan, input.receipt.runId, input.signal)
    if (controlRef !== null) return reconnectCliBridgeRetainedRun(plan, controlRef)
  }
  if (input.withdrawn === true) return null
  const { requested } = input.receipt
  const text = input.sent?.text ?? requested.text
  if (
    canonicalAgentProfileDigestHex(plan.prepared.profile) !== input.receipt.profileDigest ||
    (input.sent === undefined && holdsRedactedText(text))
  )
    throw new RunStartRefusedError(
      'This message never reached the runner. Braid keeps only a copy with its secrets masked, so it does not send it again. Send it again yourself.',
    )
  return dispatchCliBridgeTurn(plan, {
    text,
    attachments: requested.attachments,
    interactions: requested.interactions,
    contextTransfer: plan.prepared.contextTransfer,
    contextTransferReceipt: requested.portableContextTransferReceipt,
    turnId: admission.turnId,
    idempotencyKey: plan.environmentIdempotencyKey,
    sessionId: admission.sessionId,
    executionId: admission.executionId,
    signal: input.signal,
    onAdmission: input.onRetainedAdmission,
    ...(admission.phase === 'intent'
      ? { intent: { ...admission, idempotencyKey: plan.environmentIdempotencyKey } }
      : {}),
  })
}

/** Recover the exact server-issued digest after a client crashed during dispatch. */
export async function discoverCliBridgeControlRef(
  plan: CliBridgeRetainedPlan,
  _braidRunId: string,
  signal?: AbortSignal,
): Promise<AgentExactRunControlRef | null> {
  if (plan.environmentId === undefined || plan.providerSessionId === undefined) return null
  return plan.provider.lookupRun({
    runId: plan.executionId,
    environmentId: plan.environmentId,
    sessionId: plan.providerSessionId,
    executionId: plan.executionId,
    ...(signal === undefined ? {} : { signal }),
  })
}

/**
 * The session's runner commands as the provider lists them from the Bridge: empty when the
 * runner cannot list its commands, a rejection when the Bridge does not hold the session.
 */
function runnerCommandReader(
  provider: CliBridgeProvider,
  sessionId: string,
): NonNullable<RetainedExecutionPlan['runnerCommands']> {
  return async (signal) =>
    parseRunnerCommands(
      await provider.runnerCommands({ sessionId, ...(signal === undefined ? {} : { signal }) }),
    )
}

/**
 * A turn that asks for the plan interaction runs in the runner's own plan mode. Braid asks for
 * that interaction only on a plan turn of a route whose document advertises it, and the Bridge
 * returns the runner to its earlier mode on the next ordinary turn.
 */
function turnProviderOptions(interactions: ExecuteTurnInput['interactions']): {
  readonly providerOptions?: { readonly permissionMode: 'plan' }
} {
  return interactions?.plan === true ? { providerOptions: { permissionMode: 'plan' } } : {}
}

function cliBridgeTurnOptions(
  input: Pick<ExecuteTurnInput, 'interactions'>,
): { readonly permissionMode: 'plan' } | undefined {
  return turnProviderOptions(input.interactions).providerOptions
}

/**
 * The Bridge reads the runner's own session id from the create's provider options and makes it
 * part of the session's identity, so every create of the session sends the same value.
 */
function nativeSessionOptions(plan: CliBridgeRetainedPlan): {
  readonly providerOptions?: { readonly nativeSessionId: string }
} {
  const nativeSessionId = plan.prepared.nativeSessionId
  return nativeSessionId === undefined ? {} : { providerOptions: { nativeSessionId } }
}

/** One provider session keeps one Bridge environment across every retained turn. */
function retainedEnvironmentIdempotencyKey(providerSessionId: string): string {
  return stableProviderId('environment-braid-', providerSessionId)
}

function cliBridgeWorkspace(plan: CliBridgeRetainedPlan): WorkspaceRequest {
  if (plan.prepared.capabilities.workspace.cwdBases?.host !== true) {
    throw new Error('CLI Bridge does not advertise host workspace cwd support')
  }
  return { cwd: { base: 'host', path: plan.prepared.workspace } }
}

function headlessRetainedAdmission(
  admission: RetainedRunAdmissionRecord | undefined,
): HeadlessRetainedAdmission | undefined {
  if (
    admission?.phase !== 'intent' &&
    admission?.phase !== 'environment' &&
    admission?.phase !== 'dispatched'
  ) {
    return undefined
  }
  return admission
}

function admissionProvider(admission: HeadlessRetainedAdmission): string {
  return admission.phase === 'dispatched' ? admission.controlRef.provider : admission.provider
}
