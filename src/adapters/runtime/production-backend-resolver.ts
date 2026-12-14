import { ConnectionError } from '../../app/connection-errors.js'
import type { ConnectionRecord } from '../../domain/entities.js'
import type { ExecuteTurnInput } from '../../ports/execution.js'
import { connectionEndpoint } from '../connections/production-connection-endpoints.js'
import type { PreparedExecution } from './prepared-execution.js'
import type {
  ProductionBackendResolverOptions,
  ProductionExecutionSelection,
} from './production-backend-common.js'
import {
  type PreparedCliBridgeConnection,
  prepareCliBridgeConnection,
} from './production-cli-bridge-backend.js'
import {
  resolveRegisteredProviderBackend,
  resolveRegisteredProviderRetainedConnection,
} from './production-registered-provider-backend.js'
import { resolveTangleInferenceBackend } from './production-tangle-inference-backend.js'
import {
  type PreparedTangleRetainedConnection,
  resolveTangleSandboxBackend,
  resolveTangleSandboxRetainedConnection,
} from './production-tangle-sandbox-backend.js'

export type {
  ProductionBackendResolverOptions,
  ProductionExecutionSelection,
  ProductionExecutionSelector,
} from './production-backend-common.js'

/** Resolve one exact connection without starting a remote environment or paid model call. */
export function createProductionBackendResolver(
  options: ProductionBackendResolverOptions,
): (input: ExecuteTurnInput) => Promise<PreparedExecution> {
  return async (input) => {
    const selected = await options.select(input)
    const selection =
      input.connectionId === undefined
        ? selected
        : { ...selected, connection: { connectionId: input.connectionId } }
    return resolveProductionBackend(options, input, selection)
  }
}

export async function resolveProductionBackend(
  options: ProductionBackendResolverOptions,
  input: ExecuteTurnInput,
  selection: ProductionExecutionSelection,
): Promise<PreparedExecution> {
  const record = options.connections.select(selection.connection).record
  if (record.kind === 'cli-bridge') {
    throw new Error('CLI Bridge execution is owned by CliBridgeRetainedExecutionPort')
  }
  refuseRunnerSessionResume(input, record)

  switch (record.kind) {
    case 'agent-provider':
      return resolveRegisteredProviderBackend(options, input, selection, record.id)
    case 'tangle-inference':
      return resolveTangleInferenceBackend(
        options,
        input,
        selection,
        record.id,
        connectionEndpoint(record, options),
      )
    case 'tangle-sandbox':
      return resolveTangleSandboxBackend(options, input, selection, record.id)
  }
}

/** Resolve the secret-bearing CLI-Bridge plan without dispatching a run. */
export async function resolveProductionCliBridgeConnection(
  options: ProductionBackendResolverOptions,
  input: ExecuteTurnInput,
): Promise<PreparedCliBridgeConnection> {
  const selected = await options.select(input)
  const selection =
    input.connectionId === undefined
      ? selected
      : { ...selected, connection: { connectionId: input.connectionId } }
  const record = options.connections.select(selection.connection).record
  if (record.kind !== 'cli-bridge') {
    throw new Error('The retained CLI Bridge port received another connection kind')
  }
  return prepareCliBridgeConnection(
    options,
    input,
    selection,
    record.id,
    connectionEndpoint(record, options),
  )
}

/** Resolve one retained Tangle plan without creating a billable environment. */
export async function resolveProductionTangleRetainedConnection(
  options: ProductionBackendResolverOptions,
  input: ExecuteTurnInput,
): Promise<PreparedTangleRetainedConnection> {
  const selected = await options.select(input)
  const selection =
    input.connectionId === undefined
      ? selected
      : { ...selected, connection: { connectionId: input.connectionId } }
  const record = options.connections.select(selection.connection).record
  if (record.kind !== 'tangle-sandbox') {
    throw new Error('The retained Tangle port received another connection kind')
  }
  refuseRunnerSessionResume(input, record)
  return resolveTangleSandboxRetainedConnection(options, input, selection, record.id)
}

export async function resolveProductionRegisteredRetainedConnection(
  options: ProductionBackendResolverOptions,
  input: ExecuteTurnInput,
) {
  const selected = await options.select(input)
  const selection =
    input.connectionId === undefined
      ? selected
      : { ...selected, connection: { connectionId: input.connectionId } }
  const record = options.connections.select(selection.connection).record
  if (record.kind !== 'agent-provider')
    throw new Error('The registered provider port received another connection kind')
  refuseRunnerSessionResume(input, record)
  return resolveRegisteredProviderRetainedConnection(options, input, selection, record.id)
}

/**
 * Only a CLI Bridge route continues a session the runner started outside Braid. Every other
 * connection refuses the turn: running it would start a new session where the user asked for
 * an existing one.
 */
function refuseRunnerSessionResume(
  input: Pick<ExecuteTurnInput, 'nativeSessionId'>,
  record: Pick<ConnectionRecord, 'id' | 'name'>,
): void {
  if (input.nativeSessionId === undefined) return
  throw new ConnectionError(
    'CONNECTION_UNSUPPORTED',
    `${record.name} cannot resume a runner session; open it on a CLI Bridge connection`,
    { connectionId: record.id },
  )
}
