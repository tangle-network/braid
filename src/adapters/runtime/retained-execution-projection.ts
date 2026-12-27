import type { AgentEnvironmentCapabilities } from '@tangle-network/agent-interface/environment-provider'
import type { TurnUsage } from '../../domain/entities.js'
import { redactSensitiveText } from '../../domain/redaction.js'
import type { BraidFinalRuntimeEvent, RuntimeEventEnvelope } from '../../domain/runtime-events.js'
import type { RunStatus } from '../../domain/state.js'
import type { RunCapabilities } from '../../ports/execution.js'
import type { RetainedTurnResult } from './retained-execution-contract.js'

export function retainedCapabilities(
  environment: AgentEnvironmentCapabilities,
  options: {
    readonly sessionContinuation?: boolean
    /**
     * The provider's own statement that the running turn takes added guidance. Absent means
     * the provider did not say so, and Braid never infers steering from a runner name.
     */
    readonly steer?: boolean
    /**
     * The input part types the provider says it carries to the runner. Absent means text only,
     * so a file or image is refused at admission instead of being dropped on the way.
     */
    readonly inputParts?: RunCapabilities['inputParts']
  } = {},
): RunCapabilities {
  // Older provider documents omit these declarations. The Bridge supplies its route's
  // projection explicitly, including an empty list on text-only routes.
  const turnInput = environment.turnInput
  const parts = turnInput && 'parts' in turnInput ? turnInput.parts : undefined
  const inputParts =
    options.inputParts ??
    (Array.isArray(parts)
      ? parts.filter((part) => part === 'text' || part === 'image' || part === 'file')
      : undefined)
  const declaredControl = environment.retainedControl
  const steer =
    options.steer ??
    (declaredControl !== undefined && 'steer' in declaredControl && declaredControl.steer === true)
  const retainedControl =
    declaredControl?.exactRunIdentity === true &&
    declaredControl.resultIdentity === true &&
    declaredControl.eventIdentity === true &&
    declaredControl.cancellationIdempotency === true
  return Object.freeze({
    streaming: {
      live: environment.streaming.live,
      replay: environment.streaming.replay,
      detach: environment.streaming.detach,
      turnIdempotency: environment.streaming.turnIdempotency,
    },
    sessions: {
      continue: options.sessionContinuation ?? environment.sessions.continue,
      messages: false,
    },
    controls: {
      cancel: retainedControl,
      // A steer names the exact running execution, so it needs the same identity cancel does.
      steer: retainedControl && steer === true,
      queue: true,
      status: retainedControl,
      recreate: retainedControl,
    },
    events: { stableIdentity: true, sequence: true, cursor: true },
    usage: environment.usage,
    ...(inputParts === undefined ? {} : { inputParts: [...inputParts] }),
    environment,
  })
}

export function retainedStatus(status: string | null, detached: boolean): RunStatus {
  if (detached && ['pending', 'provisioning', 'running', 'stopped'].includes(status ?? '')) {
    return 'detached'
  }
  switch (status) {
    case 'pending':
    case 'provisioning':
      return 'starting'
    case 'running':
      return 'streaming'
    case 'completed':
      return 'completed'
    case 'cancelled':
      return 'cancelled'
    case 'failed':
      return 'failed'
    case 'expired':
      return 'expired'
    default:
      return 'unknown'
  }
}

export function isTerminalRetainedStatus(status: RunStatus): boolean {
  return ['completed', 'cancelled', 'failed', 'expired', 'aborted', 'blocked'].includes(status)
}

export function retainedTurnUsage(
  usage: RetainedTurnResult['usage'],
  model: string | undefined,
  calls?: number,
): TurnUsage {
  // A price the runner worked out from token rates is not a bill: a subscription seat is not
  // billed per token. It travels as an estimate and never as `costUsd`. The provider sets
  // `estimatedCost` only beside `costStatus: "estimated"` and never beside a billed `cost`.
  const estimatedCostUsd =
    usage?.cost === undefined && usage?.costStatus === 'estimated' ? usage.estimatedCost : undefined
  return {
    input: usage?.inputTokens ?? 0,
    output: usage?.outputTokens ?? 0,
    ...(calls === undefined ? {} : { calls }),
    ...(usage === undefined ? { tokensKnown: false as const } : {}),
    ...(usage?.reasoningTokens === undefined ? {} : { reasoning: usage.reasoningTokens }),
    ...(usage?.cost === undefined ? {} : { costUsd: usage.cost }),
    ...(usage?.cost === undefined ? { usdKnown: false as const } : {}),
    ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }),
    ...(model === undefined ? {} : { model }),
  }
}

export function finalRetainedEnvelope(
  runId: string,
  sequence: number,
  model: string,
  result: RetainedTurnResult,
  intent: string,
): RuntimeEventEnvelope {
  const timestamp = new Date().toISOString()
  const usage = retainedTurnUsage(result.usage, model, modelRequestsFromResult(result))
  const cancelled = !result.success && result.metadata?.status === 'cancelled'
  const status: Extract<RunStatus, 'completed' | 'cancelled' | 'failed'> = result.success
    ? 'completed'
    : cancelled
      ? 'cancelled'
      : 'failed'
  const event: BraidFinalRuntimeEvent = {
    type: 'final',
    task: { id: runId, intent },
    status,
    // Provider failure text can carry a credential, so it is redacted here,
    // where runtime text first enters Braid.
    reason: result.success
      ? 'completed'
      : redactSensitiveText(
          result.error ?? (cancelled ? 'Retained run cancelled' : 'Retained run failed'),
        ),
    text: result.text,
    metadata: {
      model,
      tokenUsage: {
        input: usage.input,
        output: usage.output,
        ...(usage.reasoning === undefined ? {} : { reasoningTokens: usage.reasoning }),
      },
      ...(usage.tokensKnown === false ? { tokensKnown: false } : {}),
      ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
      ...(usage.usdKnown === false ? { usdKnown: false } : {}),
      ...(usage.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: usage.estimatedCostUsd }),
      ...(usage.calls === undefined ? {} : { llmCalls: usage.calls }),
    },
    ...(result.success || result.error === undefined
      ? {}
      : { error: { kind: 'backend', message: result.error } }),
    timestamp,
  }
  return {
    runId,
    eventId: `${runId}:final`,
    sequence,
    receivedAt: timestamp,
    event,
  }
}

export function modelRequestsFromResult(result: RetainedTurnResult): number | undefined {
  const value = result.metadata?.modelRequests
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}
