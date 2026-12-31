import type {
  AgentExactRunControlRef,
  AgentRunSteerAcknowledgement,
  InteractionAcknowledgementStatus,
  InteractionResponseCommand,
} from '@tangle-network/agent-interface'
import type { RetainedRunHandle } from '@tangle-network/agent-runtime/kernel'
import { canonicalDigest } from '../../domain/canonical.js'
import { recoveredMessage } from '../../domain/recovered-message.js'
import type { RunnerCommand } from '../../domain/runner-commands.js'
import type { RuntimeEventEnvelope } from '../../domain/runtime-events.js'
import type {
  CancelRunInput,
  ControlAcknowledgement,
  ExecuteTurnInput,
  ExecutionAdmission,
  ExecutionPort,
  ProviderRunSnapshot,
  RetainedExecutionRecoveryContext,
  RetainedRunAdmissionRecord,
  RetainedRunAdmissionRecorder,
} from '../../ports/execution.js'
import { runSupportsNativeContinuation, STEER_NOT_LIVE } from '../../ports/execution.js'
import { canonicalAgentProfileDigestHex } from '../agent-interface/profile-runtime.js'
import { DispatchLimit } from './dispatch-limit.js'
import { maskedCopyError } from './message-to-send-again.js'
import type {
  RetainedExecutionDriver,
  RetainedExecutionPlan,
  RetainedTurnResult,
} from './retained-execution-contract.js'
import { RetainedExecutionState, retainedExecutionKey } from './retained-execution-state.js'
import { streamRetainedExecution } from './retained-execution-stream.js'
import {
  continueRetainedNative,
  controlRefFromBoundaryProof,
  nativeContinuationInputFromRecovery,
} from './retained-native-continuation.js'

const CANCEL_STATUS_WAIT_MS = 30_000

export type {
  RetainedExecutionDriver,
  RetainedExecutionPlan,
  RetainedResultProjection,
} from './retained-execution-contract.js'

interface ResolvedRetainedHandle {
  readonly handle: RetainedRunHandle
  readonly plan: RetainedExecutionPlan
  readonly wasStarting: boolean
}

interface RetainedRunStart {
  readonly handle: RetainedRunHandle
  readonly terminalResult?: Promise<RetainedTurnResult>
}

interface AttachedRun extends RetainedRunStart {
  readonly plan: RetainedExecutionPlan
}

/** Provider-neutral durable execution lifecycle used by Braid adapters. */
export class RetainedExecutionPort implements ExecutionPort {
  readonly admissionMode = 'async' as const
  readonly #driver: RetainedExecutionDriver
  readonly #state = new RetainedExecutionState()

  constructor(driver: RetainedExecutionDriver) {
    this.#driver = driver
  }

  async admit(input: ExecuteTurnInput): Promise<ExecutionAdmission> {
    const continueNative = this.#driver.continue
    let plan: RetainedExecutionPlan
    if (input.nativeContextBoundaryProof === undefined) {
      plan = await this.#driver.resolve(input)
    } else {
      if (continueNative === undefined) {
        throw new Error('Provider does not implement verified same-session continuation')
      }
      plan = await continueNative(
        input,
        controlRefFromBoundaryProof(input.nativeContextBoundaryProof),
      )
    }
    if (
      input.nativeContextBoundaryProof !== undefined &&
      !runSupportsNativeContinuation(plan.capabilities)
    ) {
      throw new Error('Provider does not support verified same-session continuation')
    }
    this.#state.rememberPrepared(input.runId, retainedExecutionKey(input, plan.capabilities), plan)
    return {
      capabilities: plan.capabilities,
      provider: plan.providerName,
      ...(plan.environmentId === undefined ? {} : { environmentId: plan.environmentId }),
      ...(plan.providerSessionId === undefined
        ? {}
        : { providerSessionId: plan.providerSessionId }),
      materializationReceipt: plan.materializationReceipt,
      profileDigest: canonicalAgentProfileDigestHex(input.profile),
      capabilitiesDigest: canonicalDigest(plan.capabilities),
      materializationDigest: canonicalDigest(plan.materializationReceipt),
    }
  }

  async *streamTurn(input: ExecuteTurnInput): AsyncGenerator<RuntimeEventEnvelope> {
    if (this.#state.isCancellationRequested(input.runId)) return
    const prepared = this.#state.preparedPlan(input.runId)
    const plan = this.#state.takePrepared(
      input.runId,
      retainedExecutionKey(input, prepared?.capabilities),
    )
    if (plan === undefined) {
      throw new Error('Retained run was not admitted with this exact request')
    }
    const limit = new DispatchLimit(input.dispatchLimitMs)
    let started: RetainedRunStart
    try {
      started = await this.#start(input.runId, plan, limit, async () => {
        if (input.nativeContextBoundaryProof === undefined)
          return {
            handle: await plan.start({
              ...input,
              ...(input.onRetainedAdmission === undefined
                ? {}
                : { onRetainedAdmission: limit.onAdmission(input.onRetainedAdmission) }),
            }),
          }
        limit.start()
        return continueRetainedNative(plan, input)
      })
    } finally {
      limit.stop()
    }
    const { handle, terminalResult } = started
    if (this.#state.isDetached(input.runId)) return
    this.#state.markDetached(input.runId, false)
    yield* streamRetainedExecution({
      runId: input.runId,
      handle,
      plan,
      state: this.#state,
      signal: input.signal,
      includeObservation: true,
      afterSequence: 0,
      ...(terminalResult === undefined ? {} : { terminalResult }),
    })
  }

  async *reconnect(
    input: {
      readonly runId: string
      readonly after?: string
      readonly afterSequence?: number
      readonly providerSessionId?: string
      readonly controlRef?: AgentExactRunControlRef
      readonly signal: AbortSignal
      readonly afterTerminalStatus?: boolean
    } & RetainedExecutionRecoveryContext & {
        readonly onRetainedAdmission?: RetainedRunAdmissionRecorder
        readonly dispatchLimitMs?: number
      },
  ): AsyncGenerator<RuntimeEventEnvelope> {
    const limit = new DispatchLimit(input.dispatchLimitMs)
    limit.start()
    let attached: AttachedRun | null
    try {
      attached = await this.#attach(input, limit)
    } finally {
      limit.stop()
    }
    if (attached === null) return
    const { plan, handle, terminalResult } = attached
    this.#state.rememberHandle(input.runId, plan, handle)
    this.#state.markDetached(input.runId, false)
    // A continuation is a new run, so its events are read from the first one.
    const read = terminalResult === undefined ? (input.afterSequence ?? 0) : 0
    yield* streamRetainedExecution({
      runId: input.runId,
      handle,
      plan,
      state: this.#state,
      signal: input.signal,
      includeObservation: read === 0,
      afterSequence: read,
      ...(terminalResult === undefined
        ? {
            ...(input.after === undefined ? {} : { after: input.after }),
            ...(input.afterTerminalStatus === true ? { afterTerminalStatus: true } : {}),
          }
        : { terminalResult }),
    })
  }

  /**
   * The provider's run of this message: the one it holds, or the one that asking again starts.
   * A cancel that arrives meanwhile waits for it.
   */
  async #attach(
    input: Parameters<RetainedExecutionPort['reconnect']>[0],
    limit: DispatchLimit,
  ): Promise<AttachedRun | null> {
    if (input.after !== undefined && input.afterSequence === undefined) {
      throw new Error('Retained reconnect requires the saved event sequence')
    }
    assertRecoveryIdentity(input.retainedAdmission, input.providerSessionId, input.controlRef)
    const persistedControlRef = controlRefFromAdmission(input.retainedAdmission)
    const suppliedControlRef = input.controlRef ?? persistedControlRef
    const continuationInput = continuationToRecover(
      input.runId,
      input,
      suppliedControlRef,
      input.signal,
    )
    if (
      continuationInput !== undefined &&
      input.receipt !== undefined &&
      recoveredMessage(input.receipt.requested, input.sent).masked
    )
      throw maskedCopyError()
    const recoveryControlRef =
      continuationInput === undefined
        ? suppliedControlRef
        : controlRefFromBoundaryProof(continuationInput.nativeContextBoundaryProof)
    const providerSessionId = this.#recoverySessionId(input.providerSessionId, recoveryControlRef)
    const plan = await limit.wait(
      this.#planFor(input.runId, providerSessionId, recoveryControlRef, input, input.signal),
    )
    if (continuationInput !== undefined) {
      if (!runSupportsNativeContinuation(plan.capabilities)) {
        throw new Error('Provider does not support verified same-session continuation')
      }
      const started = await this.#start(input.runId, plan, limit, () =>
        continueRetainedNative(plan, continuationInput),
      )
      return { plan, ...started }
    }
    if (isUndispatched(input.retainedAdmission)) {
      const { handle } = await this.#start(input.runId, plan, limit, async () => ({
        handle: await this.#recoverHandle(plan, input, input.onRetainedAdmission),
      }))
      if (handle === null) return null
      if (handle !== undefined) return { plan, handle }
    }
    const controlRef = await limit.wait(
      this.#controlRefFor(input.runId, plan, suppliedControlRef, input.signal),
    )
    if (!controlRef) return null
    const held = await limit.wait(plan.reconnect(controlRef, input.signal))
    return held ? { plan, handle: held } : null
  }

  /** One attempt to start or find the run; the controls of the run wait for it, within `limit`. */
  async #start<Started extends { readonly handle: RetainedRunHandle | null | undefined }>(
    runId: string,
    plan: RetainedExecutionPlan,
    limit: DispatchLimit,
    attempt: () => Promise<Started>,
  ): Promise<Started> {
    const starting = limit.wait(Promise.resolve().then(attempt))
    const handle = starting.then((started) => started.handle ?? null)
    this.#state.rememberStartingHandle(runId, handle)
    try {
      const started = await starting
      if (started.handle) this.#state.rememberHandle(runId, plan, started.handle)
      return started
    } finally {
      this.#state.clearStartingHandle(runId, handle)
    }
  }

  async detachRun(
    input: {
      readonly runId: string
      readonly operationId: string
      readonly providerSessionId?: string
      readonly controlRef?: AgentExactRunControlRef
      readonly cursor?: string
      readonly signal?: AbortSignal
    } & RetainedExecutionRecoveryContext,
  ): Promise<ControlAcknowledgement> {
    assertRecoveryIdentity(input.retainedAdmission, input.providerSessionId, input.controlRef)
    const persistedControlRef = controlRefFromAdmission(input.retainedAdmission)
    const suppliedControlRef = input.controlRef ?? persistedControlRef
    const recoverySessionId = this.#recoverySessionId(input.providerSessionId, suppliedControlRef)
    if (
      this.#state.plan(input.runId) === undefined &&
      (input.retainedAdmission !== undefined || recoverySessionId !== undefined)
    ) {
      const plan = await this.#planFor(
        input.runId,
        recoverySessionId,
        suppliedControlRef,
        input,
        input.signal,
      )
      if (suppliedControlRef !== undefined) this.#state.validateControlRef(plan, suppliedControlRef)
    }
    this.#validateKnownControl(input.runId, input.providerSessionId, suppliedControlRef)
    if (this.#state.isDetached(input.runId)) {
      return { operationId: input.operationId, outcome: 'already-applied', detail: 'detached' }
    }
    const reader = this.#state.reader(input.runId)
    this.#state.markDetached(input.runId, true)
    reader?.abort(new DOMException('Braid detached from the retained run', 'AbortError'))
    return { operationId: input.operationId, outcome: 'accepted', detail: 'detached' }
  }

  async cancelRun(
    input: CancelRunInput & { readonly signal?: AbortSignal },
  ): Promise<ControlAcknowledgement> {
    this.#validateKnownControl(input.runId, input.providerSessionId, input.controlRef)
    if (this.#state.isCancellationRequested(input.runId)) {
      return {
        operationId: input.operationId,
        outcome: 'already-applied',
        detail: 'cancelled-before-start',
      }
    }
    if (this.#state.hasPrepared(input.runId)) {
      this.#state.markCancellationRequested(input.runId)
      this.#state.discardPrepared(input.runId)
      return {
        operationId: input.operationId,
        outcome: 'accepted',
        detail: 'cancelled-before-start',
      }
    }
    const retainedIntent =
      input.retainedAdmission?.phase === 'intent' ? input.retainedAdmission : undefined
    const active = this.#state.handle(input.runId)
    const starting = this.#state.startingHandle(input.runId)
    if (active === undefined && starting === undefined && retainedIntent !== undefined) {
      if (
        input.controlRef !== undefined ||
        (input.providerSessionId !== undefined &&
          input.providerSessionId !== retainedIntent.sessionId)
      ) {
        return {
          operationId: input.operationId,
          outcome: 'rejected',
          detail: 'retained-intent-control-mismatch',
        }
      }
      this.#state.markCancellationRequested(input.runId)
      return {
        operationId: input.operationId,
        outcome: 'accepted',
        detail: 'cancelled-before-start',
      }
    }
    const resolved = await this.#handleFor(
      input.runId,
      input.providerSessionId,
      input.controlRef,
      input.signal,
      input,
    )
    if (!resolved) {
      return {
        operationId: input.operationId,
        outcome: 'unknown',
        detail: 'Retained run was not found',
      }
    }
    const cancelSignal = resolved.wasStarting || input.signal?.aborted ? undefined : input.signal
    const result = await resolved.handle.cancel({
      operationId: input.operationId,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(cancelSignal === undefined ? {} : { signal: cancelSignal }),
    })
    if (result.status === 'conflict') {
      return { operationId: input.operationId, outcome: 'rejected', detail: result.effect }
    }
    if (result.status === 'unknown') {
      return { operationId: input.operationId, outcome: 'unknown', detail: result.effect }
    }
    let effect = result.effect
    if (effect === 'cancel_requested' || effect === 'unknown' || effect === 'not_live') {
      const reconciled = await this.#reconcileCancelled(
        resolved,
        input,
        effect === 'cancel_requested' ? CANCEL_STATUS_WAIT_MS : 0,
      )
      if (!reconciled) {
        return { operationId: input.operationId, outcome: 'unknown', detail: result.effect }
      }
      effect = 'cancelled'
    }
    if (effect !== 'cancelled') {
      return { operationId: input.operationId, outcome: 'unknown', detail: effect }
    }
    this.#state.reader(input.runId)?.abort(new DOMException('Retained run cancelled', 'AbortError'))
    this.#state.markDetached(input.runId, false)
    return {
      operationId: input.operationId,
      outcome: result.status === 'replayed' ? 'already-applied' : 'accepted',
      detail: effect,
    }
  }

  /**
   * Add guidance to the running execution and return only after the provider acknowledges it.
   * The runtime handle carries `steer` only when the run's own session implements it, so a
   * provider that stops advertising steering after admission is refused here, never guessed.
   */
  async steerRun(
    input: Parameters<NonNullable<ExecutionPort['steerRun']>>[0],
  ): Promise<ControlAcknowledgement> {
    const resolved = await this.#handleFor(
      input.runId,
      input.providerSessionId,
      input.controlRef,
      input.signal,
      input,
    )
    if (!resolved) {
      return {
        operationId: input.operationId,
        outcome: 'unknown',
        detail: 'Retained run was not found',
      }
    }
    if (resolved.handle.steer === undefined) {
      return { operationId: input.operationId, outcome: 'rejected', detail: 'STEER_UNSUPPORTED' }
    }
    const acknowledgement = await resolved.handle.steer(
      { operationId: input.operationId, message: input.text, interrupt: false },
      { ...(input.signal === undefined ? {} : { signal: input.signal }) },
    )
    if (
      acknowledgement.operationId !== input.operationId ||
      canonicalDigest(acknowledgement.run) !== canonicalDigest(resolved.handle.controlRef)
    ) {
      // An answer about another operation or run proves nothing about this steer.
      return {
        operationId: input.operationId,
        outcome: 'unknown',
        detail: 'STEER_ACKNOWLEDGEMENT_MISMATCH',
      }
    }
    return steerAcknowledgement(input.operationId, acknowledgement.status)
  }

  /**
   * Asked right after a run ends, while its plan is still held. A run this process never
   * planned has no list here, and none is guessed.
   */
  async runnerCommands(
    input: Parameters<NonNullable<ExecutionPort['runnerCommands']>>[0],
  ): Promise<readonly RunnerCommand[]> {
    const read = this.#state.plan(input.runId)?.runnerCommands
    return read === undefined ? [] : read(input.signal)
  }

  /** Rebuilds the session's plan from its last run's receipt, so it works after a restart. */
  async closeSession(
    input: Parameters<NonNullable<ExecutionPort['closeSession']>>[0],
  ): Promise<void> {
    const plan = await this.#planFor(
      input.runId,
      input.providerSessionId,
      input.controlRef,
      input,
      input.signal,
    )
    await plan.closeSession?.(input.controlRef, input.signal)
  }

  async status(
    input: {
      readonly runId: string
      readonly providerSessionId?: string
      readonly controlRef?: AgentExactRunControlRef
      readonly signal?: AbortSignal
      readonly statusOnly?: boolean
    } & RetainedExecutionRecoveryContext,
  ): Promise<ProviderRunSnapshot | null> {
    const continuation = continuationToRecover(
      input.runId,
      input,
      input.controlRef ?? controlRefFromAdmission(input.retainedAdmission),
      input.signal ?? new AbortController().signal,
    )
    if (continuation !== undefined) {
      return {
        runId: input.runId,
        status: 'reconnecting',
        sessionId: continuation.nativeContextBoundaryProof.sessionId,
      }
    }
    const resolved = await this.#handleFor(
      input.runId,
      input.providerSessionId,
      input.controlRef,
      input.signal,
      input,
    )
    if (!resolved) return this.#undispatchedTurn(input)
    const snapshot = await resolved.handle.status({
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    const snapshotControlRef = this.#state.validateControlRef(resolved.plan, snapshot.controlRef)
    this.#state.assertSameControlRef(resolved.handle.controlRef, snapshotControlRef)
    const status = resolved.plan.projectStatus({
      status: snapshot.status,
      detached: this.#state.isDetached(input.runId),
    })
    const base: ProviderRunSnapshot = {
      runId: input.runId,
      status,
      sessionId: resolved.handle.controlRef.sessionId,
    }
    if (!resolved.plan.isTerminalStatus(status) || input.statusOnly === true) return base
    if (status === 'cancelled' || status === 'expired') return base
    try {
      const projected = resolved.plan.projectResult(await resolved.handle.result())
      return {
        ...base,
        finalText: projected.text,
        usage: projected.usage,
        ...(projected.error === undefined ? {} : { error: projected.error }),
      }
    } catch (error) {
      return {
        ...base,
        error: error instanceof Error ? error.message : 'Retained result unavailable',
      }
    }
  }

  /** The provider holds no run for a turn that recovery will send: it waits for that, not lost. */
  #undispatchedTurn(
    input: { readonly runId: string } & RetainedExecutionRecoveryContext,
  ): ProviderRunSnapshot | null {
    const admission = input.retainedAdmission
    if (
      input.receipt === undefined ||
      input.withdrawn === true ||
      !isUndispatched(admission) ||
      this.#state.isCancellationRequested(input.runId) ||
      this.#state.plan(input.runId)?.resumesUndispatchedTurn !== true
    )
      return null
    return { runId: input.runId, status: 'reconnecting', sessionId: admission.sessionId }
  }

  async respondInteraction(input: {
    readonly command: InteractionResponseCommand
    readonly signal?: AbortSignal
    readonly recovery?: RetainedExecutionRecoveryContext
  }): Promise<ControlAcknowledgement> {
    const { binding } = input.command
    const resolved = await this.#handleFor(
      binding.runId,
      binding.sessionId,
      undefined,
      input.signal,
      input.recovery,
    )
    if (!resolved) {
      return {
        operationId: input.command.operationId,
        outcome: 'unknown',
        detail: 'INTERACTION_RESPONSE_RUN_UNKNOWN',
      }
    }
    const exact = resolved.handle.controlRef
    if (
      binding.environmentId !== exact.environmentId ||
      binding.sessionId !== exact.sessionId ||
      binding.executionId !== exact.executionId
    ) {
      return {
        operationId: input.command.operationId,
        outcome: 'rejected',
        detail: 'INTERACTION_BINDING_MISMATCH',
      }
    }
    const acknowledgement = await resolved.handle.respondToInteraction(input.command, {
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    if (
      acknowledgement.operationId !== input.command.operationId ||
      acknowledgement.commandDigest !== input.command.commandDigest ||
      canonicalDigest(acknowledgement.binding) !== canonicalDigest(input.command.binding)
    ) {
      return {
        operationId: input.command.operationId,
        outcome: 'rejected',
        detail: 'INTERACTION_ACKNOWLEDGEMENT_MISMATCH',
      }
    }
    return interactionAcknowledgement(input.command.operationId, acknowledgement.status)
  }

  async nativeBoundary(input: Parameters<NonNullable<ExecutionPort['nativeBoundary']>>[0]) {
    const resolved = await this.#handleFor(
      input.runId,
      input.sessionId,
      input.controlRef,
      input.signal,
      input,
    )
    if (!resolved) return null
    return resolved.handle.contextBoundary({
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
  }

  async #handleFor(
    runId: string,
    providerSessionId: string | undefined,
    supplied: AgentExactRunControlRef | undefined,
    signal: AbortSignal | undefined,
    recovery?: RetainedExecutionRecoveryContext & {
      readonly onRetainedAdmission?: RetainedRunAdmissionRecorder
    },
  ): Promise<ResolvedRetainedHandle | null> {
    assertRecoveryIdentity(recovery?.retainedAdmission, providerSessionId, supplied)
    const persistedControlRef = controlRefFromAdmission(recovery?.retainedAdmission)
    const suppliedControlRef = supplied ?? persistedControlRef
    const active = this.#state.handle(runId)
    const activePlan = this.#state.plan(runId)
    const starting = this.#state.startingHandle(runId)
    if (active !== undefined || starting !== undefined) {
      if (activePlan === undefined) throw new Error('Retained run state is incomplete')
      this.#state.assertProviderSession(activePlan, providerSessionId)
      const handle = active ?? (await starting?.catch(() => null))
      // Nothing started, or its answer was lost: the provider says whether it holds the run.
      if (handle === null || handle === undefined)
        return this.#handleFor(runId, providerSessionId, supplied, signal, recovery)
      if (providerSessionId !== undefined && handle.controlRef.sessionId !== providerSessionId) {
        throw new Error('retained provider session conflicts with the active run')
      }
      if (suppliedControlRef !== undefined) {
        const exact = this.#state.validateControlRef(activePlan, suppliedControlRef)
        this.#state.assertSameControlRef(handle.controlRef, exact)
      }
      return { handle, plan: activePlan, wasStarting: starting !== undefined }
    }
    if (activePlan !== undefined) {
      if (this.#state.isCancellationRequested(runId)) return null
    }
    const recoverySessionId = this.#recoverySessionId(providerSessionId, suppliedControlRef)
    const plan = await this.#planFor(runId, recoverySessionId, suppliedControlRef, recovery, signal)
    const recovered = await this.#recoverHandle(plan, recovery, recovery?.onRetainedAdmission)
    if (recovered !== undefined) {
      if (recovered === null) return null
      assertRecoveredControlRef(this.#state, plan, suppliedControlRef, recovered)
      this.#state.rememberHandle(runId, plan, recovered)
      return { handle: recovered, plan, wasStarting: false }
    }
    const controlRef = await this.#controlRefFor(runId, plan, suppliedControlRef, signal)
    if (!controlRef) return null
    const handle = await plan.reconnect(controlRef, signal)
    if (handle) this.#state.rememberHandle(runId, plan, handle)
    return handle === null ? null : { handle, plan, wasStarting: false }
  }

  async #reconcileCancelled(
    resolved: ResolvedRetainedHandle,
    input: CancelRunInput & { readonly signal?: AbortSignal },
    waitMs: number,
  ): Promise<boolean> {
    try {
      const signal = resolved.wasStarting || input.signal?.aborted ? undefined : input.signal
      const snapshot = await resolved.handle.status({
        ...(waitMs === 0 ? {} : { waitMs }),
        ...(signal === undefined ? {} : { signal }),
      })
      const exact = this.#state.validateControlRef(resolved.plan, snapshot.controlRef)
      this.#state.assertSameControlRef(resolved.handle.controlRef, exact)
      return snapshot.status === 'cancelled'
    } catch {
      return false
    }
  }

  async #controlRefFor(
    runId: string,
    plan: RetainedExecutionPlan,
    supplied: AgentExactRunControlRef | undefined,
    signal: AbortSignal | undefined,
  ): Promise<AgentExactRunControlRef | null> {
    if (supplied !== undefined) return this.#state.validateControlRef(plan, supplied)
    const discovered = await plan.discover(runId, signal)
    if (discovered === null) return null
    return this.#state.validateControlRef(plan, discovered)
  }

  async #planFor(
    runId: string,
    providerSessionId?: string,
    controlRef?: AgentExactRunControlRef,
    recovery?: RetainedExecutionRecoveryContext,
    signal?: AbortSignal,
  ): Promise<RetainedExecutionPlan> {
    const cached = this.#state.plan(runId)
    if (cached !== undefined && !planNeedsRecoveryRefresh(cached, controlRef, recovery)) {
      this.#state.assertProviderSession(cached, providerSessionId)
      return cached
    }
    const plan = await this.#driver.recover({
      runId,
      ...(providerSessionId === undefined ? {} : { providerSessionId }),
      ...(controlRef === undefined ? {} : { controlRef }),
      ...(signal === undefined ? {} : { signal }),
      ...(recovery ?? {}),
    })
    this.#state.assertProviderSession(plan, providerSessionId)
    this.#state.rememberPlan(runId, plan)
    return plan
  }

  async #recoverHandle(
    plan: RetainedExecutionPlan,
    recovery:
      | (RetainedExecutionRecoveryContext & {
          readonly onRetainedAdmission?: RetainedRunAdmissionRecorder
        })
      | undefined,
    onRetainedAdmission: RetainedRunAdmissionRecorder | undefined,
  ): Promise<RetainedRunHandle | null | undefined> {
    const admission = recovery?.retainedAdmission
    if (
      admission === undefined ||
      plan.recover === undefined ||
      admission.phase === 'dispatched' ||
      admission.phase === 'interactive_intent' ||
      admission.phase === 'interactive_environment' ||
      admission.phase === 'interactive_started'
    ) {
      return undefined
    }
    const recovered = await plan.recover({
      ...recovery,
      admission,
      ...(onRetainedAdmission === undefined ? {} : { onRetainedAdmission }),
    })
    return admission.phase === 'environment' && recovered === null ? undefined : recovered
  }

  #recoverySessionId(
    providerSessionId: string | undefined,
    controlRef: AgentExactRunControlRef | undefined,
  ): string | undefined {
    if (
      providerSessionId !== undefined &&
      controlRef !== undefined &&
      providerSessionId !== controlRef.sessionId
    ) {
      throw new Error('retained provider session conflicts with the exact run reference')
    }
    return controlRef?.sessionId ?? providerSessionId
  }

  #validateKnownControl(
    runId: string,
    providerSessionId: string | undefined,
    controlRef: AgentExactRunControlRef | undefined,
  ): void {
    const plan = this.#state.plan(runId)
    if (plan === undefined) return
    this.#state.assertProviderSession(plan, providerSessionId)
    const active = this.#state.handle(runId)
    if (
      providerSessionId !== undefined &&
      active !== undefined &&
      active.controlRef.sessionId !== providerSessionId
    ) {
      throw new Error('retained provider session conflicts with the active run')
    }
    if (controlRef === undefined) return
    const exact = this.#state.validateControlRef(plan, controlRef)
    if (active !== undefined) this.#state.assertSameControlRef(active.controlRef, exact)
  }
}

/**
 * The native continuation to ask for again: a run that has neither a provider run nor an admission
 * of its own. A receipt can carry a boundary proof while the message itself went as an ordinary
 * turn; that turn recorded its admission, and only that admission finds or resends it. Asking for a
 * continuation instead would be a second request, which the provider refuses while the first runs.
 */
function continuationToRecover(
  runId: string,
  recovery: RetainedExecutionRecoveryContext,
  controlRef: AgentExactRunControlRef | undefined,
  signal: AbortSignal,
): ReturnType<typeof nativeContinuationInputFromRecovery> {
  if (controlRef !== undefined || recovery.retainedAdmission !== undefined) return undefined
  return nativeContinuationInputFromRecovery(runId, recovery, signal)
}

/** Braid recorded that it was about to send the message, and no run of the provider's. */
function isUndispatched(
  admission: RetainedRunAdmissionRecord | undefined,
): admission is Extract<RetainedRunAdmissionRecord, { readonly phase: 'intent' | 'environment' }> {
  return admission?.phase === 'intent' || admission?.phase === 'environment'
}

function controlRefFromAdmission(
  admission: RetainedRunAdmissionRecord | undefined,
): AgentExactRunControlRef | undefined {
  return admission?.phase === 'dispatched' ? admission.controlRef : undefined
}

function assertRecoveryIdentity(
  admission: RetainedRunAdmissionRecord | undefined,
  providerSessionId: string | undefined,
  supplied: AgentExactRunControlRef | undefined,
): void {
  if (admission === undefined) return
  const persistedSessionId = admissionSessionId(admission)
  if (providerSessionId !== undefined && providerSessionId !== persistedSessionId) {
    throw new Error('retained provider session conflicts with the persisted admission')
  }
  if (admission.phase !== 'dispatched') {
    if (supplied !== undefined) {
      throw new Error('retained control reference conflicts with the pre-dispatch admission')
    }
    return
  }
  if (
    supplied !== undefined &&
    canonicalDigest(supplied) !== canonicalDigest(admission.controlRef)
  ) {
    throw new Error('retained control reference conflicts with the persisted run')
  }
}

function admissionSessionId(admission: RetainedRunAdmissionRecord): string {
  switch (admission.phase) {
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
  }
}

function environmentIdFromRecovery(
  admission: RetainedRunAdmissionRecord | undefined,
): string | undefined {
  if (admission?.phase === 'environment') return admission.environmentId
  if (admission?.phase === 'dispatched') return admission.controlRef.environmentId
  return undefined
}

function planNeedsRecoveryRefresh(
  plan: RetainedExecutionPlan,
  controlRef: AgentExactRunControlRef | undefined,
  recovery: RetainedExecutionRecoveryContext | undefined,
): boolean {
  const admission = recovery?.retainedAdmission
  if (
    admission !== undefined &&
    admission.phase !== 'dispatched' &&
    admission.phase !== 'interactive_intent' &&
    admission.phase !== 'interactive_environment' &&
    admission.phase !== 'interactive_started' &&
    plan.recover === undefined
  ) {
    return true
  }
  const environmentId =
    controlRef?.environmentId ?? environmentIdFromRecovery(recovery?.retainedAdmission)
  return environmentId !== undefined && plan.environmentId !== environmentId
}

function assertRecoveredControlRef(
  state: RetainedExecutionState,
  plan: RetainedExecutionPlan,
  supplied: AgentExactRunControlRef | undefined,
  recovered: RetainedRunHandle,
): void {
  if (supplied === undefined) return
  const exact = state.validateControlRef(plan, supplied)
  state.assertSameControlRef(recovered.controlRef, exact)
}

function interactionAcknowledgement(
  operationId: string,
  status: InteractionAcknowledgementStatus,
): ControlAcknowledgement {
  switch (status) {
    case 'accepted':
      return { operationId, outcome: 'accepted', detail: 'INTERACTION_RESPONSE_ACCEPTED' }
    case 'already_resolved_same':
      return { operationId, outcome: 'already-applied', detail: 'INTERACTION_RESPONSE_REPLAYED' }
    case 'already_resolved_different':
    case 'binding_mismatch':
    case 'cancelled':
    case 'expired':
    case 'invalid_response':
      return { operationId, outcome: 'rejected', detail: `INTERACTION_${status.toUpperCase()}` }
    case 'transport_failure':
    case 'unknown_interaction':
    case 'unknown_run':
      return { operationId, outcome: 'unknown', detail: `INTERACTION_${status.toUpperCase()}` }
  }
}

/** Queued means the native session accepted the input; its later output shows the use. */
function steerAcknowledgement(
  operationId: string,
  status: AgentRunSteerAcknowledgement['status'],
): ControlAcknowledgement {
  switch (status) {
    case 'queued':
      return { operationId, outcome: 'accepted', detail: 'STEER_QUEUED' }
    case 'replayed':
      return { operationId, outcome: 'already-applied', detail: 'STEER_REPLAYED' }
    case 'not_live':
      return { operationId, outcome: 'rejected', detail: STEER_NOT_LIVE }
    case 'unsupported':
    case 'conflict':
      return { operationId, outcome: 'rejected', detail: `STEER_${status.toUpperCase()}` }
    case 'unknown':
      return { operationId, outcome: 'unknown', detail: 'STEER_UNKNOWN' }
  }
}
