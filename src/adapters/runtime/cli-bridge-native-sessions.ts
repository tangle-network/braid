import { ConnectionError } from '../../app/connection-errors.js'
import type { ConnectionRecord } from '../../domain/entities.js'
import { type NativeSessionSummary, parseNativeSessions } from '../../domain/native-sessions.js'
import type { NativeSessionsInput } from '../../ports/execution.js'
import { materializeBridgeModelRoute } from '../connections/cli-bridge-model-route.js'
import { connectionEndpoint } from '../connections/production-connection-endpoints.js'
import {
  exactExecutionProfile,
  type ProductionBackendResolverOptions,
  requiredProfileModel,
  requiredProfileRunner,
  requiredWorkspaceCwd,
} from './production-backend-common.js'
import { prepareCliBridgeProviderRoute } from './production-cli-bridge-backend.js'

/**
 * The sessions the profile's runner started itself in the workspace, newest first, as the
 * Bridge lists them. Only a Bridge that runs with its user's own configuration answers; any
 * other refuses, and its refusal is the reason a person reads.
 */
export async function listCliBridgeNativeSessions(
  options: ProductionBackendResolverOptions,
  record: ConnectionRecord,
  input: NativeSessionsInput,
): Promise<readonly NativeSessionSummary[]> {
  const profile = await exactExecutionProfile(
    input.profile,
    { connection: { connectionId: record.id } },
    record.id,
    { requireProvider: false },
  )
  const runner = requiredProfileRunner(profile, record.id)
  const route = materializeBridgeModelRoute(
    runner,
    requiredProfileModel(profile, record.id),
    profile.model?.provider,
  )
  const cwd = requiredWorkspaceCwd(input.workspaceRoot, options.workspaceCwd)
  const { provider } = await prepareCliBridgeProviderRoute(
    options,
    record.id,
    connectionEndpoint(record, options),
    runner,
    route,
  )
  try {
    return parseNativeSessions(
      await provider.nativeSessions({
        cwd,
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      }),
    )
  } catch (error) {
    throw listingRefusal(error, record)
  }
}

/**
 * A Bridge that keeps sessions apart from its user's own setup refuses the list. That is a
 * fact about the connection, so it reads as one, with the Bridge's reason kept.
 */
function listingRefusal(error: unknown, record: Pick<ConnectionRecord, 'id' | 'name'>): unknown {
  const refusal = error as { readonly code?: unknown; readonly message?: unknown } | null
  if (refusal?.code !== 'capability_denied' || typeof refusal.message !== 'string') return error
  return new ConnectionError(
    'CONNECTION_UNSUPPORTED',
    `${record.name} does not list the runner's sessions: ${refusal.message}`,
    { connectionId: record.id },
  )
}
