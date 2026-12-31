import type {
  AgentExactRunControlRef,
  ContextTransferRequest,
  ContextTransferResult,
} from '@tangle-network/agent-interface'
import type { BraidRuntimeEvent } from '../../src/domain/runtime-events.js'
import {
  DEFAULT_RUN_CAPABILITIES,
  type ExecuteTurnInput,
  type ExecutionPort,
  type RunCapabilities,
} from '../../src/ports/execution.js'

const AT = '2026-12-02T00:00:00.000Z'
const PROVIDER = 'cli-bridge'
const SOURCE_ENVIRONMENT = 'bridge-host-environment'

type TurnEvents = ReturnType<NonNullable<ExecutionPort['streamTurn']>>

export interface BridgeTurn {
  readonly runner: string
  readonly text: string
  readonly sessionId?: string
  /** The conversation a context transfer imported into this turn's fresh session. */
  readonly imported?: readonly { readonly role: string; readonly text: string }[]
}

export interface ContextTransferBridge {
  readonly execution: ExecutionPort
  readonly turns: BridgeTurn[]
  readonly transfers: ContextTransferRequest[]
  readonly receipts: ContextTransferResult[]
}

function capabilities(): RunCapabilities {
  return {
    ...DEFAULT_RUN_CAPABILITIES,
    streaming: { ...DEFAULT_RUN_CAPABILITIES.streaming, replay: true },
    sessions: { continue: true, messages: true },
    events: { stableIdentity: true, sequence: true, cursor: true },
  } as unknown as RunCapabilities
}

function control(
  input: ExecuteTurnInput,
  sessionId: string,
  environmentId: string,
): AgentExactRunControlRef {
  return {
    runId: input.runId,
    provider: PROVIDER,
    environmentId,
    sessionId,
    executionId: `execution-${input.runId}`,
    requestDigest: `sha256:${'2'.repeat(64)}`,
  }
}

function acceptedReceipt(request: ContextTransferRequest): ContextTransferResult {
  const plan = request.plan
  return {
    status: 'accepted',
    operationId: request.operationId,
    requestDigest: request.requestDigest,
    planDigest: plan.digest,
    contextDigest: plan.context.digest,
    source: plan.source.source,
    destination: plan.destination,
    provider: plan.destination.provider,
    environmentId: plan.destination.environmentId ?? 'bridge-transfer-environment',
    sessionId: plan.destination.sessionId,
    runId: plan.destination.runId,
    executionId: plan.destination.executionId,
    sessionCreatedForOperationId: request.operationId,
    sessionCreatedAt: AT,
    transferredMessageIds: plan.messages
      .filter((message) => message.action === 'include')
      .map((message) => message.messageId),
    omittedMessageIds: plan.messages
      .filter((message) => message.action === 'omit')
      .map((message) => message.messageId),
    admittedAt: AT,
  }
}

function messageText(parts: readonly unknown[]): string {
  return parts
    .map((part) =>
      typeof part === 'object' && part !== null && 'text' in part
        ? String((part as { readonly text?: unknown }).text ?? '')
        : '',
    )
    .join('')
}

/**
 * One CLI Bridge serving several agents with provider-owned context transfer, as the Bridge's
 * `/v1/context-transfers` does: a transfer opens the destination agent's fresh session with the
 * imported conversation, and each turn records the text and session it ran with. `streamTurn`
 * yields `reply` for the turn, or answers with its text.
 */
export function contextTransferBridge(
  reply: (input: ExecuteTurnInput) => TurnEvents | undefined = () => undefined,
  sourceEnvironment = SOURCE_ENVIRONMENT,
): ContextTransferBridge {
  const turns: BridgeTurn[] = []
  const transfers: ContextTransferRequest[] = []
  const receipts: ContextTransferResult[] = []
  const accepted = new Map<string, ContextTransferResult>()
  const transferredSessions = new Set<string>()
  const sessionFor = (input: ExecuteTurnInput) =>
    input.contextTransfer?.plan.destination.sessionId ??
    input.sessionId ??
    `session-${input.profile.harness ?? 'none'}`
  const execution: ExecutionPort = {
    capabilities: () => capabilities(),
    admit: (input) => {
      const runner = input.profile.harness ?? 'none'
      const transferred = input.contextTransferReceipt
      return {
        capabilities: capabilities(),
        provider: PROVIDER,
        environmentId:
          transferred?.status === 'accepted' ? transferred.environmentId : sourceEnvironment,
        providerSessionId: sessionFor(input),
        materializationReceipt: {
          provider: PROVIDER,
          runner,
          model: input.profile.model?.default ?? 'none',
          // Claude Code and OpenCode import no history into a fresh session by themselves.
          portableContext: 'unavailable',
        },
      }
    },
    async *streamTurn(input) {
      const sessionId = sessionFor(input)
      const imported = input.contextTransfer?.plan.context.messages.map((message) => ({
        role: message.role,
        text: messageText(message.parts),
      }))
      turns.push({
        runner: input.profile.harness ?? 'none',
        text: input.text,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        ...(imported === undefined ? {} : { imported }),
      })
      if (!transferredSessions.has(sessionId)) {
        yield {
          type: 'braid.execution.observed',
          observation: {
            kind: 'sandbox',
            provider: PROVIDER,
            providerEnvironmentId: sourceEnvironment,
            lifecycle: 'ready',
            lifecycleMode: 'retained',
            cleanup: 'explicit',
            continuity: 'session',
            location: 'remote',
            createdAt: AT,
            startedAt: AT,
            lastActivityAt: AT,
            observedAt: AT,
            unavailable: [],
          },
          controlRef: control(input, sessionId, sourceEnvironment),
          timestamp: AT,
        } as BraidRuntimeEvent
      }
      const custom = reply(input)
      if (custom !== undefined) {
        yield* custom
        return
      }
      yield {
        type: 'final',
        task: { id: input.runId, intent: input.text },
        status: 'completed',
        reason: 'completed',
        text: `answered: ${input.text}`,
        timestamp: AT,
      }
    },
    context: {
      async supports() {
        return true
      },
      async lookup(request: ContextTransferRequest) {
        return accepted.get(request.operationId)
      },
      async transfer(request: ContextTransferRequest) {
        transfers.push(request)
        const result = acceptedReceipt(request)
        accepted.set(request.operationId, result)
        receipts.push(result)
        if (result.status === 'accepted') transferredSessions.add(result.sessionId)
        return result
      },
    },
  }
  return { execution, turns, transfers, receipts }
}
