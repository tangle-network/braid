import { bindTangleTurnAttachments } from './tangle-turn-attachments.js'
import { retainedCapabilities } from './retained-execution-projection.js'
import type { TurnAttachment } from '../../domain/turn-input.js'
import {
  type AgentExactRunControlRef,
  type AgentProfile,
  type WorkspaceRequest,
  workspaceCwdPathForBase,
  contextTransferResultMatchesRequest,
} from '@tangle-network/agent-interface'
import type {
  AgentEnvironmentCapabilities,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import type { ExecutorFactory } from '@tangle-network/agent-runtime/kernel'
import type { BackendType } from '@tangle-network/sandbox'
import { ConnectionError } from '../../app/connection-errors.js'
import { snapshotWorkspaceRequest, workspaceRequestDigest } from '../../app/workspace-request.js'
import { canonicalDigest } from '../../domain/canonical.js'
import type { ConnectionRecord, ConnectionResourceRequest } from '../../domain/entities.js'
import type { ConnectionId } from '../../domain/ids.js'
import type { ExecuteTurnInput, RetainedExecutionRecoveryContext } from '../../ports/execution.js'
import {
  harnessSupportsModel,
  snapHarnessToModel,
} from '@tangle-network/agent-interface/harness-capabilities'
import { nitroVerifiersForConnection } from '../connections/nitro-confidential-attestation.js'
import { tangleModelCredentialsForConnection } from '../connections/tangle-model-credentials.js'
import {
  createTangleRetainedControlLookup,
  supportsTangleRetainedControlLookup,
} from '../connections/tangle-retained-control-lookup.js'
import type {
  ExecutionObservationSource,
  PreparedExecution,
  SandboxLifecyclePolicy,
} from './prepared-execution.js'
import {
  connectionRecord,
  exactExecutionProfile,
  freezeExecution,
  type ProductionBackendResolverOptions,
  type ProductionExecutionSelection,
  requiredProfileModel,
  requiredProfileRunner,
  safeExecutionId,
  stableProviderId,
} from './production-backend-common.js'
import { observeSandboxClient } from './sandbox-observation.js'
import {
  BRAID_SANDBOX_OWNER,
  retainedSandboxIdentity,
  retainedSandboxLifecycle,
  withRetainedSandboxPolicy,
} from './tangle-sandbox-retention.js'

export async function resolveTangleSandboxBackend(
  options: ProductionBackendResolverOptions,
  input: ExecuteTurnInput,
  selection: ProductionExecutionSelection,
  connectionId: ConnectionId,
): Promise<PreparedExecution> {
  const record = connectionRecord(connectionId, options)
  if (record.providerOptions.lifecycle === 'retained') {
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      'A retained Tangle sandbox connection must execute through the retained execution port',
      { connectionId },
    )
  }
  if (input.sessionId !== undefined) {
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      'Tangle sandbox session continuity is unavailable until retained environment recovery is supported',
      { connectionId },
    )
  }
  const { profile, model, runner } = await tangleExecutionIdentity(input, selection, connectionId)

  const [
    { createSandboxClient, withConnectionRouting },
    { createTangleProvider },
    { createExecutor, providerAsSandboxClient },
  ] = await Promise.all([
    import('../connections/production-connection-providers.js'),
    import('@tangle-network/agent-provider-tangle'),
    import('@tangle-network/agent-runtime/kernel'),
  ])
  const lifecycle = sandboxLifecycle()
  const idempotencyKey = stableProviderId('env-braid-', input.runId)
  const workspaceRequest = snapshotWorkspaceRequest(input.workspaceRequest)
  const workspaceRequestDigestValue = workspaceRequestDigest(workspaceRequest)
  const resourceRequest = connectionResourceRequest(record)
  const secretNames = connectionSecretNames(record)
  const environmentMetadata = Object.freeze({
    owner: BRAID_SANDBOX_OWNER,
    lifecycle: 'ephemeral' as const,
  })
  const environmentRequestDigest = canonicalDigest({
    kind: 'tangle-sandbox-environment-request',
    idempotencyKey,
    metadata: environmentMetadata,
    workspaceRequest: workspaceRequest ?? null,
    ...(resourceRequest === undefined ? {} : { resourceRequest }),
    ...(secretNames === undefined ? {} : { secretNames }),
    ...(record.providerOptions.routing === undefined
      ? {}
      : { routing: record.providerOptions.routing }),
  })
  const rawClient = await createSandboxClient(record, options, input.signal)
  const observedClient = observeSandboxClient(rawClient, lifecycle)
  const confidential = nitroVerifiersForConnection(record, options)
  const modelCredentials = tangleModelCredentialsForConnection(record, options)
  const sdkProvider = createTangleProvider({
    client: observedClient.client,
    defaultBackend: runner,
    name: 'tangle-sandbox',
    ...(modelCredentials === undefined ? {} : { modelCredentials }),
    ...(confidential?.tangle === undefined
      ? {}
      : { confidentialAttestationVerifier: confidential.tangle }),
  })
  const runtimeProvider = withConnectionRouting(providerWithoutSandboxOptions(sdkProvider), record)
  const capabilities = capabilitiesForLifecycle(await sdkProvider.capabilities(), lifecycle)
  assertTangleWorkspaceCwdCapability(workspaceRequest, capabilities)
  const providerSessionId = providerSessionFor(input, capabilities)
  const backend = Object.freeze({
    kind: 'executor' as const,
    factory: ((spec, context) =>
      createExecutor({
        backend: 'sandbox',
        sandboxClient: providerAsSandboxClient(runtimeProvider, {
          defaults: {
            profile,
            backend: runner,
            ...(workspaceRequest === undefined ? {} : { workspace: workspaceRequest }),
            ...(resourceRequest === undefined ? {} : { resources: resourceRequest }),
            ...(secretNames === undefined ? {} : { secrets: [...secretNames] }),
            metadata: environmentMetadata,
            name: record.name,
            idempotencyKey,
            signal: context.signal,
          },
          requireTerminalEvent: true,
        }),
        maxIterations: 1,
      })(spec, context)) satisfies ExecutorFactory<unknown>,
    profile,
    agentRunName: model,
  })
  return freezeExecution({
    kind: 'prepared-execution' as const,
    backend,
    capabilities,
    observation: observedClient.observation,
    ...(providerSessionId === undefined ? {} : { providerSessionId }),
    materializationReceipt: {
      provider: 'tangle-sandbox',
      backend: 'executor',
      connectionId,
      environmentRequestDigest,
      ...(workspaceRequestDigestValue === undefined
        ? {}
        : { workspaceRequestDigest: workspaceRequestDigestValue }),
      lifecycle: lifecycle.mode,
      cleanup: lifecycle.cleanup,
      continuity: lifecycle.continuity,
      ...(lifecycle.reason === undefined ? {} : { continuityReason: lifecycle.reason }),
      portableContext: 'unavailable',
      model,
      runner,
    },
  })
}

export interface PreparedTangleRetainedConnection {
  readonly profile: Readonly<AgentProfile>
  readonly model: string
  readonly runner: BackendType
  readonly provider: AgentEnvironmentProvider
  readonly capabilities: AgentEnvironmentCapabilities
  readonly observation: ExecutionObservationSource
  readonly providerSessionId: string
  readonly workspaceRequest?: Readonly<WorkspaceRequest>
  /** Connection-owned compute request sent with every environment create. */
  readonly resourceRequest?: ConnectionResourceRequest
  /** Connection-owned stored Sandbox secret names granted with every environment create. */
  readonly secretNames?: readonly string[]
  readonly environmentIdempotencyKey: string
  readonly environmentName: string
  readonly environmentMetadata: Readonly<Record<string, unknown>>
  readonly idleTtlSeconds: number
  readonly executionId?: string
  readonly environmentId?: string
  readonly providerRunId?: string
  readonly discoverControlRef: (
    braidRunId: string,
    signal?: AbortSignal,
    executionId?: string,
  ) => Promise<AgentExactRunControlRef | null>
  readonly turnAttachments?: () => readonly TurnAttachment[]
  readonly releaseTurnAttachments?: () => void
  readonly materializationReceipt: Readonly<Record<string, unknown>>
}

/** Resolve a retained cloud session without creating the sandbox. */
export async function resolveTangleSandboxRetainedConnection(
  options: ProductionBackendResolverOptions,
  input: ExecuteTurnInput,
  selection: ProductionExecutionSelection,
  connectionId: ConnectionId,
  recovery?: Pick<RetainedExecutionRecoveryContext, 'receipt'>,
): Promise<PreparedTangleRetainedConnection> {
  const record = connectionRecord(connectionId, options)
  const idleTtlSeconds = record.providerOptions.idleTtlSeconds
  if (record.providerOptions.lifecycle !== 'retained' || idleTtlSeconds === undefined) {
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      'The retained Tangle port requires lifecycle=retained and idleTtlSeconds',
      { connectionId },
    )
  }
  const { profile, model, runner } = await tangleExecutionIdentity(input, selection, connectionId)
  const workspaceRequest = snapshotWorkspaceRequest(input.workspaceRequest)
  const resourceRequest = connectionResourceRequest(record)
  const secretNames = connectionSecretNames(record)
  const providerSessionId =
    input.contextTransferReceipt?.sessionId ??
    input.sessionId ??
    stableProviderId('session-braid-', input.runId)
  const transferred =
    input.contextTransfer !== undefined &&
    input.contextTransferReceipt !== undefined &&
    contextTransferResultMatchesRequest(input.contextTransfer, input.contextTransferReceipt)
  if (input.contextTransfer !== undefined && !transferred)
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      'A transferred Tangle session requires its exact accepted receipt',
      { connectionId },
    )
  if (
    input.contextTransferReceipt !== undefined &&
    (!transferred ||
      (input.sessionId !== undefined && input.sessionId !== input.contextTransferReceipt.sessionId))
  )
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      'The selected session conflicts with the accepted Tangle context transfer receipt',
      { connectionId },
    )
  if (!transferred && !providerSessionId.startsWith('session-braid-')) {
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      'Retained Tangle continuation requires a Braid-owned provider session',
      { connectionId },
    )
  }
  const identity = retainedSandboxIdentity(
    transferred ? stableProviderId('session-braid-', input.runId) : providerSessionId,
  )
  const lifecycle = retainedSandboxLifecycle(idleTtlSeconds)
  const [{ createSandboxClient, withConnectionRouting }, tangle] =
    await Promise.all([
      import('../connections/production-connection-providers.js'),
      import('@tangle-network/agent-provider-tangle'),
    ])
  const rawClient = await createSandboxClient(record, options, input.signal)
  if (
    options.tangleRetainedControlLookup === undefined &&
    !supportsTangleRetainedControlLookup(rawClient)
  ) {
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      'Retained Tangle execution requires Sandbox list and get for exact dispatch lookup',
      { connectionId },
    )
  }
  if (rawClient.get === undefined) {
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      'Retained Tangle execution requires exact sandbox reconstruction',
      { connectionId },
    )
  }
  const boundedClient = withRetainedSandboxPolicy(rawClient, idleTtlSeconds)
  const observedClient = observeSandboxClient(boundedClient, lifecycle)
  const retainedControlLookup =
    options.tangleRetainedControlLookup ?? createTangleRetainedControlLookup(observedClient.client)
  const confidential = nitroVerifiersForConnection(record, options)
  const modelCredentials = tangleModelCredentialsForConnection(record, options)
  let bound: ReturnType<typeof bindTangleTurnAttachments> | undefined
  const attachments = recovery?.receipt?.requested.attachments ?? input.attachments
  const localFiles =
    input.mode !== 'interactive' &&
    attachments?.some((part) => part.path !== undefined && part.url === undefined)
  const provider = withConnectionRouting(
    tangle.createTangleProvider({
      ...(localFiles
        ? {
            readTurnAttachment: (digest: string, signal?: AbortSignal) => {
              if (!bound) throw new Error('The selected Tangle turn has no bound attachments')
              return bound.read(digest, signal)
            },
          }
        : {}),
      client: observedClient.client,
      defaultBackend: runner,
      name: 'tangle-sandbox',
      ...(modelCredentials === undefined ? {} : { modelCredentials }),
      ...(confidential?.tangle === undefined
        ? {}
        : { confidentialAttestationVerifier: confidential.tangle }),
    }),
    record,
  )
  const reportedCapabilities = await provider.capabilities()
  assertTangleWorkspaceCwdCapability(workspaceRequest, reportedCapabilities)
  const retained = reportedCapabilities.retainedControl
  if (
    retained?.exactRunIdentity !== true ||
    retained.resultIdentity !== true ||
    retained.eventIdentity !== true ||
    retained.cancellationIdempotency !== true ||
    !reportedCapabilities.streaming.replay ||
    !reportedCapabilities.streaming.detach ||
    !reportedCapabilities.streaming.turnIdempotency
  ) {
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      'The published Tangle provider did not report exact retained-run control',
      { connectionId },
    )
  }
  if (transferred && reportedCapabilities.contextTransfer?.attach !== true)
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      'The selected Tangle deployment cannot attach an accepted context transfer',
      { connectionId },
    )
  const supported = retainedCapabilities(reportedCapabilities).inputParts
  if (attachments && localFiles && attachments.every((part) => supported?.includes(part.type))) {
    if (
      !('tangleTurnAttachmentUrl' in tangle) ||
      typeof tangle.tangleTurnAttachmentUrl !== 'function' ||
      !('MAX_TANGLE_TURN_ATTACHMENT_BYTES' in tangle) ||
      typeof tangle.MAX_TANGLE_TURN_ATTACHMENT_BYTES !== 'number'
    ) {
      throw new Error('The selected Tangle provider cannot carry local attachment bytes')
    }
    const urlForDigest = tangle.tangleTurnAttachmentUrl
    bound = bindTangleTurnAttachments(
      attachments,
      (digest) => urlForDigest(digest),
      tangle.MAX_TANGLE_TURN_ATTACHMENT_BYTES,
      recovery === undefined
        ? undefined
        : { digests: recovery.receipt?.materializationReceipt?.attachmentDigests },
      input.signal,
    )
  }
  const turnAttachments = bound?.parts ?? (localFiles ? () => {
    throw new Error('The selected Tangle provider no longer accepts these attachments')
  } : undefined)
  const capabilities = reportedCapabilities
  const environmentRequestDigest = canonicalDigest({
    kind: 'tangle-retained-environment-request',
    idempotencyKey: identity.environmentIdempotencyKey,
    name: identity.name,
    metadata: identity.metadata,
    idleTtlSeconds,
    workspaceRequest: workspaceRequest ?? null,
    ...(resourceRequest === undefined ? {} : { resourceRequest }),
    ...(secretNames === undefined ? {} : { secretNames }),
    ...(record.providerOptions.routing === undefined
      ? {}
      : { routing: record.providerOptions.routing }),
  })
  const workspaceRequestDigestValue = workspaceRequestDigest(workspaceRequest)
  return freezeExecution({
    profile,
    model,
    runner,
    provider,
    capabilities,
    ...(turnAttachments === undefined ? {} : { turnAttachments }),
    ...(bound === undefined ? {} : { releaseTurnAttachments: bound.release }),
    observation: observedClient.observation,
    providerSessionId,
    ...(input.contextTransferReceipt === undefined
      ? {}
      : {
          executionId: input.contextTransferReceipt.executionId,
          environmentId: input.contextTransferReceipt.environmentId,
          providerRunId: input.contextTransferReceipt.runId,
        }),
    ...(workspaceRequest === undefined ? {} : { workspaceRequest }),
    ...(resourceRequest === undefined ? {} : { resourceRequest }),
    ...(secretNames === undefined ? {} : { secretNames }),
    environmentIdempotencyKey: identity.environmentIdempotencyKey,
    environmentName: identity.name,
    environmentMetadata: identity.metadata,
    idleTtlSeconds,
    discoverControlRef: (braidRunId, signal, executionId = safeExecutionId(braidRunId)) =>
      retainedControlLookup({
        connectionId,
        braidRunId,
        providerSessionId,
        executionId,
        environmentIdempotencyKey: identity.environmentIdempotencyKey,
        ...(signal === undefined ? {} : { signal }),
      }),
    materializationReceipt: {
      ...(bound === undefined ? {} : { attachmentDigests: bound.digests }),
      provider: 'tangle-sandbox',
      backend: 'environment-provider',
      connectionId,
      environmentRequestDigest,
      ...(workspaceRequestDigestValue === undefined
        ? {}
        : { workspaceRequestDigest: workspaceRequestDigestValue }),
      lifecycle: lifecycle.mode,
      cleanup: lifecycle.cleanup,
      continuity: lifecycle.continuity,
      idleTtlSeconds,
      portableContext: 'unavailable',
      model,
      runner,
    },
  })
}

/**
 * Copy the saved compute request so a later registry change cannot alter a prepared run.
 * Digests omit the field when absent, so runs without resources keep their prior identity.
 */
function connectionResourceRequest(
  record: ConnectionRecord,
): ConnectionResourceRequest | undefined {
  const resources = record.providerOptions.resources
  if (resources === undefined) return undefined
  return Object.freeze({
    ...(resources.cpu === undefined ? {} : { cpu: resources.cpu }),
    ...(resources.memoryMb === undefined ? {} : { memoryMb: resources.memoryMb }),
    ...(resources.diskMb === undefined ? {} : { diskMb: resources.diskMb }),
    ...(resources.gpu === undefined ? {} : { gpu: resources.gpu }),
  })
}

/**
 * Copy the saved stored-secret names so a later registry change cannot alter a prepared run.
 * Digests omit the field when absent, so runs without grants keep their prior identity.
 */
function connectionSecretNames(record: ConnectionRecord): readonly string[] | undefined {
  const names = record.providerOptions.secrets
  return names === undefined ? undefined : Object.freeze([...names])
}

/** Reject a workspace path before Tangle can allocate an environment. */
export function assertTangleWorkspaceCwdCapability(
  workspaceRequest: Readonly<WorkspaceRequest> | undefined,
  capabilities: AgentEnvironmentCapabilities,
): void {
  const cwd = workspaceRequest?.cwd
  if (cwd === undefined) return
  workspaceCwdPathForBase(cwd, 'repository', 'Tangle')
  if (capabilities.workspace.cwdBases?.repository !== true) {
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      'Tangle does not advertise repository workspace cwd support',
    )
  }
}

function sandboxLifecycle(): SandboxLifecyclePolicy {
  return {
    mode: 'ephemeral',
    cleanup: 'delete-after-turn',
    continuity: 'unavailable',
    reason: 'Retained Tangle environment recovery is not exposed by the current Braid port',
  }
}

function providerWithoutSandboxOptions(
  provider: AgentEnvironmentProvider,
): AgentEnvironmentProvider {
  return {
    ...provider,
    async create(input) {
      const { providerOptions: _providerOptions, ...neutralInput } = input
      return provider.create(neutralInput)
    },
  }
}
function capabilitiesForLifecycle(
  capabilities: AgentEnvironmentCapabilities,
  lifecycle: SandboxLifecyclePolicy,
): AgentEnvironmentCapabilities {
  if (lifecycle.continuity === 'session') return capabilities
  return {
    ...capabilities,
    sessions: { ...capabilities.sessions, continue: false, list: false, messages: false },
    branching: { ...capabilities.branching, checkpoint: false, fork: false },
  }
}

function providerSessionFor(
  input: ExecuteTurnInput,
  capabilities: AgentEnvironmentCapabilities,
): string | undefined {
  if (!capabilities.sessions.continue) return undefined
  return input.sessionId ?? stableProviderId('session-braid-', input.runId)
}

async function tangleExecutionIdentity(
  input: ExecuteTurnInput,
  selection: ProductionExecutionSelection,
  connectionId: ConnectionId,
): Promise<{
  readonly profile: Readonly<AgentProfile>
  readonly model: string
  readonly runner: BackendType
}> {
  const profile = await exactExecutionProfile(input.profile, selection, connectionId)
  const model = requiredProfileModel(profile, connectionId)
  const runner = await sandboxBackendType(profile, connectionId)
  if (!harnessSupportsModel(runner, model)) {
    const suggestedRunner = snapHarnessToModel(runner, model)
    const runnerChoice =
      suggestedRunner === runner
        ? 'choose a runner compatible with this model'
        : `choose runner=${suggestedRunner} to keep model=${model}`
    throw new ConnectionError(
      'CONNECTION_MODEL_HARNESS_MISMATCH',
      `Profile field harness=${runner} does not support model=${model}. The authored profile was not changed; ${runnerChoice}, or choose a model advertised for runner=${runner}.`,
      { connectionId },
    )
  }
  return { profile, model, runner }
}

async function sandboxBackendType(
  profile: Readonly<AgentProfile>,
  connectionId: ConnectionId,
): Promise<BackendType> {
  const requested = requiredProfileRunner(profile, connectionId)
  try {
    const { parseBackendType } = await import('@tangle-network/sandbox')
    return parseBackendType(requested)
  } catch {
    throw new ConnectionError(
      'CONNECTION_UNSUPPORTED',
      'The selected runner is not supported by the published sandbox package',
      { connectionId },
    )
  }
}
