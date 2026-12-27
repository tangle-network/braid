import { snapshotAgentProfile } from '@tangle-network/agent-interface/profile-snapshot'
import { type AgentProfile, harnessTypeSchema } from '@tangle-network/agent-interface'
import { materializeBridgeModelRoute } from '../adapters/connections/cli-bridge-model-route.js'
import { nitroVerifiersForConnection } from '../adapters/connections/nitro-confidential-attestation.js'
import type { ProductionConnectionOptions } from '../adapters/connections/production-connections.js'
import {
  connectionEndpoint,
  createConnectionProviderResolver,
  createTangleEnvironmentProvider,
  createTangleWorkspaceBranchingProvider,
} from '../adapters/connections/production-connections.js'
import {
  AgentRuntimeExecutionPort,
  type AgentTurnBackendResolver,
} from '../adapters/runtime/agent-runtime-execution.js'
import { listCliBridgeNativeSessions } from '../adapters/runtime/cli-bridge-native-sessions.js'
import { CliBridgeRetainedExecutionPort } from '../adapters/runtime/cli-bridge-retained-execution.js'
import { bridgeTerminalConnection } from '../adapters/runtime/cli-bridge-terminal-connection.js'
import { ConnectionRoutingExecutionPort } from '../adapters/runtime/connection-routing-execution.js'
import { ModeRoutingExecutionPort } from '../adapters/runtime/mode-routing-execution.js'
import { NativeInteractiveRunBroker } from '../adapters/runtime/native-interactive-run-broker.js'
import {
  createProductionBackendResolver,
  type ProductionBackendResolverOptions,
  resolveProductionCliBridgeConnection,
  resolveProductionRegisteredRetainedConnection,
  resolveProductionTangleRetainedConnection,
} from '../adapters/runtime/production-backend-resolver.js'
import { prepareCliBridgeProviderRoute } from '../adapters/runtime/production-cli-bridge-backend.js'
import { createProviderContextTransferPort } from '../adapters/runtime/provider-context-transfer.js'
import { ProviderRetainedExecutionPort } from '../adapters/runtime/provider-retained-execution.js'
import { RuntimeSupervisorController } from '../adapters/runtime/supervisor-control.js'
import { TangleRetainedExecutionPort } from '../adapters/runtime/tangle-retained-execution.js'
import { TangleRetainedInteractiveExecutionPort } from '../adapters/runtime/tangle-retained-interactive-execution.js'
import type { ConnectionRecord } from '../domain/entities.js'
import type {
  ExecuteTurnInput,
  ExecutionPort,
  RetainedExecutionRecoveryContext,
  RetainedRunAdmissionRecord,
} from '../ports/execution.js'
import type { NativeInteractiveExecutionControl } from '../ports/native-interactive-execution.js'
import { ConnectionError } from './connection-errors.js'
import { ConnectionRegistry, connectionExecutionDigest } from './connections.js'
import { AppError } from './errors.js'
import { assertValidProfile } from './profile-validation.js'
import { snapshotWorkspaceRequest, type WorkspaceRequest } from './workspace-request.js'

export type ProductionCompositionErrorCode =
  | 'PRODUCTION_CONFIGURATION_REQUIRED'
  | 'PRODUCTION_PROFILE_INVALID'
  | 'PRODUCTION_CONNECTION_REQUIRED'
  | 'PRODUCTION_CONNECTION_INVALID'
  | 'PRODUCTION_CONNECTION_NOT_FOUND'
  | 'PRODUCTION_CONNECTION_UNSUPPORTED'
  | 'PRODUCTION_FIXTURE_FORBIDDEN'

export class ProductionCompositionError extends Error {
  readonly code: ProductionCompositionErrorCode

  constructor(code: ProductionCompositionErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'ProductionCompositionError'
    this.code = code
  }
}

export interface ProductionCompositionConfig {
  readonly profileTrust?: import('./profile-executable-trust.js').ExecutableProfileTrust
  /** The complete canonical profile selected for this process. */
  readonly profile: Readonly<AgentProfile>
  /** Candidate connections loaded from the selected configuration source. */
  readonly connections: readonly ConnectionRecord[]
  /** Exact connection identity; names and provider kinds are never guessed. */
  readonly connectionId: string
  /** Canonical workspace root used by provider environment creation. */
  readonly workspaceRoot?: string
  /** Directory where retained runs append agent-runtime observer journals for agent-runtime-top. */
  readonly runtimeJournalRoot?: string
  /** Provider-neutral remote workspace request. Separate from workspaceRoot. */
  readonly workspaceRequest?: Readonly<WorkspaceRequest>
  /** Protected headless SQLite key-file path, absolute or relative to the config directory. */
  readonly databaseKeyFile?: string
  /** Published provider construction options, including credential resolution. */
  readonly connectionOptions?: ProductionConnectionOptions
}

export interface ProductionComposition {
  readonly profile: Readonly<AgentProfile>
  readonly connections: ConnectionRegistry
  readonly connection: ConnectionRecord
  readonly execution: ExecutionPort
  readonly nativeInteractive?: NativeInteractiveExecutionControl
  readonly supervisorController?: RuntimeSupervisorController
  readonly backendResolver: AgentTurnBackendResolver
}

const SUPPORTED_CONNECTION_KINDS = new Set<ConnectionRecord['kind']>([
  'cli-bridge',
  'tangle-inference',
  'tangle-sandbox',
  'agent-provider',
])

/**
 * A CLI Bridge connection's execution: structured runs, the list of sessions the runner already
 * holds, and the runner's own terminal where the Bridge reports one for it. A Bridge that reports
 * none refuses a terminal run with the reason; structured runs never ask.
 */
function cliBridgeExecution(input: {
  readonly scopedOptions: ProductionBackendResolverOptions
  readonly connection: ConnectionRecord
  readonly context: ReturnType<typeof createProviderContextTransferPort>
  readonly recoveryInput: (
    runId: string,
    providerSessionId: string | undefined,
    recovery: RetainedExecutionRecoveryContext,
    signal?: AbortSignal,
  ) => ExecuteTurnInput
  readonly broker: NativeInteractiveRunBroker
  readonly journalRoot: string | undefined
}): ExecutionPort {
  const { scopedOptions, connection, context, recoveryInput, broker, journalRoot } = input
  const headless = new CliBridgeRetainedExecutionPort({
    context,
    resolve: (turn) => resolveProductionCliBridgeConnection(scopedOptions, turn),
    recover: ({ runId, providerSessionId, signal, ...recovery }) =>
      resolveProductionCliBridgeConnection(
        scopedOptions,
        recoveryInput(runId, providerSessionId, recovery, signal),
      ),
    nativeSessions: (request) => listCliBridgeNativeSessions(scopedOptions, connection, request),
  })
  const terminal = async (turn: ExecuteTurnInput) =>
    bridgeTerminalConnection(
      await resolveProductionCliBridgeConnection(scopedOptions, { ...turn, mode: 'interactive' }),
    )
  const interactive = new TangleRetainedInteractiveExecutionPort({
    resolve: terminal,
    recover: terminal,
    broker,
    ...(journalRoot === undefined ? {} : { journalRoot }),
  })
  return new ModeRoutingExecutionPort({ headless, interactive })
}

/**
 * `nativeInteractive` is the terminal rendezvous the interface already holds. Startup hands one
 * over when it builds this composition later than the interface, as it does for a CLI Bridge
 * connection.
 */
export function createProductionComposition(
  config: ProductionCompositionConfig,
  liveConnections?: ConnectionRegistry,
  nativeInteractive?: NativeInteractiveRunBroker,
): ProductionComposition {
  if (!config || config.profile === undefined) {
    throw new ProductionCompositionError(
      'PRODUCTION_CONFIGURATION_REQUIRED',
      'Production startup requires a canonical profile and one connection',
    )
  }

  let profile: Readonly<AgentProfile>
  try {
    const selected = config.connections?.find?.((record) => record?.id === config.connectionId)
    const securityPolicy =
      selected && config.profileTrust?.policy(config.profile, connectionExecutionDigest(selected))
    profile = assertValidProfile(config.profile, securityPolicy ? { securityPolicy } : {})
  } catch (error) {
    if (error instanceof AppError && error.code === 'PROFILE_TRUST_REQUIRED') throw error
    throw new ProductionCompositionError(
      'PRODUCTION_PROFILE_INVALID',
      'The selected profile is not a valid canonical AgentProfile',
      error,
    )
  }

  if (!Array.isArray(config.connections) || config.connections.length === 0) {
    throw new ProductionCompositionError(
      'PRODUCTION_CONNECTION_REQUIRED',
      'Production startup requires at least one configured connection',
    )
  }
  for (const record of config.connections) {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      throw new ProductionCompositionError(
        'PRODUCTION_CONNECTION_INVALID',
        'Every production connection must be an object without secret material',
      )
    }
    const candidate = record as unknown as {
      readonly id?: unknown
      readonly kind?: unknown
    }
    if (typeof candidate.kind !== 'string') {
      throw new ProductionCompositionError(
        'PRODUCTION_CONNECTION_INVALID',
        'Every production connection must declare a provider kind',
      )
    }
    if (!SUPPORTED_CONNECTION_KINDS.has(candidate.kind as ConnectionRecord['kind'])) {
      throw new ProductionCompositionError(
        'PRODUCTION_CONNECTION_UNSUPPORTED',
        `Connection ${String(candidate.id)} uses an unsupported provider kind`,
      )
    }
  }

  let validatedConnections: ConnectionRegistry
  try {
    validatedConnections = new ConnectionRegistry(config.connections)
    for (const record of validatedConnections.list()) {
      connectionEndpoint(record, config.connectionOptions)
    }
  } catch (error) {
    throw new ProductionCompositionError(
      'PRODUCTION_CONNECTION_INVALID',
      'The production connection configuration is invalid or contains secret material',
      error,
    )
  }
  const connections = liveConnections ?? validatedConnections
  if (liveConnections !== undefined) {
    const configured = validatedConnections.list()
    const live = liveConnections.list()
    if (
      configured.length !== live.length ||
      configured.some((record) => liveConnections.get(record.id)?.updatedAt !== record.updatedAt)
    ) {
      throw new ProductionCompositionError(
        'PRODUCTION_CONNECTION_INVALID',
        'The live connection catalog does not match the production configuration',
      )
    }
  }

  let connection: ConnectionRecord
  try {
    connection = connections.select({ connectionId: config.connectionId }).record
  } catch (error) {
    if (error instanceof ConnectionError && error.code === 'CONNECTION_NOT_FOUND') {
      throw new ProductionCompositionError(
        'PRODUCTION_CONNECTION_NOT_FOUND',
        'The configured production connection does not exist',
        error,
      )
    }
    throw new ProductionCompositionError(
      'PRODUCTION_CONNECTION_REQUIRED',
      'Production startup requires an exact connection id',
      error,
    )
  }

  if (
    config.workspaceRequest !== undefined &&
    connection.kind !== 'tangle-sandbox' &&
    connection.kind !== 'agent-provider'
  ) {
    throw new ProductionCompositionError(
      'PRODUCTION_CONNECTION_UNSUPPORTED',
      'A remote workspace request requires an environment provider connection',
    )
  }

  const resolveConnectionProvider = createConnectionProviderResolver(config.connectionOptions ?? {})
  const resolverOptionsBase: ProductionBackendResolverOptions = {
    ...(config.profileTrust ? { profileTrust: config.profileTrust } : {}),
    ...(config.connectionOptions ?? {}),
    connections,
    resolveConnectionProvider,
    ...(config.workspaceRoot === undefined ? {} : { workspaceCwd: config.workspaceRoot }),
    select: () => ({
      connection: {
        connectionId: connection.id,
        expectedKind: connection.kind,
        expectedUpdatedAt: connection.updatedAt,
      },
    }),
  }
  snapshotWorkspaceRequest(config.workspaceRequest)
  const resolverOptions = resolverOptionsBase
  const withConfidentialVerifiers = (
    record: ConnectionRecord,
    options: ProductionBackendResolverOptions,
  ): ProductionBackendResolverOptions => {
    const confidential = nitroVerifiersForConnection(record, options)
    return {
      ...options,
      ...(confidential?.tangle === undefined
        ? {}
        : { tangleConfidentialAttestationVerifier: confidential.tangle }),
      ...(confidential?.canonical === undefined
        ? {}
        : { confidentialAttestationVerifier: confidential.canonical }),
    }
  }
  const backendResolver = createProductionBackendResolver(resolverOptions)
  // Published Runtime binds a worker to its provider name, not to the saved
  // connection that admitted it. Attach only workers of the active Tangle
  // connection until Runtime records that connection in the worker binding.
  const supervisorController =
    connection.kind === 'tangle-sandbox'
      ? new RuntimeSupervisorController({
          providers: (signal) =>
            createTangleEnvironmentProvider(
              connection,
              withConfidentialVerifiers(connection, resolverOptions),
              signal,
            ),
        })
      : undefined
  const recoveryInput = (
    runId: string,
    providerSessionId: string | undefined,
    recovery: RetainedExecutionRecoveryContext,
    signal?: AbortSignal,
  ): ExecuteTurnInput =>
    retainedRecoveryInput(
      { profile, connectionId: connection.id, workspaceRoot: config.workspaceRoot },
      runId,
      providerSessionId,
      recovery,
      signal,
    )
  const checkProfile = (candidate: Readonly<AgentProfile>, connectionDigest: string) => {
    const policy = config.profileTrust?.policy(candidate, connectionDigest)
    assertValidProfile(candidate, policy ? { securityPolicy: policy } : {})
  }
  const context = createProviderContextTransferPort({
    checkProfile: (candidate, id) =>
      checkProfile(
        snapshotAgentProfile(candidate),
        connectionExecutionDigest(connections.select({ connectionId: id ?? connection.id }).record),
      ),
    resolve: async (destination, target) => {
      const destinationConnection = connections.select({
        connectionId: target?.connectionId ?? connection.id,
      }).record
      if (
        target?.connectionDigest !== undefined &&
        connectionExecutionDigest(destinationConnection) !== target.connectionDigest
      ) {
        throw new ConnectionError(
          'CONNECTION_REVISION_MISMATCH',
          'The destination connection changed after the accepted context plan',
          { connectionId: destinationConnection.id },
        )
      }
      if (destinationConnection.kind === 'tangle-sandbox') {
        const provider = await createTangleEnvironmentProvider(
          destinationConnection,
          resolverOptions,
        )
        return { provider, capabilities: await provider.capabilities() }
      }
      if (destinationConnection.kind === 'agent-provider') {
        if (destinationConnection.providerOptions.lifecycle !== 'retained') return undefined
        const provider = await resolveConnectionProvider(destinationConnection)
        return { provider, capabilities: await provider.capabilities() }
      }
      if (destinationConnection.kind !== 'cli-bridge') return undefined
      const runner = harnessTypeSchema.safeParse(destination.runner)
      if (!runner.success || destination.model === undefined) {
        throw new Error(
          'The portable context destination requires a supported runner and exact model',
        )
      }
      return prepareCliBridgeProviderRoute(
        resolverOptions,
        destinationConnection.id,
        connectionEndpoint(destinationConnection, resolverOptions),
        runner.data,
        materializeBridgeModelRoute(runner.data, destination.model),
      )
    },
  })
  const broker =
    nativeInteractive ??
    new NativeInteractiveRunBroker(config.runtimeJournalRoot ? 'offer' : undefined)
  const createExecution = (connection: ConnectionRecord): ExecutionPort => {
    const scopedOptions: ProductionBackendResolverOptions = {
      ...withConfidentialVerifiers(connection, resolverOptions),
      connections: new ConnectionRegistry([connection]),
      select: () => ({
        connection: {
          connectionId: connection.id,
          expectedKind: connection.kind,
          expectedUpdatedAt: connection.updatedAt,
        },
      }),
    }
    const workspaceBranchingProvider =
      connection.kind === 'tangle-sandbox'
        ? createTangleWorkspaceBranchingProvider(connection, scopedOptions)
        : connection.kind === 'agent-provider'
          ? {
              forEnvironment: async (
                environmentId: string,
                operation?: { readonly signal?: AbortSignal },
              ) => {
                const provider = await resolveConnectionProvider(connection, operation?.signal)
                return (
                  (await provider.workspaceBranching?.forEnvironment(environmentId, operation)) ??
                  null
                )
              },
            }
          : undefined
    if (
      connection.kind === 'agent-provider' &&
      connection.providerOptions.lifecycle === 'retained'
    ) {
      return new ProviderRetainedExecutionPort({
        ...(workspaceBranchingProvider === undefined ? {} : { workspaceBranchingProvider }),
        ...verifierOption(scopedOptions),
        resolve: (input) => resolveProductionRegisteredRetainedConnection(scopedOptions, input),
        recover: ({ runId, providerSessionId, signal, ...recovery }) =>
          resolveProductionRegisteredRetainedConnection(
            scopedOptions,
            recoveryInput(runId, providerSessionId, recovery, signal),
          ),
      })
    }
    if (connection.kind === 'cli-bridge') {
      const shared = { context, recoveryInput, broker, journalRoot: config.runtimeJournalRoot }
      return cliBridgeExecution({ ...shared, scopedOptions, connection })
    }
    if (
      connection.kind === 'tangle-sandbox' &&
      connection.providerOptions.lifecycle === 'retained'
    ) {
      const headless = new TangleRetainedExecutionPort({
        context,
        resolve: (input) => resolveProductionTangleRetainedConnection(scopedOptions, input),
        recover: ({ runId, providerSessionId, signal, ...recovery }) =>
          resolveProductionTangleRetainedConnection(
            scopedOptions,
            recoveryInput(runId, providerSessionId, recovery, signal),
            recovery,
          ),
        ...(workspaceBranchingProvider === undefined ? {} : { workspaceBranchingProvider }),
        ...verifierOption(scopedOptions),
      })
      const interactive = new TangleRetainedInteractiveExecutionPort({
        resolve: (input) => resolveProductionTangleRetainedConnection(scopedOptions, input),
        recover: (input) => resolveProductionTangleRetainedConnection(scopedOptions, input),
        broker,
        ...(config.runtimeJournalRoot && { journalRoot: config.runtimeJournalRoot }),
        ...(workspaceBranchingProvider === undefined ? {} : { workspaceBranchingProvider }),
        ...verifierOption(scopedOptions),
      })
      return new ModeRoutingExecutionPort({ headless, interactive })
    }
    return new AgentRuntimeExecutionPort(
      createProductionBackendResolver(scopedOptions),
      undefined,
      {
        context,
        ...(workspaceBranchingProvider === undefined ? {} : { workspaceBranchingProvider }),
        ...verifierOption(scopedOptions),
      },
    )
  }
  const execution = new ConnectionRoutingExecutionPort({
    connections,
    defaultConnectionId: connection.id,
    create: createExecution,
    checkProfile: (input, connectionDigest) => checkProfile(input.profile, connectionDigest),
    context,
  })

  return Object.freeze({
    profile,
    connections,
    connection,
    execution,
    nativeInteractive: broker,
    ...(supervisorController === undefined ? {} : { supervisorController }),
    backendResolver,
  })
}

/** Rebuild the turn a retained run was admitted with, from what its admission recorded. */
function retainedRecoveryInput(
  defaults: {
    readonly profile: Readonly<AgentProfile>
    readonly connectionId: string
    readonly workspaceRoot: string | undefined
  },
  runId: string,
  providerSessionId: string | undefined,
  recovery: RetainedExecutionRecoveryContext,
  signal?: AbortSignal,
): ExecuteTurnInput {
  const requested = recovery.receipt?.requested
  const admissionSessionId = retainedAdmissionSessionId(recovery.retainedAdmission)
  const sessionId = providerSessionId ?? admissionSessionId
  const workspaceRoot =
    recovery.receipt?.requested.workspaceRoot ?? recovery.workspaceRoot ?? defaults.workspaceRoot
  const workspaceRequest =
    recovery.receipt === undefined
      ? recovery.workspaceRequest
      : recovery.receipt.requested.workspaceRequest
  const turnId = recovery.receipt?.turnId ?? retainedAdmissionTurnId(recovery.retainedAdmission)
  if (turnId === undefined) {
    throw new Error('Retained recovery requires the persisted turn identity')
  }
  return {
    operationId: recovery.receipt?.operationId ?? `recover-${runId}`,
    runId,
    turnId,
    text: requested?.text ?? '',
    profile: requested?.profile ?? defaults.profile,
    ...(requested?.portableContextTransferRequest === undefined
      ? {}
      : { contextTransfer: requested.portableContextTransferRequest }),
    ...(requested?.portableContextTransferReceipt === undefined
      ? {}
      : { contextTransferReceipt: requested.portableContextTransferReceipt }),
    ...(requested?.mode === undefined ? {} : { mode: requested.mode }),
    ...(requested?.interactions === undefined ? {} : { interactions: requested.interactions }),
    connectionId: requested?.connectionId ?? defaults.connectionId,
    ...(requested?.expectedConnectionDigest === undefined
      ? {}
      : { expectedConnectionDigest: requested.expectedConnectionDigest }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(requested?.nativeSessionId === undefined
      ? {}
      : { nativeSessionId: requested.nativeSessionId }),
    // The run's own recorded document: recovery rebuilds the route the run was admitted on.
    ...(recovery.receipt?.capabilities.environment === undefined
      ? {}
      : { sessionEnvironment: recovery.receipt.capabilities.environment }),
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    ...(workspaceRequest === undefined ? {} : { workspaceRequest }),
    signal: signal ?? new AbortController().signal,
  }
}

function retainedAdmissionSessionId(
  admission: RetainedRunAdmissionRecord | undefined,
): string | undefined {
  switch (admission?.phase) {
    case 'intent':
    case 'environment':
    case 'interactive_intent':
      return admission.sessionId
    case 'dispatched':
      return admission.controlRef.sessionId
    case 'interactive_environment':
      return admission.request.run.sessionId
    case 'interactive_started':
      return admission.ref.run.sessionId
    default:
      return undefined
  }
}

function retainedAdmissionTurnId(
  admission: RetainedRunAdmissionRecord | undefined,
): string | undefined {
  switch (admission?.phase) {
    case 'intent':
    case 'environment':
    case 'dispatched':
      return admission.turnId
    default:
      return undefined
  }
}

/** The attestation verifier option each retained port receives, when one is configured. */
function verifierOption(
  options: ProductionBackendResolverOptions,
): Pick<ProductionBackendResolverOptions, 'confidentialAttestationVerifier'> {
  return options.confidentialAttestationVerifier === undefined
    ? {}
    : { confidentialAttestationVerifier: options.confidentialAttestationVerifier }
}
