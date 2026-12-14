import {
  agentWorkspaceSnapshotRefDigest,
  type ContextTransferReceipt,
  type ContextTransferRequest,
  ContextTransferReceiptSchema,
  ContextTransferRequestSchema,
  contextTransferResultMatchesRequest,
  createContextTransferRequest,
  type PortableContextPlan,
} from '@tangle-network/agent-interface'
import { harnessDisplayName } from '@tangle-network/agent-interface/harness'
import { canonicalAgentProfileDigestHex } from '../adapters/agent-interface/profile-runtime.js'
import { canonicalDigest } from '../domain/canonical.js'
import type { ConnectionRecord, EnvironmentRecord, OperationRecord } from '../domain/entities.js'
import { graphEdge, graphNode } from '../domain/graph-records.js'
import {
  type Digest,
  parseBranchId,
  parseEnvironmentId,
  parseOperationId,
  parseRunId,
} from '../domain/ids.js'
import { persistedContextTransferRequest } from '../domain/portable-context-persistence.js'
import type { BraidState } from '../domain/state.js'
import {
  type ContextTransferExecutionPort,
  type ExecutionPort,
  runSupportsNativeContinuation,
} from '../ports/execution.js'
import type { RunExecutionSnapshot } from './application-types.js'
import { connectionExecutionDigest } from './connections.js'
import {
  assertAcceptedTransfer,
  lookupOrTransfer,
  recordDestinationEnvironment,
} from './conversation-branch-effects.js'
import { canonicalPortableContextPlanForState } from './conversation-context.js'
import type { ConversationHost } from './conversation-types.js'
import { messagesVisibleOnBranch } from './conversation-visibility.js'
import { AppError } from './errors.js'
import { branchHistoryRefusal } from './run-continuation.js'
import { snapshotWorkspaceRequest, type WorkspaceRequest } from './workspace-request.js'

/**
 * A send whose runner or model differs from the route that owns the branch's current session.
 * Braid carries the conversation into the new agent's fresh session before the turn, the same
 * provider-owned transfer `/fork --runner` uses, or refuses the turn with a plain reason.
 */
export type RouteSwitch =
  | {
      readonly kind: 'transfer'
      readonly operationId: string
      readonly sourceRunId: string
      readonly sourceEnvironmentId: string
      readonly plan: PortableContextPlan
      readonly connection?: ConnectionRecord
      readonly workspaceRequest?: Readonly<WorkspaceRequest>
    }
  | { readonly kind: 'refused'; readonly reason: string }

/** Source parts whose standard conversion the user's runner switch accepts. */
const POLICY_OMITTED = new Set(['reasoning'])
const POLICY_TRANSFORMED = new Set(['tool-call', 'tool-result'])

export function routeSwitchFor(
  state: BraidState,
  snapshot: RunExecutionSnapshot,
  execution: ExecutionPort | undefined,
  hostWorkspaceRequest: Readonly<WorkspaceRequest> | undefined,
): RouteSwitch | undefined {
  if (
    snapshot.sessionId !== undefined ||
    snapshot.contextPlan !== undefined ||
    snapshot.contextTransfer !== undefined ||
    snapshot.portableContextPlan !== undefined ||
    snapshot.portableContextTransferRequest !== undefined ||
    snapshot.nativeContextBoundaryProof !== undefined ||
    state.runs.some((run) => run.operationId === snapshot.operationId)
  )
    return undefined
  if (!state.branches.some((branch) => branch.id === snapshot.branchId)) return undefined
  const tip = messagesVisibleOnBranch(state, snapshot.branchId)
    .filter((message) => message.runId !== undefined)
    .at(-1)
  const sourceRun = tip === undefined ? undefined : state.runs.find((run) => run.id === tip.runId)
  if (sourceRun === undefined) return undefined
  const runner = snapshot.profile.harness
  const model = snapshot.profile.model?.default
  if (sourceRun.receipt.requested.runner === runner && sourceRun.receipt.requested.model === model)
    return undefined

  const liveSession = liveSessionRefusal(state, snapshot, sourceRun)
  if (liveSession !== undefined) return { kind: 'refused', reason: liveSession }
  const generic = {
    kind: 'refused' as const,
    reason: branchHistoryRefusal(state, snapshot.conversationId, snapshot.branchId),
  }
  const port = contextTransferPort(execution)
  if (port?.transfer === undefined) return generic
  const connection =
    snapshot.connectionId === undefined
      ? undefined
      : state.connections.find((record) => record.id === snapshot.connectionId)
  const destinationProvider =
    connection?.kind === 'agent-provider' ? connection.providerOptions.provider : connection?.kind
  const workspaceRequest = snapshotWorkspaceRequest(
    connection?.kind === 'cli-bridge'
      ? state.workspace === null
        ? undefined
        : { cwd: { base: 'host', path: state.workspace } }
      : hostWorkspaceRequest,
  )
  const operationId = routeSwitchOperationId(snapshot.operationId)
  const plan = canonicalPortableContextPlanForState(state, {
    operationId,
    branchId: snapshot.branchId,
    destinationRunner: runner ?? 'unknown-runner',
    ...(destinationProvider === undefined ? {} : { destinationProvider }),
    ...(model === undefined ? {} : { destinationModel: model }),
    profileDigest: canonicalAgentProfileDigestHex(snapshot.profile),
    ...(workspaceRequest?.snapshot === undefined
      ? {}
      : { workspaceSnapshotDigest: agentWorkspaceSnapshotRefDigest(workspaceRequest.snapshot) }),
  })
  const sourceEnvironmentId = sourceRun.environmentId
  if (
    plan === undefined ||
    sourceEnvironmentId === undefined ||
    plan.source.source.runId !== sourceRun.id ||
    !state.environments.some(
      (environment) =>
        environment.id === sourceEnvironmentId &&
        environment.providerEnvironmentId === plan.source.source.environmentId &&
        environment.placement.provider === plan.source.source.provider,
    )
  )
    return generic
  const refused = refusedParts(plan)
  if (refused !== undefined) {
    const agent = harnessDisplayName(runner ?? 'unknown-runner')
    const preview = `use /fork --runner ${runner ?? '<runner>'} to preview what carries over`
    return {
      kind: 'refused',
      reason:
        refused === 0
          ? `An unfinished turn in this conversation can't be carried to ${agent}; ${preview}`
          : `${refused} ${refused === 1 ? 'part' : 'parts'} of this conversation can't be carried to ${agent}; ${preview}`,
    }
  }
  return {
    kind: 'transfer',
    operationId,
    sourceRunId: String(sourceRun.id),
    sourceEnvironmentId: String(sourceEnvironmentId),
    plan,
    ...(connection === undefined ? {} : { connection }),
    ...(workspaceRequest === undefined ? {} : { workspaceRequest }),
  }
}

/**
 * Why this send cannot change the model of a conversation that a CLI Bridge runs as one live
 * runner session; undefined when it can.
 *
 * The Bridge imports a carried conversation as a session of one process per turn, and its live
 * session route then refuses that session's turns (409: the id is already owned by the other
 * session API). The source run's own capability document says which way its route runs, and the
 * same runner on the same connection runs the same way, so Braid refuses before it transfers
 * anything. A route of one process per turn, another runner and another connection keep the
 * transfer.
 */
function liveSessionRefusal(
  state: BraidState,
  snapshot: RunExecutionSnapshot,
  sourceRun: BraidState['runs'][number],
): string | undefined {
  const sourceConnectionId =
    sourceRun.connectionId ?? sourceRun.receipt.requested.connectionId ?? undefined
  if (sourceConnectionId === undefined || sourceConnectionId !== snapshot.connectionId)
    return undefined
  const connection = state.connections.find((record) => record.id === sourceConnectionId)
  if (connection?.kind !== 'cli-bridge') return undefined
  const runner = snapshot.profile.harness
  if (runner === undefined || sourceRun.receipt.requested.runner !== runner) return undefined
  if (!runSupportsNativeContinuation(sourceRun.capabilities)) return undefined
  const current = sourceRun.receipt.requested.model
  const wanted = snapshot.profile.model?.default
  return (
    `${harnessDisplayName(runner)} on ${connection.name} runs this conversation as one live session, ` +
    `and a live session can't change its model yet. Start a new conversation to use ` +
    `${wanted ?? 'the other model'} (/new)` +
    (current === undefined || current === null
      ? ''
      : `, or set the model back to ${current} (/model ${current}) to continue this one`)
  )
}

/**
 * Undefined when the plan carries everything except reasoning and tool parts converted to text;
 * otherwise the number of other parts it omits or changes (0 for an unfinished source turn).
 */
function refusedParts(plan: PortableContextPlan): number | undefined {
  if (!plan.requiresAcceptance) return undefined
  const sources = new Map(plan.source.messages.map((message) => [message.id, message]))
  let refused = 0
  for (const message of plan.messages) {
    const parts = sources.get(message.messageId)?.parts ?? []
    for (const part of message.parts) {
      if (part.action === 'include') continue
      const type = partType(parts[part.partIndex])
      const accepted =
        (part.action === 'omit' && POLICY_OMITTED.has(type)) ||
        (part.action === 'transform' && POLICY_TRANSFORMED.has(type)) ||
        (part.action === 'omit' &&
          message.action === 'omit' &&
          (POLICY_OMITTED.has(type) || POLICY_TRANSFORMED.has(type)))
      if (!accepted) refused += 1
    }
  }
  if (refused > 0) return refused
  return plan.source.completeness === 'complete' ? undefined : 0
}

function partType(part: unknown): string {
  return typeof part === 'object' && part !== null && 'type' in part
    ? String((part as { readonly type?: unknown }).type)
    : 'unknown'
}

/**
 * Transfer the conversation into the destination's fresh session and return the snapshot the
 * turn runs with. A retried send finds its recorded transfer instead of transferring again.
 */
export async function transferForRouteSwitch(
  host: ConversationHost,
  snapshot: RunExecutionSnapshot,
  routeSwitch: Extract<RouteSwitch, { kind: 'transfer' }>,
): Promise<RunExecutionSnapshot> {
  const port = contextTransferPort(host.execution)
  if (port?.transfer === undefined)
    throw new AppError(
      'CONTEXT_TRANSFER_UNAVAILABLE',
      branchHistoryRefusal(host.state(), snapshot.conversationId, snapshot.branchId),
    )
  const operationId = parseOperationId(routeSwitch.operationId)
  const plan = routeSwitch.plan
  const digest = canonicalDigest({
    command: 'route_switch_context',
    operationId,
    sendOperationId: snapshot.operationId,
    planDigest: plan.digest,
  }) as Digest
  const connectionDigest =
    routeSwitch.connection === undefined
      ? undefined
      : connectionExecutionDigest(routeSwitch.connection)
  const recorded = recordedTransfer(host.state(), operationId, digest)
  if (recorded !== undefined)
    return switchedSnapshot(snapshot, routeSwitch, recorded, connectionDigest)

  const requestedAt = host.now()
  if (!host.state().operations.some((operation) => operation.id === operationId))
    await host.commit({
      kind: 'operation.requested',
      operation: {
        id: operationId,
        kind: 'conversation-fork',
        requestDigest: digest,
        status: 'pending',
        createdAt: requestedAt,
        updatedAt: requestedAt,
      },
    })
  const acceptedAt =
    host.state().operations.find((operation) => operation.id === operationId)?.createdAt ??
    requestedAt
  const request = persistedContextTransferRequest(
    createContextTransferRequest({
      profile: snapshot.profile,
      ...(routeSwitch.workspaceRequest === undefined
        ? {}
        : { workspace: routeSwitch.workspaceRequest }),
      ...(routeSwitch.connection?.providerOptions.resources === undefined
        ? {}
        : { resources: routeSwitch.connection.providerOptions.resources }),
      operationId: `${operationId}:context`,
      plan,
      // The user chose the new runner; Braid accepts only reasoning and tool-text conversion.
      acceptance: { planDigest: plan.digest, acceptedAt, acceptedBy: 'policy' as const },
    }),
  )
  const result = await lookupOrTransfer(port, request, routeSwitch.connection?.id, connectionDigest)
  if (!contextTransferResultMatchesRequest(request, result))
    throw new AppError(
      'CONTEXT_RECEIPT_CONFLICT',
      'The context transfer result does not match its request',
    )
  const receipt = assertAcceptedTransfer(result)
  const environment = await recordDestinationEnvironment(
    host,
    {
      sourceEnvironmentId: parseEnvironmentId(routeSwitch.sourceEnvironmentId),
      ...(routeSwitch.connection === undefined
        ? {}
        : { destinationConnectionId: routeSwitch.connection.id }),
    },
    receipt,
  )
  await recordHandoffEdge(host, routeSwitch.sourceRunId, environment, receipt, operationId)
  const current = host.state().operations.find((operation) => operation.id === operationId)
  if (current === undefined)
    throw new AppError('OPERATION_INCOMPLETE', `Operation ${operationId} is missing`)
  const at = host.now()
  await host.commit({
    kind: 'operation.updated',
    operation: {
      ...current,
      status: 'acknowledged',
      target: { kind: 'branch', id: parseBranchId(snapshot.branchId) },
      result: {
        kind: 'handoff',
        branchId: snapshot.branchId,
        sourceRunId: routeSwitch.sourceRunId,
        planDigest: plan.digest,
        request,
        receipt,
        ...(routeSwitch.connection === undefined
          ? {}
          : { connectionId: String(routeSwitch.connection.id) }),
        ...(connectionDigest === undefined ? {} : { connectionDigest }),
      } as unknown as NonNullable<OperationRecord['result']>,
      updatedAt: at,
      acknowledgedAt: at,
    },
  })
  return switchedSnapshot(snapshot, routeSwitch, { request, receipt }, connectionDigest)
}

function recordedTransfer(
  state: BraidState,
  operationId: ReturnType<typeof parseOperationId>,
  digest: string,
):
  | { readonly request: ContextTransferRequest; readonly receipt: ContextTransferReceipt }
  | undefined {
  const operation = state.operations.find((candidate) => candidate.id === operationId)
  if (operation === undefined) return undefined
  if (operation.kind !== 'conversation-fork' || operation.requestDigest !== digest)
    throw new AppError(
      'OPERATION_ID_CONFLICT',
      `Operation ${operationId} was already used with different input`,
    )
  if (operation.status !== 'acknowledged') return undefined
  const request = ContextTransferRequestSchema.safeParse(operation.result?.request)
  const receipt = ContextTransferReceiptSchema.safeParse(operation.result?.receipt)
  if (
    !request.success ||
    !receipt.success ||
    !contextTransferResultMatchesRequest(request.data, receipt.data)
  )
    throw new AppError(
      'CONTEXT_HANDOFF_REPLAN_REQUIRED',
      'The recorded runner switch lacks its exact accepted transfer',
    )
  return { request: request.data, receipt: receipt.data }
}

function switchedSnapshot(
  snapshot: RunExecutionSnapshot,
  routeSwitch: Extract<RouteSwitch, { kind: 'transfer' }>,
  transfer: { readonly request: ContextTransferRequest; readonly receipt: ContextTransferReceipt },
  connectionDigest: string | undefined,
): RunExecutionSnapshot {
  const { workspaceRequest: _workspace, ...rest } = snapshot
  return freezeDeep(
    structuredClone({
      ...rest,
      ...(routeSwitch.workspaceRequest === undefined
        ? {}
        : { workspaceRequest: routeSwitch.workspaceRequest }),
      ...(connectionDigest === undefined ? {} : { expectedConnectionDigest: connectionDigest }),
      sessionId: transfer.receipt.sessionId,
      sessionSource: 'caller' as const,
      portableContextPlan: routeSwitch.plan,
      portableContextTransferRequest: transfer.request,
      portableContextTransferReceipt: transfer.receipt,
    }),
  )
}

async function recordHandoffEdge(
  host: ConversationHost,
  sourceRunId: string,
  environment: EnvironmentRecord | undefined,
  receipt: ContextTransferReceipt,
  operationId: ReturnType<typeof parseOperationId>,
): Promise<void> {
  if (environment === undefined) return
  const source = { kind: 'run' as const, id: parseRunId(sourceRunId) }
  const destination = { kind: 'environment' as const, id: environment.id }
  const at = host.now()
  const sourceNode = graphNode(source, at)
  if (!host.state().graphNodes.some((node) => node.id === sourceNode.id))
    await host.commit({ kind: 'graph.node.upserted', node: sourceNode })
  const edge = graphEdge({
    kind: 'handed_off',
    source,
    destination,
    at,
    provenance: {
      operationId,
      sourceDigest: receipt.contextDigest.replace(/^sha256:/u, '') as Digest,
    },
  })
  if (!host.state().graphEdges.some((candidate) => candidate.id === edge.id))
    await host.commit({ kind: 'graph.edge.upserted', edge })
}

export function routeSwitchOperationId(sendOperationId: string): string {
  return `operation-${canonicalDigest({ operationId: sendOperationId, label: 'route-switch' }).slice(0, 48)}`
}

function contextTransferPort(
  execution: ExecutionPort | undefined,
): ContextTransferExecutionPort | undefined {
  return execution?.context ?? execution?.contextTransfer
}

function freezeDeep<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDeep(child)
    Object.freeze(value)
  }
  return value
}
