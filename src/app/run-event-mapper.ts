import type {
  InteractionBinding,
  InteractionRequest,
  InteractionRequestMaterial,
  Part,
  StreamEvent,
} from '@tangle-network/agent-interface'
import type { RuntimeStreamEvent } from '@tangle-network/agent-runtime'
import type {
  BraidEvent,
  ProviderEventMeta,
  RunTerminalStatus,
  TurnUsage,
} from '../domain/events.js'
import type { ExecutionEnvironmentObservation } from '../domain/execution-observation.js'
import { localInteractionId } from '../domain/interaction-identity.js'
import { nativeChildEvent } from '../domain/native-children.js'
import { redactToolValue } from '../domain/bounded-structured.js'
import { redactSensitiveText, redactStructuredValue } from '../domain/redaction.js'
import {
  providerHttpFailureDiagnostic,
  publicRuntimeDiagnostic,
  runtimeFailureCode,
} from '../domain/runtime-diagnostics.js'
import type { BraidFinalRuntimeEvent, BraidRuntimeEvent } from '../domain/runtime-events.js'
import type { BraidMessagePart, RunStatus } from '../domain/state.js'
import { isCanonicalIsoDateTime } from '../domain/text.js'
import {
  createInteractionRequest,
  interactionRequestMaterial,
  interactionResponseBinding,
  parseInteractionRequest,
} from './interaction-request.js'
import {
  finiteNonNegativeNumber,
  optionalFiniteNonNegativeNumber,
  providerCause,
  providerFailureReason,
  safeProviderDiagnostic,
  safePublicIdentifier,
} from './provider-values.js'
import type { RuntimeStreamSanitizer } from './run-stream-sanitizer.js'
import { terminalAttentionStatusEvent } from './terminal-attention.js'

function safeText(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? redactSensitiveText(value) : fallback
}

function safeValue(value: unknown): unknown {
  return redactStructuredValue(value, undefined, {
    maxDepth: 6,
    maxItems: 128,
    maxBytes: 32 * 1024,
  })
}

/** A tool's own arguments and results, in a form the journal accepts whatever their names. */
function safeToolValue(value: unknown): unknown {
  return redactToolValue(value, { maxDepth: 6, maxItems: 128, maxBytes: 32 * 1024 })
}

interface SafeInteractionRequest {
  readonly request: InteractionRequest
  readonly responseBinding: InteractionBinding
}

function safeInteractionRequest(value: unknown, runId: string): SafeInteractionRequest {
  const parsed = parseInteractionRequest(value)
  if (
    parsed === undefined ||
    parsed.binding.runId !== runId ||
    safePublicIdentifier(parsed.id) !== parsed.id
  )
    return invalidInteractionRequest(runId)
  const responseBinding = interactionResponseBinding(parsed)
  const interactionId = localInteractionId(runId, parsed.id)
  const material = safeValue({
    ...interactionRequestMaterial(parsed, { ...parsed.binding, interactionId }),
    id: interactionId,
  })
  if (material === null || typeof material !== 'object' || Array.isArray(material))
    return invalidInteractionRequest(runId)
  try {
    const request = createInteractionRequest(material as InteractionRequestMaterial)
    return { request, responseBinding }
  } catch {
    return invalidInteractionRequest(runId)
  }
}

function invalidInteractionRequest(runId: string): SafeInteractionRequest {
  const exactRunId = safePublicIdentifier(runId) ?? 'run-invalid'
  const interactionId = localInteractionId(exactRunId, 'invalid')
  const request = createInteractionRequest({
    id: interactionId,
    kind: 'provider.invalid.interaction',
    title: 'Provider interaction unavailable',
    answerSpec: { fields: [] },
    allowedOutcomes: ['cancelled'],
    onTimeout: 'fail',
    binding: {
      runId: exactRunId,
      provider: 'braid',
      environmentId: 'environment-invalid',
      sessionId: 'session-invalid',
      executionId: exactRunId,
      interactionId,
    },
  })
  return { request, responseBinding: interactionResponseBinding(request) }
}

export function usageFromMetadata(metadata: Record<string, unknown> | undefined): TurnUsage {
  const tokenUsage =
    metadata?.tokenUsage && typeof metadata.tokenUsage === 'object'
      ? (metadata.tokenUsage as Record<string, unknown>)
      : {}
  const rawInput =
    optionalFiniteNonNegativeNumber(tokenUsage.input) ??
    optionalFiniteNonNegativeNumber(tokenUsage.inputTokens)
  const rawOutput =
    optionalFiniteNonNegativeNumber(tokenUsage.output) ??
    optionalFiniteNonNegativeNumber(tokenUsage.outputTokens)
  const input = rawInput ?? 0
  const output = rawOutput ?? 0
  const tokensKnown =
    metadata?.tokensKnown !== false && rawInput !== undefined && rawOutput !== undefined
  const reasoning =
    typeof metadata?.reasoningTokens === 'number'
      ? metadata.reasoningTokens
      : typeof tokenUsage.reasoningTokens === 'number'
        ? tokenUsage.reasoningTokens
        : undefined
  const costUsd = optionalFiniteNonNegativeNumber(
    typeof metadata?.costUsd === 'number' ? metadata.costUsd : tokenUsage.cost,
  )
  const usdKnown = metadata?.usdKnown !== false && costUsd !== undefined
  const estimatedCostUsd = optionalFiniteNonNegativeNumber(metadata?.estimatedCostUsd)
  const promptCache = safePromptCache(metadata?.promptCache)
  const latencyMs = optionalFiniteNonNegativeNumber(metadata?.latencyMs)
  const calls = optionalModelRequestCount(metadata?.llmCalls)
  const model = safePublicIdentifier(metadata?.model)
  return {
    input,
    output,
    ...(calls === undefined ? {} : { calls }),
    ...(tokensKnown ? {} : { tokensKnown: false }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(usdKnown ? {} : { usdKnown: false }),
    ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }),
    ...(promptCache === undefined ? {} : { promptCache }),
    ...(latencyMs === undefined ? {} : { latencyMs }),
    ...(model === undefined ? {} : { model }),
  }
}

function usageFromLlm(event: Extract<RuntimeStreamEvent, { type: 'llm_call' }>): TurnUsage {
  const costUsd = optionalFiniteNonNegativeNumber(event.costUsd)
  const tokensKnown =
    event.tokensKnown !== false && event.tokensIn !== undefined && event.tokensOut !== undefined
  const usdKnown = event.usdKnown !== false && costUsd !== undefined
  const estimatedCostUsd = optionalFiniteNonNegativeNumber(event.estimatedCostUsd)
  const promptCache = safePromptCache(event.promptCache)
  const latencyMs = optionalFiniteNonNegativeNumber(event.latencyMs)
  const model = safePublicIdentifier(event.model)
  return {
    input: finiteNonNegativeNumber(event.tokensIn),
    output: finiteNonNegativeNumber(event.tokensOut),
    calls: 1,
    ...(tokensKnown ? {} : { tokensKnown: false }),
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(usdKnown ? {} : { usdKnown: false }),
    ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }),
    ...(promptCache === undefined ? {} : { promptCache }),
    ...(latencyMs === undefined ? {} : { latencyMs }),
    ...(model === undefined ? {} : { model }),
  }
}

function optionalModelRequestCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function safePromptCache(value: unknown): Readonly<Record<string, number>> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const output: Record<string, number> = {}
  for (const [rawKey, rawValue] of Object.entries(value).slice(0, 32)) {
    const key = safePublicIdentifier(rawKey)
    const number = optionalFiniteNonNegativeNumber(rawValue)
    if (key !== undefined && number !== undefined) output[key] = number
  }
  return Object.keys(output).length === 0 ? undefined : Object.freeze(output)
}

export function providerMeta(
  eventId: string,
  sequence: number,
  event: BraidRuntimeEvent,
  receivedAt: string,
): ProviderEventMeta {
  const timestamp =
    'timestamp' in event && typeof event.timestamp === 'string' ? event.timestamp : undefined
  return safeProviderMeta(
    {
      eventId: safePublicIdentifier(eventId) ?? `event-${sequence}`,
      providerSequence: sequence,
      ...(timestamp === undefined ? {} : { occurredAt: timestamp }),
      receivedAt,
    },
    sequence,
  )
}

export function safeProviderMeta(
  value: ProviderEventMeta,
  fallbackSequence: number,
): ProviderEventMeta {
  const cursor = value.cursor === undefined ? undefined : safePublicIdentifier(value.cursor)
  const occurredAt =
    value.occurredAt !== undefined && isCanonicalIsoDateTime(value.occurredAt)
      ? value.occurredAt
      : undefined
  const receivedAt =
    value.receivedAt !== undefined && isCanonicalIsoDateTime(value.receivedAt)
      ? value.receivedAt
      : undefined
  return {
    eventId: safePublicIdentifier(value.eventId) ?? `event-${fallbackSequence}`,
    providerSequence:
      Number.isSafeInteger(value.providerSequence) && value.providerSequence > 0
        ? value.providerSequence
        : fallbackSequence,
    ...(value.firstProviderSequence !== undefined &&
    Number.isSafeInteger(value.firstProviderSequence) &&
    value.firstProviderSequence > 0 &&
    value.firstProviderSequence < value.providerSequence
      ? { firstProviderSequence: value.firstProviderSequence }
      : {}),
    ...(cursor === undefined ? {} : { cursor }),
    ...(occurredAt === undefined ? {} : { occurredAt }),
    ...(receivedAt === undefined ? {} : { receivedAt }),
  }
}

export function terminalStatus(status: string): RunTerminalStatus {
  switch (status) {
    case 'completed':
    case 'failed':
    case 'aborted':
    case 'blocked':
    case 'cancelled':
    case 'expired':
    case 'unknown':
      return status
    default:
      return 'failed'
  }
}

function canonicalPart(part: Part, source: ProviderEventMeta): BraidMessagePart {
  const sourceInfo = {
    eventId: source.eventId,
    sequence: source.providerSequence,
    ...(source.cursor === undefined ? {} : { cursor: source.cursor }),
    ...(source.occurredAt === undefined ? {} : { occurredAt: source.occurredAt }),
  }
  switch (part.type) {
    case 'text':
      return {
        id: safePublicIdentifier(part.id) ?? 'part-text',
        kind: 'text',
        text: safeText(part.text),
        source: sourceInfo,
      }
    case 'reasoning':
      return {
        id: safePublicIdentifier(part.id) ?? 'part-reasoning',
        kind: 'reasoning',
        text: safeText(part.text),
        source: sourceInfo,
      }
    case 'tool': {
      const state = part.state
      const failed = state.status === 'error' || state.status === 'failed'
      const settled = failed || state.status === 'completed'
      return {
        id: safePublicIdentifier(part.id) ?? 'part-tool',
        kind: settled ? 'tool-result' : 'tool-call',
        toolName: safePublicIdentifier(part.tool) ?? 'tool',
        ...(part.callID === undefined
          ? {}
          : { callId: safePublicIdentifier(part.callID) ?? 'call' }),
        // Braid's part vocabulary, the one run.tool.call and run.tool.result already write:
        // an open call is running until the run ends, a settled one is complete or failed.
        status: failed ? 'failed' : settled ? 'complete' : 'running',
        input: safeToolValue(state.input),
        ...('output' in state && state.output !== undefined
          ? { result: safeToolValue(state.output) }
          : {}),
        ...('error' in state && state.error !== undefined
          ? { error: providerCause(state.error) ?? 'RUNTIME_TOOL_ERROR' }
          : {}),
        source: sourceInfo,
      }
    }
    case 'file':
      return {
        id: safePublicIdentifier(part.id) ?? 'part-artifact',
        kind: 'artifact',
        ...(part.filename === undefined ? {} : { title: safeText(part.filename) }),
        ...(part.mediaType === undefined ? {} : { mimeType: safeText(part.mediaType) }),
        ...(part.url === undefined ? {} : { uri: safeText(part.url) }),
        source: sourceInfo,
      }
    case 'subtask':
      return {
        id: safePublicIdentifier(part.id) ?? 'part-subtask',
        kind: 'system',
        title: safeText(part.description),
        text: safeText(part.prompt),
        metadata: { agent: safePublicIdentifier(part.agent) ?? 'agent' },
        source: sourceInfo,
      }
    default: {
      const exhaustive: never = part
      return exhaustive
    }
  }
}

export function statusFromCanonical(
  status: Extract<StreamEvent, { type: 'status' }>['status'],
): RunStatus {
  switch (status) {
    case 'started':
      return 'starting'
    case 'processing':
      return 'streaming'
    case 'completed':
      return 'running'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    default: {
      const exhaustive: never = status
      return exhaustive
    }
  }
}

function eventRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** A retained Bridge run wraps a shared wire event once. Only its discriminator is public. */
function harnessWarning(event: BraidRuntimeEvent): { code: string; message: string } | undefined {
  let name: unknown
  let declined = false
  let harness = 'The harness'
  if (
    event.type === 'warning' &&
    event.code === 'unsupported_interaction' &&
    event.message === 'an MCP server asked for input cli-bridge cannot publish; it was declined'
  ) {
    // The release Bridge identifies this Codex request by its fixed diagnostic.
    name = 'mcpServer/elicitation/request'
    harness = 'Codex'
    declined = true
  } else if (event.type === 'unknown' && 'originalType' in event) {
    name = event.originalType
  } else if (event.type === 'raw' && 'event' in event) {
    const raw = eventRecord(event.event)
    const wire = raw?.type === 'cli-bridge.live.event' ? eventRecord(raw.event) : raw
    // These raw receipts are generated by the Bridge itself after decoding the wire event.
    if (
      wire === raw &&
      typeof raw?.type === 'string' &&
      ['raw', 'structured_output', 'usage', 'permission_allowed'].includes(raw.type)
    )
      return undefined
    if (!wire) return undefined
    name = wire.kind === 'unknown' ? wire.name : (wire.kind ?? wire.type)
    if (name === undefined) return undefined
    declined = wire.kind === 'unknown' && wire.disposition === 'declined'
    if ('backend' in event) harness = safePublicIdentifier(event.backend) ?? harness
  } else {
    return undefined
  }
  const clean = typeof name === 'string' ? name.replace(/[\p{Cc}\p{Cf}]/gu, '') : ''
  const label = (providerCause(clean) ?? '(unnamed)').slice(0, 128)
  return declined
    ? {
        code: 'HARNESS_REQUEST_DECLINED',
        message: `${harness} asked for something this version can't answer: ${label}`,
      }
    : { code: 'UNKNOWN_HARNESS_NOTICE', message: `${harness} sent an unfamiliar event: ${label}` }
}

export function providerEventFor(
  runId: string,
  event: BraidRuntimeEvent,
  provider: ProviderEventMeta,
  streamSanitizer?: RuntimeStreamSanitizer,
  alreadyReported?: (message: string) => boolean,
): BraidEvent {
  const warning = harnessWarning(event)
  if (warning && !alreadyReported?.(warning.message))
    return { kind: 'run.warning', runId, provider, ...warning }
  const child = event.type === 'child-task' ? nativeChildEvent(event) : undefined
  if (event.type === 'child-task' && child === undefined) {
    return {
      kind: 'run.warning',
      runId,
      code: 'NATIVE_CHILD_EVENT_INVALID',
      message: 'A native child update was invalid and could not be projected.',
      provider,
    }
  }
  const detailEvent =
    child ??
    (event.type === 'raw'
      ? ({ type: 'raw', event: { redacted: true } } as BraidRuntimeEvent)
      : event.type === 'unknown'
        ? ({ type: 'unknown', payload: { redacted: true } } as BraidRuntimeEvent)
        : event)
  switch (event.type) {
    case 'text_delta':
      return {
        kind: 'run.text.delta',
        runId,
        text: streamSanitizer?.push(runId, 'text', event.text) ?? safeText(event.text),
        provider,
      }
    case 'reasoning_delta':
      return {
        kind: 'run.reasoning.delta',
        runId,
        partId: `${runId}:reasoning`,
        text: streamSanitizer?.push(runId, 'reasoning', event.text) ?? safeText(event.text),
        provider,
      }
    case 'tool_call':
      return {
        kind: 'run.tool.call',
        runId,
        partId:
          safePublicIdentifier(event.toolCallId ?? `${runId}:tool:${provider.eventId}`) ??
          `${runId}:tool`,
        toolName: safePublicIdentifier(event.toolName) ?? 'tool',
        ...(event.toolCallId === undefined
          ? {}
          : { callId: safePublicIdentifier(event.toolCallId) ?? 'call' }),
        ...(event.args === undefined ? {} : { input: safeToolValue(event.args) }),
        provider,
      }
    case 'tool_result':
      return {
        kind: 'run.tool.result',
        runId,
        partId:
          safePublicIdentifier(event.toolCallId ?? `${runId}:tool:${provider.eventId}`) ??
          `${runId}:tool`,
        toolName: safePublicIdentifier(event.toolName) ?? 'tool',
        ...(event.toolCallId === undefined
          ? {}
          : { callId: safePublicIdentifier(event.toolCallId) ?? 'call' }),
        ...(event.result === undefined ? {} : { result: safeToolValue(event.result) }),
        provider,
      }
    case 'llm_call':
      return { kind: 'run.usage', runId, usage: usageFromLlm(event), provider }
    case 'artifact':
      return {
        kind: 'run.artifact',
        runId,
        artifactId: safePublicIdentifier(event.artifactId) ?? `${runId}:artifact`,
        ...(event.name === undefined ? {} : { name: safeText(event.name) }),
        ...(event.mimeType === undefined ? {} : { mimeType: safeText(event.mimeType) }),
        ...(event.uri === undefined ? {} : { uri: safeText(event.uri) }),
        ...(event.metadata === undefined
          ? {}
          : { metadata: safeValue(event.metadata) as Readonly<Record<string, unknown>> }),
        provider,
      }
    case 'proposal_created':
      return {
        kind: 'run.proposal',
        runId,
        proposalId: safePublicIdentifier(event.proposalId) ?? `${runId}:proposal`,
        title: safeText(event.title),
        ...(event.status === undefined ? {} : { status: event.status }),
        provider,
      }
    case 'backend_error':
      return {
        kind: 'run.error',
        runId,
        message: backendFailureMessage(event.message, event.error),
        recoverable: event.recoverable,
        provider,
      }
    case 'final':
      return {
        kind: 'run.finished',
        runId,
        status: terminalStatus(event.status),
        finalText:
          typeof event.text !== 'string' || event.text.length === 0
            ? (streamSanitizer?.finish(runId, 'text') ?? safeText(event.text))
            : (streamSanitizer?.complete(runId, 'final', event.text) ?? safeText(event.text)),
        usage: usageFromMetadata(event.metadata),
        ...finalFailure(event),
        provider,
      }
    case 'message.part.updated': {
      const part = canonicalPart(event.part, provider)
      return {
        kind: 'run.part.updated',
        runId,
        part,
        ...(typeof event.delta !== 'string'
          ? {}
          : {
              delta:
                streamSanitizer?.push(
                  runId,
                  `part:${safePublicIdentifier(event.part.id) ?? 'part-unknown'}`,
                  event.delta,
                ) ?? safeText(event.delta),
            }),
        provider,
      }
    }
    case 'interaction':
      return {
        kind: 'run.interaction',
        runId,
        ...safeInteractionRequest(event.request, runId),
        provider,
      }
    case 'interaction.cancel':
      return {
        kind: 'run.interaction.cancelled',
        runId,
        interactionId: localInteractionId(runId, safePublicIdentifier(event.id) ?? 'invalid'),
        ...(event.reason === undefined ? {} : { reason: safeText(event.reason) }),
        provider,
      }
    case 'warning':
      return {
        kind: 'run.warning',
        runId,
        // Braid keeps codes in capitals; the CLI Bridge writes its own in lower case.
        code: safeProviderDiagnostic(event.code?.toUpperCase(), 'RUNTIME_WARNING'),
        message: providerCause(event.message) ?? 'RUNTIME_WARNING',
        provider,
      }
    case 'status':
      return {
        kind: 'run.status.changed',
        runId,
        status: statusFromCanonical(event.status),
        ...(event.detail === undefined
          ? {}
          : { detail: providerCause(event.detail) ?? 'RUNTIME_STATUS' }),
        provider,
      }
    case 'braid.terminal.attention':
      return terminalAttentionStatusEvent(runId, event, provider)
    case 'braid.execution.observed':
      return {
        kind: 'run.environment.observed',
        runId,
        observation: safeValue(event.observation) as ExecutionEnvironmentObservation,
        ...(event.controlRef === undefined
          ? {}
          : { controlRef: structuredClone(event.controlRef) }),
        provider,
      }
    case 'unknown':
      return {
        kind: 'run.provider.event',
        runId,
        envelope: {
          runId,
          eventId: provider.eventId,
          sequence: provider.providerSequence,
          receivedAt: provider.receivedAt ?? new Date().toISOString(),
          event: (child ?? safeValue(detailEvent)) as BraidRuntimeEvent,
        },
        provider,
      }
    default:
      return {
        kind: 'run.provider.event',
        runId,
        envelope: {
          runId,
          eventId: provider.eventId,
          sequence: provider.providerSequence,
          ...(provider.cursor === undefined ? {} : { cursor: provider.cursor }),
          ...(provider.occurredAt === undefined ? {} : { occurredAt: provider.occurredAt }),
          receivedAt: provider.receivedAt ?? new Date().toISOString(),
          event: (child ?? safeValue(detailEvent)) as BraidRuntimeEvent,
        },
        provider,
      }
  }
}

/**
 * A backend error's stable code and its cause in one line.
 *
 * Runtime's typed HTTP status gives the class; the provider's own words follow it unless the
 * message already produced that code, so a status cannot hide the error that explains it.
 */
function backendFailureMessage(
  message: string | undefined,
  detail: { readonly status?: unknown; readonly message?: unknown } | undefined,
): string {
  const parsed = providerHttpFailureDiagnostic(message)
  const code = detail === undefined ? parsed : runtimeFailureCode(detail, '') || undefined
  if (code === undefined) return providerCause(message) ?? 'RUNTIME_BACKEND_ERROR'
  return parsed === undefined ? (providerFailureReason(code, message) ?? code) : code
}

/**
 * A failed final keeps a stable error code and says why in its reason.
 *
 * The code is the HTTP class of the detail's upstream status, the provider's own typed token, or
 * `RUNTIME_FINAL_ERROR`. The reason carries the provider's terminal reason and the error's own
 * text whenever that text adds something, through the one credential redactor and one bound.
 */
function finalFailure(event: BraidFinalRuntimeEvent): {
  readonly error?: string
  readonly reason?: string
} {
  const message = event.error?.message
  const error =
    event.error === undefined ? undefined : runtimeFailureCode(event.error, 'RUNTIME_FINAL_ERROR')
  const reason =
    providerFailureReason(publicRuntimeDiagnostic(event.reason) ?? event.reason, message) ??
    (event.reason === undefined ? undefined : 'RUNTIME_FINAL_REASON')
  return {
    ...(error === undefined ? {} : { error }),
    ...(reason === undefined || reason === error ? {} : { reason }),
  }
}

export function eventIdFor(runId: string, event: BraidRuntimeEvent, sequence: number): string {
  if (event.type === 'message.part.updated') return `${runId}:part:${event.part.id}:${sequence}`
  if (event.type === 'session.updated') return `${runId}:session:${event.sessionId}:${sequence}`
  if (event.type === 'interaction') return `${runId}:interaction:${event.request.id}`
  if (event.type === 'interaction.cancel') return `${runId}:interaction-cancel:${event.id}`
  return `${runId}:runtime:${sequence}`
}
