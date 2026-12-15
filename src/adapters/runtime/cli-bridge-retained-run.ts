import {
  type AgentEnvironmentCapabilities,
  type AgentExactRunControlRef,
  NativeContextBoundaryProofSchema,
  type WorkspaceRequest,
} from '@tangle-network/agent-interface'
import type { CliBridgeProvider } from '@tangle-network/agent-provider-cli-bridge'
import {
  type RetainedRunHandle,
  reconnectRetainedRun,
  recoverRetainedRun,
  startRetainedRun,
} from '@tangle-network/agent-runtime/kernel'
import { canonicalDigest } from '../../domain/canonical.js'
import { publicMaterializationReceipt } from '../../domain/materialization-receipt.js'
import { parseRunnerCommands } from '../../domain/runner-commands.js'
import type { RuntimeEventEnvelope } from '../../domain/runtime-events.js'
import {
  type ExecuteTurnInput,
  NativeContinuationRefusedError,
  type RetainedExecutionRecoveryContext,
  type RetainedRunAdmissionRecord,
  type RetainedRunAdmissionRecorder,
} from '../../ports/execution.js'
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
  const environmentIdempotencyKey =
    admission?.idempotencyKey ?? retainedEnvironmentIdempotencyKey(providerSessionId)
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
    discover: (braidRunId, signal) => discoverCliBridgeControlRef(plan, braidRunId, signal),
    observe: () => prepared.observation.snapshot(),
    runnerCommands: runnerCommandReader(provider, providerSessionId),
    ...(prepared.closeSession === undefined ? {} : { closeSession: prepared.closeSession }),
    turnOptions: cliBridgeTurnOptions,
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
  try {
    return await startRetainedRun({
      provider: plan.provider,
      ...(input.contextTransferReceipt === undefined
        ? {}
        : { contextTransferReceipt: input.contextTransferReceipt }),
      environment: {
        profile: plan.prepared.profile,
        backend: plan.prepared.runner,
        workspace: cliBridgeWorkspace(plan),
        idempotencyKey: plan.environmentIdempotencyKey,
        ...nativeSessionOptions(plan),
      },
      turn: {
        ...providerTurnContent(input.text, input.attachments),
        turnId: exactTurnId(input),
        interactions: input.interactions ?? {},
        ...turnProviderOptions(input.interactions),
        signal: input.signal,
        ...(input.contextTransfer === undefined ? {} : { contextTransfer: input.contextTransfer }),
      },
      identity: {
        sessionId: plan.prepared.providerSessionId,
        executionId: plan.executionId,
      },
      onAdmission: input.onRetainedAdmission,
    })
  } catch (error) {
    const refusal = boundaryRefusal(error)
    if (refusal === undefined) throw error
    throw await withObservedBoundaryAdmission(plan, refusal)
  }
}

/**
 * The Bridge's root document names `capabilities.nativeContinuation` when it admits a native
 * continuation that names the boundary it observed after refusing a turn whose session the
 * runner moved on. Braid keys on that answer, never on the Bridge's version.
 */
export const CLI_BRIDGE_OBSERVED_BOUNDARY_CONTINUATION =
  'cli-bridge.native-continuation.observed-boundary.v1'

async function withObservedBoundaryAdmission(
  plan: CliBridgeRetainedPlan,
  refusal: NativeContinuationRefusedError,
): Promise<NativeContinuationRefusedError> {
  if (refusal.actualBoundary === undefined) return refusal
  const admits = await bridgeAdmitsObservedBoundary(plan.prepared).catch(() => false)
  if (!admits) return refusal
  return new NativeContinuationRefusedError({
    ...(refusal.status === undefined ? {} : { status: refusal.status }),
    ...(refusal.expectedBoundary === undefined
      ? {}
      : { expectedBoundary: refusal.expectedBoundary }),
    actualBoundary: refusal.actualBoundary,
    continuesFromObservedBoundary: true,
  })
}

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

/**
 * The Bridge refuses a turn on a retained session whose native boundary moved since the turn it
 * last recorded: HTTP 409 `context_boundary_mismatch`, as when the runner took a turn on its own
 * outside the Bridge. It refuses a turn on a session it lost across its own restart with HTTP 404
 * `unknown_session`. The provider passes either answer on as its rejected-request error; nothing
 * ran, and the same turn sent again is refused the same way.
 */
function boundaryRefusal(error: unknown): NativeContinuationRefusedError | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    const message = Reflect.get(current, 'message')
    if (
      Reflect.get(current, 'status') === 404 &&
      typeof message === 'string' &&
      message.startsWith(REJECTED_404)
    ) {
      const failure = bridgeErrorBody(message.slice(REJECTED_404.length))
      if (failure?.type === 'unknown_session')
        return new NativeContinuationRefusedError({
          status: 'unknown_session',
          ...(typeof failure.message === 'string' ? { providerMessage: failure.message } : {}),
        })
    }
    if (
      Reflect.get(current, 'status') === 409 &&
      typeof message === 'string' &&
      message.startsWith(REJECTED_409)
    ) {
      const failure = bridgeErrorBody(message.slice(REJECTED_409.length))
      if (failure?.type === 'context_boundary_mismatch') {
        // A Bridge that reports where it expected the session and where it observed it.
        const expected = NativeContextBoundaryProofSchema.safeParse(failure.expectedBoundary)
        const actual = NativeContextBoundaryProofSchema.safeParse(failure.actualBoundary)
        return new NativeContinuationRefusedError({
          status: 'boundary_mismatch',
          ...(typeof failure.message === 'string' ? { providerMessage: failure.message } : {}),
          ...(expected.success ? { expectedBoundary: expected.data } : {}),
          ...(actual.success ? { actualBoundary: actual.data } : {}),
        })
      }
    }
    current = Reflect.get(current, 'cause')
  }
  return undefined
}

const REJECTED_409 = 'cli-bridge 409: '
const REJECTED_404 = 'cli-bridge 404: '

/** The `error` object of a Bridge error response: `{"error":{"message":…,"type":…}}`. */
function bridgeErrorBody(text: string):
  | {
      readonly type: unknown
      readonly message: unknown
      readonly expectedBoundary: unknown
      readonly actualBoundary: unknown
    }
  | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  const failure =
    typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'error') : undefined
  if (typeof failure !== 'object' || failure === null) return undefined
  return {
    type: Reflect.get(failure, 'type'),
    message: Reflect.get(failure, 'message'),
    expectedBoundary: Reflect.get(failure, 'expected_boundary'),
    actualBoundary: Reflect.get(failure, 'actual_boundary'),
  }
}

export async function reconnectCliBridgeRetainedRun(
  plan: CliBridgeRetainedPlan,
  controlRef: AgentExactRunControlRef,
): Promise<RetainedRunHandle | null> {
  return reconnectRetainedRun({ provider: plan.provider, controlRef })
}

async function recoverCliBridgeRetainedRun(
  plan: CliBridgeRetainedPlan,
  input: RetainedExecutionRecoveryContext & {
    readonly admission: RetainedRunAdmissionRecord
    readonly onRetainedAdmission?: RetainedRunAdmissionRecorder
    readonly signal?: AbortSignal
  },
): Promise<RetainedRunHandle | null> {
  const admission = headlessRetainedAdmission(input.admission)
  if (admission === undefined) return null
  if (admission.phase === 'intent') {
    if (input.receipt === undefined || input.onRetainedAdmission === undefined) return null
    const result = await recoverRetainedRun({
      provider: plan.provider,
      admission,
      replay: {
        ...(input.receipt.requested.portableContextTransferReceipt === undefined
          ? {}
          : { contextTransferReceipt: input.receipt.requested.portableContextTransferReceipt }),
        environment: {
          profile: plan.prepared.profile,
          backend: plan.prepared.runner,
          workspace: cliBridgeWorkspace(plan),
          idempotencyKey: admission.idempotencyKey,
          ...nativeSessionOptions(plan),
        },
        turn: {
          ...providerTurnContent(input.receipt.requested.text, input.receipt.requested.attachments),
          turnId: admission.turnId,
          interactions: input.receipt.requested.interactions ?? {},
          ...turnProviderOptions(input.receipt.requested.interactions),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          ...(plan.prepared.contextTransfer === undefined
            ? {}
            : { contextTransfer: plan.prepared.contextTransfer }),
        },
        identity: {
          sessionId: admission.sessionId,
          executionId: admission.executionId,
        },
      },
      onAdmission: input.onRetainedAdmission,
    })
    return result.outcome === 'recovered' ? result.handle : null
  }
  if (admission.phase !== 'environment') return null
  const result = await recoverRetainedRun({
    provider: plan.provider,
    environmentId: admission.environmentId,
    sessionId: admission.sessionId,
    executionId: admission.executionId,
  })
  return result.outcome === 'recovered' ? result.handle : null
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
