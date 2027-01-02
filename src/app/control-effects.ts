import type { EffectStatus } from '../ports/effect-storage.js'
import type {
  CancelRunResult,
  ControlAcknowledgement,
  ExecutionPort,
  ProviderRunSnapshot,
} from '../ports/execution.js'
import { redactSensitiveText } from '../domain/redaction.js'
import type { ControlDispatchOptions, ControlEffectRequest } from './application-ports.js'
import { effectRequestDigest, type SerializedEffectCoordinator } from './effect-coordinator.js'
import { isConnectionRefused, safeDiagnostic, runtimeFailureDiagnostic } from './provider-values.js'

export async function executeControlEffect(input: {
  readonly effects: SerializedEffectCoordinator
  readonly execution: ExecutionPort
  readonly request: ControlEffectRequest
  readonly owner: string
  readonly timeoutMs: number
  readonly whenDurable: () => Promise<void>
  readonly trackLateSettlement?: (task: Promise<void>) => void
  readonly canSettleLate?: () => boolean
  readonly onLateSettlement?: ControlDispatchOptions['onLateSettlement']
}): Promise<ControlAcknowledgement> {
  const { request } = input
  const { recovery: _recovery, ...durable } = request
  let providerResult: Promise<ControlAcknowledgement> | undefined
  let foregroundTimedOut = false
  let dispatched: ControlAcknowledgement | undefined
  const effectKind = `run.control.${request.control}`
  // The effect's record keeps a digest of this request, which must not give a secret away.
  const effectRequest = {
    ...durable,
    providerSessionId: request.providerSessionId ?? null,
    reason: request.reason === undefined ? null : redactSensitiveText(request.reason),
    text: request.text === undefined ? null : redactSensitiveText(request.text),
    cursor: request.cursor ?? null,
  }
  // An older record's digest covers the reason as it was given, and its repeat keeps that digest.
  const asGiven = effectRequestDigest({
    effectKind,
    request: { ...effectRequest, reason: request.reason ?? null },
  })
  const recorded = input.effects.current(request.operationId)?.requestDigest
  const effect = input.effects.start(
    {
      operationId: request.operationId,
      effectKind,
      request: effectRequest,
      ...(recorded === asGiven ? { requestDigest: asGiven } : {}),
      serializationKey: `run:${request.runId}:control`,
      metadata: {
        runId: request.runId,
        control: request.control,
        owner: input.owner,
        leaseExpiresAt: new Date(Date.now() + input.timeoutMs).toISOString(),
      },
    },
    {
      dispatch: async () => {
        const controller = new AbortController()
        providerResult = dispatchControl(input.execution, request, controller.signal)
        const result = await controlDeadline(
          providerResult,
          request.control === 'steer' ? undefined : controller,
          input.timeoutMs,
        )
        foregroundTimedOut = result.timedOut
        dispatched = result.acknowledgement
        return effectResult(result.acknowledgement)
      },
      reconcile: async () => reconcileControl(input.execution, request),
    },
  )
  const record = await effect.completion
  await input.whenDurable()
  if (foregroundTimedOut && providerResult !== undefined && input.onLateSettlement !== undefined) {
    const lateResult = providerResult
    const settlement = lateResult
      .then(async (acknowledgement) => {
        if (input.canSettleLate?.() === false) return
        const settled = input.effects.settle(
          effect.operationId,
          effect.requestDigest,
          effectResult(acknowledgement),
        )
        if (settled !== undefined) await input.whenDurable()
        if (input.canSettleLate?.() === false) return
        await input.onLateSettlement?.(acknowledgement)
      })
      .catch(() => undefined)
    input.trackLateSettlement?.(settlement)
  }
  const acknowledgement = acknowledgementFromEffect(
    request.operationId,
    record.status,
    record.detail,
  )
  // The effect's record keeps a status and a detail. The usage a stop read from the provider
  // reaches the caller from this process's own dispatch of that stop.
  const usage = acknowledgement.outcome === 'accepted' ? dispatched?.usage : undefined
  return usage === undefined ? acknowledgement : { ...acknowledgement, usage }
}

async function dispatchControl(
  execution: ExecutionPort,
  request: ControlEffectRequest,
  signal: AbortSignal,
): Promise<ControlAcknowledgement> {
  try {
    const { control, recovery, ...fields } = request
    const command = { ...fields, ...recovery, signal }
    if (control === 'cancel') {
      if (!execution.cancelRun)
        return unknown(request.operationId, 'CONTROL_CANCELLATION_UNCONFIRMED')
      return normalize(request.operationId, await execution.cancelRun(command))
    }
    if (control === 'steer') {
      if (!execution.steerRun) return unknown(request.operationId, 'CONTROL_STEERING_UNCONFIRMED')
      return await execution.steerRun({ ...command, text: request.text ?? '' })
    }
    if (!execution.detachRun) return unknown(request.operationId, 'CONTROL_DETACH_UNCONFIRMED')
    return await execution.detachRun(command)
  } catch (error) {
    // A steer is one request, sent once for its operation. A refused connection never carried it.
    if (request.control === 'steer' && isConnectionRefused(error))
      return { operationId: request.operationId, outcome: 'rejected', detail: 'STEER_NOT_SENT' }
    return unknown(request.operationId, runtimeFailureDiagnostic(error, 'CONTROL_DISPATCH_UNKNOWN'))
  }
}

async function reconcileControl(
  execution: ExecutionPort,
  request: ControlEffectRequest,
): Promise<{ readonly status: 'terminal'; readonly detail: string } | undefined> {
  if (request.control === 'steer' || !execution.status) return undefined
  let snapshot: ProviderRunSnapshot | null
  try {
    snapshot = await execution.status({ ...request, ...request.recovery })
  } catch {
    return undefined
  }
  if (
    !snapshot ||
    snapshot.runId !== request.runId ||
    (request.providerSessionId !== undefined && snapshot.sessionId !== request.providerSessionId)
  )
    return undefined
  if (request.control === 'cancel' && !['aborted', 'cancelled'].includes(snapshot.status))
    return undefined
  if (request.control === 'detach' && snapshot.status !== 'detached') return undefined
  if (!providerTerminal(snapshot.status)) return undefined
  return { status: 'terminal', detail: 'CONTROL_RECONCILED_TERMINAL' }
}

function effectResult(value: ControlAcknowledgement) {
  if (value.outcome === 'accepted')
    return {
      status: 'acknowledged' as const,
      detail: safeDiagnostic(value.detail, 'CONTROL_ACKNOWLEDGED'),
    }
  if (value.outcome === 'already-applied')
    return { status: 'terminal' as const, detail: 'CONTROL_ALREADY_APPLIED' }
  if (value.outcome === 'rejected') return { status: 'failed' as const, detail: 'CONTROL_REJECTED' }
  return {
    status: 'unknown' as const,
    detail: safeDiagnostic(value.detail, 'CONTROL_OUTCOME_UNKNOWN'),
  }
}

function acknowledgementFromEffect(
  operationId: string,
  status: EffectStatus,
  detail: string | undefined,
): ControlAcknowledgement {
  if (status === 'acknowledged')
    return { operationId, outcome: 'accepted', ...(detail ? { detail } : {}) }
  if (status === 'terminal')
    return { operationId, outcome: 'already-applied', ...(detail ? { detail } : {}) }
  if (status === 'failed') return { operationId, outcome: 'rejected', detail: 'CONTROL_REJECTED' }
  return { operationId, outcome: 'unknown', detail: detail ?? 'CONTROL_OUTCOME_UNKNOWN' }
}

function normalize(
  operationId: string,
  value: ControlAcknowledgement | CancelRunResult,
): ControlAcknowledgement {
  if ('outcome' in value)
    return {
      operationId,
      outcome: value.outcome,
      ...(value.detail === undefined
        ? {}
        : { detail: safeDiagnostic(value.detail, 'CONTROL_DETAIL') }),
      ...(value.usage === undefined ? {} : { usage: value.usage }),
    }
  return value.status === 'cancelled'
    ? { operationId, outcome: 'accepted' }
    : {
        operationId,
        outcome: 'unknown',
        detail: safeDiagnostic(value.reason, 'CONTROL_OUTCOME_UNKNOWN'),
      }
}

function unknown(operationId: string, detail: string): ControlAcknowledgement {
  return { operationId, outcome: 'unknown', detail }
}

async function controlDeadline(
  action: Promise<ControlAcknowledgement>,
  controller: AbortController | undefined,
  timeoutMs: number,
): Promise<{ readonly acknowledgement: ControlAcknowledgement; readonly timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const timeout = new Promise<ControlAcknowledgement>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      controller?.abort(new Error('Control acknowledgement deadline elapsed'))
      resolve({
        operationId: 'unknown',
        outcome: 'unknown',
        detail: 'CONTROL_ACKNOWLEDGEMENT_TIMEOUT',
      })
    }, timeoutMs)
  })
  const acknowledgement = await Promise.race([action, timeout])
  if (timer !== undefined) clearTimeout(timer)
  return { acknowledgement, timedOut }
}

function providerTerminal(status: ProviderRunSnapshot['status']): boolean {
  return ['completed', 'failed', 'aborted', 'cancelled', 'blocked', 'expired'].includes(status)
}
