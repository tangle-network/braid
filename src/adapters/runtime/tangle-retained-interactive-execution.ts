import type {
  AgentExactRunControlRef,
  AgentProfile,
  AgentWorkspaceBranchingProvider,
  ConfidentialAttestationVerifier,
} from '@tangle-network/agent-interface'
import {
  agentInteractiveSessionPromptRequestDigest,
  agentInteractiveSessionStopRequestDigest,
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import type {
  RetainedInteractiveAdmission,
  RetainedInteractiveRunHandle,
} from '@tangle-network/agent-runtime/kernel'
import {
  claimRetainedInteractiveControl,
  reconnectRetainedInteractiveRun,
  recoverRetainedInteractiveRun,
  startRetainedInteractiveRun,
} from '@tangle-network/agent-runtime/kernel'
import { canonicalDigest } from '../../domain/canonical.js'
import type { RuntimeEventEnvelope } from '../../domain/runtime-events.js'
import type {
  CancelRunInput,
  ControlAcknowledgement,
  ExecuteTurnInput,
  ExecutionAdmission,
  ExecutionPort,
  ProviderRunSnapshot,
  RunCapabilities,
} from '../../ports/execution.js'
import { canonicalAgentProfileDigestHex } from '../agent-interface/profile-runtime.js'
import type {
  DetachedReadFrom,
  NativeInteractiveRunOutcome,
} from '../../ports/native-interactive-execution.js'
import { withinDispatchLimit } from './dispatch-limit.js'
import { messageToSendAgain } from './message-to-send-again.js'
import type {
  NativeInteractiveRunBroker,
  NativeInteractiveRunLease,
} from './native-interactive-run-broker.js'
import { safeExecutionId } from './production-backend-common.js'
import { retainedExecutionKey } from './retained-execution-state.js'
import {
  assertExactControl,
  assertInteractiveAdmissionMatchesInput,
  assertInteractiveProvider,
  assertStartedAdmissionMatchesInput,
  interactiveAdmissionOrUndefined,
  interactiveEnvironment,
  interactiveIdempotencyKey,
  interactiveMaterializationReceipt,
  interactiveRunCapabilities,
  type PreparedTerminalConnection,
  requireAdmissionRecorder,
  requireInteractiveAdmission,
  requireRecoveryReceipt,
  startRequestToRepeat,
  type TangleInteractiveRecoveryInput,
  withInteractiveKeys,
} from './tangle-retained-interactive-contract.js'
import {
  DETACHED_READ_CLOSE_MS,
  DetachedRunReads,
} from './tangle-retained-interactive-detached-read.js'
import { bounded, InteractiveSessionObserver } from './tangle-retained-interactive-observer.js'
import {
  type InteractiveReplayPoint,
  interactiveStatus,
  interactiveStatusDetail,
  observedEnvelope,
  observerUnavailableEnvelope,
  partialInteractiveStatus,
  type ProviderExitOutcome,
  replayPoint,
  stoppedSessionUsage,
  terminalEnvelope,
  terminalOutcome,
} from './tangle-retained-interactive-projection.js'

export interface TangleRetainedInteractiveExecutionOptions {
  readonly resolve: (input: ExecuteTurnInput) => Promise<PreparedTerminalConnection>
  readonly recover?: (input: ExecuteTurnInput) => Promise<PreparedTerminalConnection>
  readonly broker: InteractiveBroker
  readonly holderId?: string
  readonly workspaceBranchingProvider?: AgentWorkspaceBranchingProvider
  readonly confidentialAttestationVerifier?: ConfidentialAttestationVerifier
  /** Runtime observer-journal root; each run appends `<journalRoot>/<sessionId>/observer.jsonl`. */
  readonly journalRoot?: string
  /** How often a quiet follow proves its process alive; defaults to INTERACTIVE_LIVENESS_MS. */
  readonly livenessMs?: number
}

/** The rendezvous with the terminal's user; a broker may also carry a detached run's reader. */
type InteractiveBroker = Pick<NativeInteractiveRunBroker, 'open' | 'settle'> &
  Partial<Pick<NativeInteractiveRunBroker, 'offerDetachedReader'>>

interface PreparedInteractiveConnection {
  readonly key: string
  readonly prepared: PreparedTerminalConnection
}

type CloseSessionInput = Parameters<NonNullable<ExecutionPort['closeSession']>>[0]

type TerminalRunOutcome =
  | Exclude<NativeInteractiveRunOutcome, { readonly kind: 'detached' }>
  | ProviderExitOutcome

function terminalRunOutcome(outcome: NativeInteractiveRunOutcome): TerminalRunOutcome | undefined {
  return outcome.kind === 'detached' ? undefined : outcome
}

/** Runs one exact coding-agent TUI, in a Sandbox or on a CLI Bridge, through Runtime's APIs. */
export const PROVIDER_EXIT_WAIT_MS = 15_000
export const PROVIDER_EXIT_POLL_MS = 500
export const PROVIDER_EXIT_HOLD_MS = 3_000
/**
 * A runner at its prompt sends nothing until its user types, and the application reads 45 s
 * without an event as a lost stream. A quiet follow therefore reads the process status at this
 * interval and says so. A read may take as long as the interval. One that fails or takes longer
 * says nothing, and the read after it still answers inside the 45 s bound; after two, the
 * application's own bound decides.
 */
export const INTERACTIVE_LIVENESS_MS = 10_000

/** One follow of a run: how a later follow ends it, and when it has let go of the run. */
interface InteractiveFollow {
  readonly replaced: AbortController
  readonly closed: Promise<void>
}

export class TangleRetainedInteractiveExecutionPort implements ExecutionPort {
  readonly admissionMode = 'async' as const
  readonly #resolve: TangleRetainedInteractiveExecutionOptions['resolve']
  readonly #recover: TangleRetainedInteractiveExecutionOptions['recover']
  readonly #broker: InteractiveBroker
  readonly #holderId: string
  readonly #journalRoot: string | undefined
  readonly #prepared = new Map<string, PreparedInteractiveConnection>()
  readonly #providers = new Map<string, PreparedTerminalConnection['provider']>()
  /** Runs whose runner is a process of the provider's host, not of the environment. */
  readonly #hostRunners = new Set<string>()
  readonly #starting = new Map<string, Promise<RetainedInteractiveRunHandle>>()
  readonly #handles = new Map<string, RetainedInteractiveRunHandle>()
  readonly #activeRuns = new Set<string>()
  readonly #detachRequested = new Set<string>()
  readonly #cancelledRuns = new Set<string>()
  /** The reader beside each terminal session this process follows. */
  readonly #observers = new Map<string, InteractiveSessionObserver>()
  /** The follow that currently holds each run's terminal rendezvous. */
  readonly #follows = new Map<string, InteractiveFollow>()
  /** The read of each detached run's stream, and the offer that lets one start. */
  readonly #detachedReads = new DetachedRunReads()
  readonly #detachedOffers = new Map<string, () => void>()
  readonly #livenessMs: number
  readonly workspaceBranchingProvider?: AgentWorkspaceBranchingProvider
  readonly confidentialAttestationVerifier?: ConfidentialAttestationVerifier

  constructor(options: TangleRetainedInteractiveExecutionOptions) {
    this.#resolve = options.resolve
    this.#recover = options.recover
    this.#broker = options.broker
    this.#holderId = options.holderId ?? 'braid'
    this.#journalRoot = options.journalRoot
    this.#livenessMs = options.livenessMs ?? INTERACTIVE_LIVENESS_MS
    if (options.workspaceBranchingProvider !== undefined)
      this.workspaceBranchingProvider = options.workspaceBranchingProvider
    if (options.confidentialAttestationVerifier !== undefined)
      this.confidentialAttestationVerifier = options.confidentialAttestationVerifier
  }

  capabilities = (input: ExecuteTurnInput): RunCapabilities | Promise<RunCapabilities> =>
    this.#prepare(input).then((prepared) => interactiveRunCapabilities(prepared))

  async admit(input: ExecuteTurnInput): Promise<ExecutionAdmission> {
    const prepared = await this.#prepare(input)
    const capabilities = interactiveRunCapabilities(prepared)
    const materializationReceipt = interactiveMaterializationReceipt(prepared)
    return {
      capabilities,
      provider: prepared.provider.name,
      materializationReceipt,
      profileDigest: canonicalAgentProfileDigestHex(input.profile),
      capabilitiesDigest: canonicalDigest(capabilities),
      materializationDigest: canonicalDigest(materializationReceipt),
    }
  }

  async *streamTurn(input: ExecuteTurnInput): AsyncIterable<RuntimeEventEnvelope> {
    if (this.#cancelledRuns.has(input.runId)) return
    const prepared = await this.#prepare(input)
    if (this.#cancelledRuns.has(input.runId)) return
    yield* this.#session(input.runId, input.signal, async (lease) => {
      const handle = this.#handles.get(input.runId) ?? (await this.#startOnce(prepared, input))
      this.#rememberHandle(input.runId, handle)
      lease.publish(handle)
      if (this.#detachRequested.has(input.runId)) this.#settleDetached(input.runId)
      return { handle, prepared, replay: { sequence: 0, final: false } }
    })
  }

  async *reconnect(input: TangleInteractiveRecoveryInput): AsyncIterable<RuntimeEventEnvelope> {
    const admission = requireInteractiveAdmission(input.retainedAdmission)
    assertInteractiveAdmissionMatchesInput(admission, input)
    const prepared = await withinDispatchLimit(input, (own) =>
      this.#resolveRecovery({ ...input, ...own }, admission),
    )
    assertInteractiveProvider(prepared)
    this.#rememberProvider(input.runId, prepared)
    yield* this.#session(input.runId, input.signal, async (lease) => {
      const handle = await withinDispatchLimit(input, (own) =>
        this.#recoverHandle(prepared, { ...input, ...own }, admission),
      )
      if (handle === null) return { handle: null }
      this.#rememberHandle(input.runId, handle)
      this.#detachRequested.delete(input.runId)
      lease.publish(handle)
      return { handle, prepared, replay: replayPoint(input, input.runId, handle) }
    })
  }

  async status(input: TangleInteractiveRecoveryInput): Promise<ProviderRunSnapshot | null> {
    const partial = interactiveAdmissionOrUndefined(input.retainedAdmission)
    if (partial !== undefined) assertInteractiveAdmissionMatchesInput(partial, input)
    if (
      this.#handles.get(input.runId) === undefined &&
      partial !== undefined &&
      partial.phase !== 'interactive_started'
    ) {
      return partialInteractiveStatus(input.runId, partial)
    }
    const handle = await this.#handleFor(input)
    if (handle === null) return null
    const status = await handle.status({
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    const mapped = interactiveStatus(
      status,
      this.#detachRequested.has(input.runId),
      this.#observers.get(input.runId)?.attention === 'waiting',
    )
    let usage: ReturnType<typeof stoppedSessionUsage>
    if (status.state === 'exited') {
      // A caller settles the run from this answer, and the environment is released after that.
      // Where no follow of this process reads the session, its usage is read here or never.
      if (!this.#observers.has(input.runId)) {
        const reader = this.#usageReader(input.runId, handle)
        await reader?.settle()
        usage = stoppedSessionUsage(reader?.usage)
      }
      this.#forgetHandle(input.runId)
    }
    return {
      runId: input.runId,
      status: mapped,
      sessionId: handle.ref.run.sessionId,
      ...(usage === undefined ? {} : { usage }),
      ...(status.state === 'unknown' ? { error: status.message, detail: status.message } : {}),
      ...(status.state === 'exited' ? { detail: interactiveStatusDetail(status) } : {}),
    }
  }

  /**
   * Releases the environment Braid created for a terminal session that gets no more turns: its
   * run ended, or its conversation is gone. The follow or the stop that ends a run releases it
   * there; this is for a run that ended where neither could, such as one found ended when Braid
   * started. A session this process still follows or starts is left to that path.
   */
  async closeSession(input: CloseSessionInput): Promise<void> {
    if (this.#follows.has(input.runId) || this.#starting.has(input.runId)) return
    const admission = interactiveAdmissionOrUndefined(input.retainedAdmission)
    if (admission === undefined) return
    if (!this.#providers.has(input.runId)) {
      const prepared = await this.#resolveRecovery(input, admission)
      this.#rememberProvider(input.runId, prepared)
    }
    try {
      await this.#releaseRetainedEnvironment(
        input.runId,
        input.controlRef.environmentId,
        input.signal,
      )
    } finally {
      this.#forgetHandle(input.runId)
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
    } & TangleInteractiveRecoveryInput,
  ): Promise<ControlAcknowledgement> {
    const admission = interactiveAdmissionOrUndefined(input.retainedAdmission)
    if (admission !== undefined) assertInteractiveAdmissionMatchesInput(admission, input)
    let handle = this.#handles.get(input.runId)
    if (
      handle === undefined &&
      !this.#prepared.has(input.runId) &&
      !this.#starting.has(input.runId) &&
      admission !== undefined &&
      admission.phase !== 'interactive_started'
    ) {
      this.#detachRequested.add(input.runId)
      return { operationId: input.operationId, outcome: 'accepted', detail: 'detached' }
    }
    if (handle === undefined && !this.#prepared.has(input.runId)) {
      handle = (await this.#handleFor(input)) ?? undefined
    } else if (handle === undefined && this.#starting.has(input.runId)) {
      handle = (await this.#handleFor(input)) ?? undefined
    }
    this.#assertControl(input.runId, input.providerSessionId, input.controlRef, handle?.ref.run)
    if (this.#detachRequested.has(input.runId)) {
      return { operationId: input.operationId, outcome: 'already-applied', detail: 'detached' }
    }
    this.#detachRequested.add(input.runId)
    this.#settleDetached(input.runId)
    return { operationId: input.operationId, outcome: 'accepted', detail: 'detached' }
  }

  async cancelRun(
    input: CancelRunInput & { readonly signal?: AbortSignal },
  ): Promise<ControlAcknowledgement> {
    await this.#detachedReads.end(input.runId)
    if (this.#cancelledRuns.has(input.runId) && !this.#activeRuns.has(input.runId)) {
      return { operationId: input.operationId, outcome: 'already-applied', detail: 'cancelled' }
    }
    const startInFlight = this.#starting.has(input.runId)
    const controlSignal = startInFlight || input.signal?.aborted ? undefined : input.signal
    const { signal: _foregroundSignal, ...recoveryInputBase } = input
    const recoveryInput = {
      ...recoveryInputBase,
      ...(controlSignal === undefined ? {} : { signal: controlSignal }),
    }
    let handle = this.#handles.get(input.runId)
    const admissionPhase = input.retainedAdmission?.phase
    const interactiveIntent =
      input.retainedAdmission?.phase === 'interactive_intent' ? input.retainedAdmission : undefined
    const beforeStart =
      handle === undefined &&
      !this.#starting.has(input.runId) &&
      input.controlRef === undefined &&
      (interactiveIntent !== undefined ||
        (this.#prepared.has(input.runId) &&
          input.providerSessionId === undefined &&
          admissionPhase !== 'interactive_started'))
    if (beforeStart && interactiveIntent !== undefined) {
      if (
        input.providerSessionId !== undefined &&
        input.providerSessionId !== interactiveIntent.sessionId
      ) {
        return {
          operationId: input.operationId,
          outcome: 'rejected',
          detail: 'interactive-intent-provider-session-mismatch',
        }
      }
    }
    if (beforeStart) return this.#acceptBeforeStart(input.operationId, input.runId)
    const recorded = input.controlRef?.environmentId
    if (handle === undefined) {
      const starting = this.#starting.has(input.runId)
      if (starting) this.#cancelledRuns.add(input.runId)
      try {
        handle = (await this.#handleFor(recoveryInput)) ?? undefined
      } catch {
        if (!starting) {
          const released = await this.#stopByRelease(recoveryInput, recorded, controlSignal)
          if (released !== undefined) return released
        }
        return {
          operationId: input.operationId,
          outcome: 'unknown',
          detail: starting ? 'interactive-start-could-not-be-cancelled' : 'interactive-run-missing',
        }
      }
    }
    if (handle === undefined) {
      const released = await this.#stopByRelease(recoveryInput, recorded, controlSignal)
      if (released !== undefined) return released
      return {
        operationId: input.operationId,
        outcome: 'unknown',
        detail: 'interactive-run-missing',
      }
    }
    this.#assertControl(input.runId, input.providerSessionId, input.controlRef)
    const held = handle
    const environmentId = held.ref.run.environmentId
    const stop = async () => {
      const control = await claimRetainedInteractiveControl({
        handle: held,
        holderId: this.#holderId,
        ...(this.#journalRoot === undefined ? {} : { delegation: 'accept' as const }),
        ...(controlSignal === undefined ? {} : { signal: controlSignal }),
      })
      const material = { operationId: input.operationId, ref: held.ref, control }
      return held.stop({
        ...material,
        requestDigest: agentInteractiveSessionStopRequestDigest(material),
      })
    }
    let acknowledgement: Awaited<ReturnType<typeof stop>>
    try {
      acknowledgement = await stop()
    } catch (error) {
      const released = await this.#stopByRelease(recoveryInput, environmentId, controlSignal, held)
      if (released !== undefined) return released
      throw error
    }
    if (acknowledgement.status === 'unknown') {
      const released = await this.#stopByRelease(recoveryInput, environmentId, controlSignal, held)
      if (released !== undefined) return released
    }
    if (acknowledgement.status === 'accepted' || acknowledgement.status === 'replayed') {
      this.#cancelledRuns.add(input.runId)
      // Wait for the provider's own exit report while the session still exists,
      // and hold the terminal state briefly, so stop observers can read the
      // exact exited identity.
      await this.#awaitProviderExit(handle, controlSignal)
      // The observer stream and the session's usage live in the environment released next. A
      // stop from a process that does not follow the run has no reader of its own, so it reads
      // the usage once, without the stream.
      const reader = this.#observers.get(input.runId) ?? this.#usageReader(input.runId, handle)
      await reader?.settle()
      const usage = stoppedSessionUsage(reader?.usage)
      const released = await this.#releaseRetainedEnvironment(
        input.runId,
        handle.ref.run.environmentId,
        controlSignal?.aborted === true ? undefined : controlSignal,
      )
      if (!released) {
        this.#cancelledRuns.delete(input.runId)
        return {
          operationId: input.operationId,
          outcome: 'unknown',
          detail: 'DESTROY_UNCONFIRMED',
        }
      }
      this.#settleCancelled(input.runId)
      this.#forgetHandle(input.runId)
      return {
        operationId: input.operationId,
        outcome: acknowledgement.status === 'replayed' ? 'already-applied' : 'accepted',
        detail: acknowledgement.effect,
        ...(usage === undefined ? {} : { usage }),
      }
    }
    return {
      operationId: input.operationId,
      outcome:
        acknowledgement.status === 'conflict'
          ? 'rejected'
          : acknowledgement.status === 'unknown'
            ? 'unknown'
            : 'rejected',
      detail: acknowledgement.effect,
    }
  }

  /**
   * Ends a run whose session cannot be reached, or does not confirm a stop, by releasing the
   * environment Braid created for it: with the environment gone so is the runner, which is the
   * stop its user asked for, and nothing is left for that user to pay for. The usage is read
   * first where the session still answers. Nothing is released where the runner is a process of
   * the provider's host, or once the stop's own deadline has passed. Undefined means the run
   * could not be ended this way, and the stop stays unconfirmed.
   */
  async #stopByRelease(
    input: TangleInteractiveRecoveryInput & { readonly operationId: string },
    environmentId: string | undefined,
    signal: AbortSignal | undefined,
    handle?: RetainedInteractiveRunHandle,
  ): Promise<ControlAcknowledgement | undefined> {
    if (environmentId === undefined || signal?.aborted === true) return undefined
    if (!this.#providers.has(input.runId)) {
      const admission = interactiveAdmissionOrUndefined(input.retainedAdmission)
      if (admission === undefined) return undefined
      try {
        this.#rememberProvider(input.runId, await this.#resolveRecovery(input, admission))
      } catch {
        return undefined
      }
    }
    if (this.#hostRunners.has(input.runId)) return undefined
    this.#cancelledRuns.add(input.runId)
    const reader =
      this.#observers.get(input.runId) ??
      (handle === undefined ? undefined : this.#usageReader(input.runId, handle))
    await reader?.settle()
    const usage = stoppedSessionUsage(reader?.usage)
    if (!(await this.#releaseRetainedEnvironment(input.runId, environmentId, signal))) {
      this.#cancelledRuns.delete(input.runId)
      return undefined
    }
    this.#settleCancelled(input.runId)
    this.#forgetHandle(input.runId)
    return {
      operationId: input.operationId,
      outcome: 'accepted',
      detail: 'The session did not confirm the stop; its environment was released',
      ...(usage === undefined ? {} : { usage }),
    }
  }

  /** Records the provider a run uses, and whether its runner outlives the environment. */
  #rememberProvider(runId: string, prepared: PreparedTerminalConnection): void {
    this.#providers.set(runId, prepared.provider)
    if (prepared.runnerOutlivesEnvironment === true) this.#hostRunners.add(runId)
    else this.#hostRunners.delete(runId)
  }

  /** Reads a session's usage for a stop that no follow of this process observes. */
  #usageReader(
    runId: string,
    handle: RetainedInteractiveRunHandle,
  ): InteractiveSessionObserver | undefined {
    const provider = this.#providers.get(runId)
    if (provider === undefined) return undefined
    return new InteractiveSessionObserver({
      runId,
      provider,
      ref: handle.ref,
      exited: async () => true,
    })
  }

  /**
   * Bounded wait for the provider to report the session exited, never blocking cleanup past the
   * budget, plus a short hold after the exit so concurrent observers can read the terminal
   * status and execution list before the environment is released.
   */
  async #awaitProviderExit(
    handle: RetainedInteractiveRunHandle,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const deadline = Date.now() + PROVIDER_EXIT_WAIT_MS
    while (Date.now() < deadline && signal?.aborted !== true) {
      try {
        const status = await handle.status()
        if (status?.state === 'exited') {
          await new Promise((resolve) => setTimeout(resolve, PROVIDER_EXIT_HOLD_MS))
          return
        }
      } catch {
        // A control read that fails mid-stop is retried until the budget ends.
      }
      await new Promise((resolve) => setTimeout(resolve, PROVIDER_EXIT_POLL_MS))
    }
  }

  async steerRun(
    input: {
      readonly runId: string
      readonly operationId: string
      readonly text: string
      readonly providerSessionId?: string
      readonly controlRef?: AgentExactRunControlRef
      readonly signal?: AbortSignal
    } & TangleInteractiveRecoveryInput,
  ): Promise<ControlAcknowledgement> {
    if (
      !this.#handles.has(input.runId) &&
      !this.#starting.has(input.runId) &&
      input.retainedAdmission?.phase !== 'interactive_started'
    ) {
      return {
        operationId: input.operationId,
        outcome: 'rejected',
        detail: 'interactive-run-not-started',
      }
    }
    const handle = await this.#handleFor(input)
    if (handle === null) {
      return {
        operationId: input.operationId,
        outcome: 'rejected',
        detail: 'interactive-run-missing',
      }
    }
    const options = input.signal === undefined ? undefined : { signal: input.signal }
    const material = {
      operationId: input.operationId,
      ref: handle.ref,
      control: await claimRetainedInteractiveControl({
        handle,
        holderId: this.#holderId,
        ...(this.#journalRoot === undefined ? {} : { delegation: 'accept' as const }),
        ...options,
      }),
      prompt: input.text,
    }
    const acknowledgement = await handle.sendPrompt(
      { ...material, requestDigest: agentInteractiveSessionPromptRequestDigest(material) },
      options,
    )
    switch (acknowledgement.status) {
      case 'accepted':
        return { operationId: input.operationId, outcome: 'accepted', detail: 'steered' }
      case 'replayed':
        return { operationId: input.operationId, outcome: 'already-applied', detail: 'steered' }
      case 'conflict':
        return { operationId: input.operationId, outcome: 'rejected', detail: 'operation-conflict' }
      case 'unknown':
        return {
          operationId: input.operationId,
          outcome: 'unknown',
          detail: acknowledgement.message ?? 'interactive-prompt-unknown',
        }
    }
  }

  async #start(
    prepared: PreparedTerminalConnection,
    input: ExecuteTurnInput,
  ): Promise<RetainedInteractiveRunHandle> {
    const onAdmission = requireAdmissionRecorder(input.onRetainedAdmission)
    return startRetainedInteractiveRun({
      provider: prepared.provider,
      environment: interactiveEnvironment(prepared, input.runId),
      interactiveIdempotencyKey: interactiveIdempotencyKey(input.runId),
      ...(input.text.trim() === '' ? {} : { initialPrompt: input.text }),
      // A provider that runs the runner on this machine starts it in Braid's workspace. A remote
      // provider owns its own working directory and is given none.
      ...(prepared.cwd === undefined ? {} : { cwd: prepared.cwd }),
      onAdmission,
      ...this.#journal(),
      signal: input.signal,
    })
  }

  async #startOnce(
    prepared: PreparedTerminalConnection,
    input: ExecuteTurnInput,
  ): Promise<RetainedInteractiveRunHandle> {
    const current = this.#starting.get(input.runId)
    if (current !== undefined) return current
    const starting = withinDispatchLimit(input, (own) =>
      this.#start(prepared, { ...input, ...own }),
    )
    this.#starting.set(input.runId, starting)
    starting.then(
      () => this.#clearStarting(input.runId, starting),
      () => this.#clearStarting(input.runId, starting),
    )
    return starting
  }

  async #prepare(input: ExecuteTurnInput): Promise<PreparedTerminalConnection> {
    const current = this.#prepared.get(input.runId)
    if (current !== undefined) {
      if (
        current.key !== retainedExecutionKey(input, interactiveRunCapabilities(current.prepared))
      ) {
        throw new Error('Interactive run admission received a different request')
      }
      return current.prepared
    }
    const prepared = await this.#resolve(input)
    assertInteractiveProvider(prepared)
    this.#rememberProvider(input.runId, prepared)
    this.#prepared.set(input.runId, {
      key: retainedExecutionKey(input, interactiveRunCapabilities(prepared)),
      prepared,
    })
    return prepared
  }

  async #recoverHandle(
    prepared: PreparedTerminalConnection,
    input: TangleInteractiveRecoveryInput,
    admission: RetainedInteractiveAdmission,
  ): Promise<RetainedInteractiveRunHandle | null> {
    if (admission.phase === 'interactive_started') {
      assertStartedAdmissionMatchesInput(admission, input)
      return reconnectRetainedInteractiveRun({
        provider: prepared.provider,
        ref: admission.ref,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...this.#journal(),
      })
    }
    // Only a caller that records admissions may start the runner, and none starts it for a run
    // that its user cancelled or was told Braid does not start again.
    const onAdmission = requireAdmissionRecorder(input.onRetainedAdmission)
    if (input.withdrawn === true) return null
    const environment = interactiveEnvironment(prepared, input.runId)
    const recovery = {
      provider: prepared.provider,
      onAdmission,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...this.#journal(),
    }
    if (admission.phase === 'interactive_environment') {
      const request = startRequestToRepeat(admission.request, input.sent, environment.profile)
      return recoverRetainedInteractiveRun({
        ...recovery,
        admission: withInteractiveKeys({ ...admission, request }, input.runId),
      })
    }
    const { text } = messageToSendAgain(
      requireRecoveryReceipt(input.receipt),
      input.sent,
      canonicalAgentProfileDigest(environment.profile) === admission.requestedProfileDigest,
    )
    return recoverRetainedInteractiveRun({
      ...recovery,
      admission: withInteractiveKeys(admission, input.runId),
      replay: {
        environment,
        interactiveIdempotencyKey: interactiveIdempotencyKey(input.runId),
        ...(text.trim() === '' ? {} : { initialPrompt: text }),
        ...(prepared.cwd === undefined ? {} : { cwd: prepared.cwd }),
      },
    })
  }

  #journal(): { readonly journalRoot?: string } {
    return this.#journalRoot === undefined ? {} : { journalRoot: this.#journalRoot }
  }

  async #handleFor(
    input: TangleInteractiveRecoveryInput,
  ): Promise<RetainedInteractiveRunHandle | null> {
    const admissionForInput = interactiveAdmissionOrUndefined(input.retainedAdmission)
    if (admissionForInput !== undefined) {
      assertInteractiveAdmissionMatchesInput(admissionForInput, input)
    }
    const active = this.#handles.get(input.runId)
    if (active !== undefined) {
      this.#assertControl(input.runId, input.providerSessionId, input.controlRef, active.ref.run)
      return active
    }
    const starting = this.#starting.get(input.runId)
    if (starting !== undefined) {
      const handle = await starting
      this.#rememberHandle(input.runId, handle)
      this.#assertControl(input.runId, input.providerSessionId, input.controlRef, handle.ref.run)
      return handle
    }
    const admission = requireInteractiveAdmission(input.retainedAdmission)
    const prepared = await this.#resolveRecovery(input, admission)
    assertInteractiveProvider(prepared)
    this.#rememberProvider(input.runId, prepared)
    const handle = await this.#recoverHandle(prepared, input, admission)
    if (handle !== null) this.#rememberHandle(input.runId, handle)
    return handle
  }

  async #resolveRecovery(
    input: TangleInteractiveRecoveryInput,
    admission: RetainedInteractiveAdmission,
  ): Promise<PreparedTerminalConnection> {
    const receipt = input.receipt
    const saved =
      admission.phase === 'interactive_environment'
        ? { profile: admission.request.profile, text: admission.request.initialPrompt }
        : receipt?.requested
    const message = input.sent ?? saved
    const profile = message?.profile as Readonly<AgentProfile> | undefined
    if (profile === undefined) {
      throw new Error('Interactive recovery requires the original run receipt')
    }
    const recoveredInput: ExecuteTurnInput = {
      operationId: `recover-${safeExecutionId(input.runId)}`,
      runId: input.runId,
      ...(receipt?.turnId === undefined ? {} : { turnId: receipt.turnId }),
      text: message?.text ?? '',
      profile,
      mode: 'interactive',
      ...(receipt?.requested.connectionId === undefined
        ? {}
        : { connectionId: receipt.requested.connectionId }),
      ...(receipt === undefined
        ? input.workspaceRequest === undefined
          ? {}
          : { workspaceRequest: input.workspaceRequest }
        : receipt.requested.workspaceRequest === undefined
          ? {}
          : { workspaceRequest: receipt.requested.workspaceRequest }),
      ...(receipt?.requested.workspaceRoot === undefined
        ? input.workspaceRoot === undefined
          ? {}
          : { workspaceRoot: input.workspaceRoot }
        : { workspaceRoot: receipt.requested.workspaceRoot }),
      signal: input.signal ?? new AbortController().signal,
    }
    return (this.#recover ?? this.#resolve)(recoveredInput)
  }

  #rememberHandle(runId: string, handle: RetainedInteractiveRunHandle): void {
    const previous = this.#handles.get(runId)
    if (
      previous !== undefined &&
      canonicalCandidateDigest(previous.ref) !== canonicalCandidateDigest(handle.ref)
    ) {
      throw new Error('Interactive run recovered with a different process reference')
    }
    this.#handles.set(runId, handle)
    if (!this.#detachedOffers.has(runId)) {
      const withdraw = this.#broker.offerDetachedReader?.(runId, (from, signal) =>
        this.#readDetached(runId, from, signal),
      )
      if (withdraw !== undefined) this.#detachedOffers.set(runId, withdraw)
    }
  }

  #clearStarting(runId: string, starting: Promise<RetainedInteractiveRunHandle>): void {
    if (this.#starting.get(runId) === starting) this.#starting.delete(runId)
  }

  #assertControl(
    runId: string,
    providerSessionId?: string,
    controlRef?: AgentExactRunControlRef,
    expected?: AgentExactRunControlRef,
  ): void {
    const actual = expected ?? this.#handles.get(runId)?.ref.run
    assertExactControl(
      {
        ...(providerSessionId === undefined ? {} : { providerSessionId }),
        ...(controlRef === undefined ? {} : { controlRef }),
      },
      actual,
    )
  }

  #settleDetached(runId: string): void {
    if (this.#activeRuns.has(runId)) this.#broker.settle(runId, { kind: 'detached' })
  }

  #settleCancelled(runId: string): void {
    if (this.#activeRuns.has(runId))
      this.#broker.settle(runId, { kind: 'exited', exitSignal: 'SIGTERM' })
  }

  async *#session(
    runId: string,
    signal: AbortSignal | undefined,
    begin: (lease: NativeInteractiveRunLease) => Promise<
      | { readonly handle: null }
      | {
          readonly handle: RetainedInteractiveRunHandle
          readonly prepared: PreparedTerminalConnection
          readonly replay: InteractiveReplayPoint
        }
    >,
  ): AsyncGenerator<RuntimeEventEnvelope> {
    // A follow is the run's one reader: the read that watched it while detached ends first.
    await this.#detachedReads.end(runId)
    // The application follows a run again when its stream went silent, and abandons the first
    // stream without waiting for it. That follow still waits on the terminal, so it is told to
    // end and lets go of the run before this one takes the rendezvous.
    let earlier = this.#follows.get(runId)
    while (earlier !== undefined) {
      earlier.replaced.abort()
      await earlier.closed
      earlier = this.#follows.get(runId)
    }
    const replaced = new AbortController()
    let release: () => void = () => undefined
    const follow: InteractiveFollow = {
      replaced,
      closed: new Promise<void>((resolve) => {
        release = resolve
      }),
    }
    this.#follows.set(runId, follow)
    let lease: NativeInteractiveRunLease | undefined
    let terminal = false
    try {
      lease = this.#broker.open(runId)
      this.#activeRuns.add(runId)
      const opened = await begin(lease)
      if (opened.handle === null) return
      terminal = yield* this.#follow(
        runId,
        signal,
        opened.prepared,
        opened.handle,
        lease,
        opened.replay,
        replaced.signal,
      )
    } catch (error) {
      lease?.fail(error)
      throw error
    } finally {
      if (lease !== undefined) this.#activeRuns.delete(runId)
      if (terminal) this.#forgetHandle(runId)
      lease?.close()
      if (this.#follows.get(runId) === follow) this.#follows.delete(runId)
      release()
    }
  }

  /**
   * Journals one terminal session: the execution observation, every event the provider observed
   * beside the terminal, then the final event once the process has exited.
   */
  async *#follow(
    runId: string,
    signal: AbortSignal | undefined,
    prepared: PreparedTerminalConnection,
    handle: RetainedInteractiveRunHandle,
    lease: NativeInteractiveRunLease,
    replay: InteractiveReplayPoint,
    replaced: AbortSignal,
  ): AsyncGenerator<RuntimeEventEnvelope, boolean> {
    if (replay.final) return true
    const position = { sequence: replay.sequence }
    let first: RuntimeEventEnvelope | undefined
    if (position.sequence < 1) {
      first = await observedEnvelope(runId, handle, prepared, 1)
      yield first
      position.sequence = 1
    }
    // The run's first event, stated again: the journal takes it as a duplicate and keeps nothing,
    // and the application counts the stream as alive.
    const restated = async (): Promise<RuntimeEventEnvelope | undefined> => {
      // A follow that resumed a journaled run builds it once; without it the follow says nothing.
      first ??= await observedEnvelope(runId, handle, prepared, 1).catch(() => undefined)
      return first
    }
    const observer = new InteractiveSessionObserver({
      runId,
      provider: prepared.provider,
      ref: handle.ref,
      ...(replay.observer === undefined ? {} : { after: replay.observer }),
      exited: async () => (await handle.status()).state === 'exited',
    })
    this.#observers.set(runId, observer)
    try {
      if (replay.observerClosed !== true) observer.start()
      const outcome =
        (await terminalOutcome(handle, signal)) ??
        (yield* this.#observeUntilOutcome(
          runId,
          signal,
          handle,
          lease,
          observer,
          position,
          restated,
          replaced,
        ))
      if (outcome === undefined) return false
      // An exit drains the reader first, so the final event is always the last one journaled.
      await observer.settle()
      for (const envelope of observer.take()) {
        position.sequence = envelope.sequence
        yield envelope
      }
      const failure = observer.failure
      if (failure !== undefined && position.sequence === 1) {
        position.sequence += 1
        yield observerUnavailableEnvelope(runId, handle, position.sequence, failure)
      }
      const stopped =
        this.#cancelledRuns.has(runId) || ('stopped' in outcome && outcome.stopped === true)
      // The run is over and its usage is read. The environment Braid created for it is released
      // before the final event, so a run that reads as ended holds nothing its user pays for.
      // A stop is released by the Braid process that sent it, which reads the usage first and
      // answers for a release that failed.
      if (!stopped) {
        await bounded(
          this.#releaseRetainedEnvironment(runId, handle.ref.run.environmentId, undefined),
          PROVIDER_EXIT_WAIT_MS,
        )
      }
      yield terminalEnvelope(
        runId,
        handle,
        prepared,
        outcome,
        position.sequence + 1,
        stopped,
        observer.usage,
      )
      return true
    } finally {
      observer.stop()
      if (this.#observers.get(runId) === observer) this.#observers.delete(runId)
    }
  }

  /**
   * Yields observed events while waiting for the terminal's outcome, and returns that outcome, or
   * undefined when the run detached or a later follow took it over. A detached run takes no
   * further event: its unread events stay with the provider, and the next follow resumes after
   * the last journaled cursor.
   *
   * A follow that has nothing to yield proves its process alive at the liveness interval and
   * states the run's first event again. It says nothing when that read fails or hangs, so a
   * provider that stopped answering is still found by the application's own idle bound.
   */
  async *#observeUntilOutcome(
    runId: string,
    signal: AbortSignal | undefined,
    handle: RetainedInteractiveRunHandle,
    lease: NativeInteractiveRunLease,
    observer: InteractiveSessionObserver,
    position: { sequence: number },
    restated: () => Promise<RuntimeEventEnvelope | undefined>,
    replaced: AbortSignal,
  ): AsyncGenerator<RuntimeEventEnvelope, TerminalRunOutcome | undefined> {
    const settled = lease
      .outcome(signal === undefined ? undefined : { signal })
      .then((outcome) => ({ outcome }))
    // A rejected wait surfaces through the race below; this keeps it handled while unread.
    void settled.catch(() => undefined)
    const takenOver = new Promise<'replaced'>((resolve) => {
      if (replaced.aborted) resolve('replaced')
      else replaced.addEventListener('abort', () => resolve('replaced'), { once: true })
    })
    // The reader stops on its own when the process exited or the provider serves no stream.
    let reading = true
    let saidAt = Date.now()
    for (;;) {
      if (replaced.aborted) return undefined
      const due = Math.max(0, saidAt + this.#livenessMs - Date.now())
      let timer: ReturnType<typeof setTimeout> | undefined
      const quiet = new Promise<'quiet'>((resolve) => {
        timer = setTimeout(() => resolve('quiet'), due)
      })
      let step: 'observed' | 'quiet' | 'replaced' | { outcome: NativeInteractiveRunOutcome }
      try {
        step = await Promise.race([
          ...(reading ? [observer.ready().then(() => 'observed' as const)] : []),
          settled,
          takenOver,
          quiet,
        ])
      } finally {
        clearTimeout(timer)
      }
      if (step === 'replaced') return undefined
      if (typeof step === 'object') return terminalRunOutcome(step.outcome)
      if (step === 'observed') {
        for (const envelope of observer.take()) {
          position.sequence = envelope.sequence
          saidAt = Date.now()
          yield envelope
        }
        if (!observer.ended) continue
        reading = false
      }
      // A stop Braid sent settles the run itself, once the environment is released.
      if (this.#cancelledRuns.has(runId)) {
        saidAt = Date.now()
        continue
      }
      const read = await this.#readExit(handle, signal)
      saidAt = Date.now()
      if (read === undefined) continue
      if (read.exited !== undefined) return read.exited
      const again = await restated()
      if (again !== undefined) yield again
    }
  }

  /**
   * Reads what the provider observes beside a detached run, from the journal's own end. Nothing
   * is read while a follow holds the run, before its first event, or after its last.
   */
  async *#readDetached(
    runId: string,
    from: DetachedReadFrom,
    signal: AbortSignal,
  ): AsyncGenerator<RuntimeEventEnvelope> {
    const handle = this.#handles.get(runId)
    const provider = this.#providers.get(runId)
    if (handle === undefined || provider === undefined) return
    // The follow that was detached may still be closing; a follow that stays is the run's reader.
    const closing = this.#follows.get(runId)
    if (closing !== undefined) await bounded(closing.closed, DETACHED_READ_CLOSE_MS)
    if (this.#follows.has(runId)) return
    const replay = replayPoint(from, runId, handle)
    if (replay.final || replay.observerClosed === true || replay.sequence < 1) return
    yield* this.#detachedReads.read({ runId, provider, handle, after: replay.observer, signal })
  }

  /**
   * Reads whether the process has exited. Undefined means no answer: the read failed, or took
   * longer than its bound and was cancelled there, so a provider that hangs collects no reads.
   */
  async #readExit(
    handle: RetainedInteractiveRunHandle,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly exited: ProviderExitOutcome | undefined } | undefined> {
    const limit = AbortSignal.timeout(this.#livenessMs)
    const within = signal === undefined ? limit : AbortSignal.any([signal, limit])
    const answer = terminalOutcome(handle, within).then((exited) => ({ exited }))
    return bounded(
      answer.catch(() => undefined),
      this.#livenessMs,
    )
  }

  #forgetHandle(runId: string): void {
    this.#detachedOffers.get(runId)?.()
    this.#detachedOffers.delete(runId)
    this.#detachedReads.abort(runId)
    this.#handles.delete(runId)
    this.#prepared.delete(runId)
    this.#providers.delete(runId)
    this.#hostRunners.delete(runId)
    if (!this.#activeRuns.has(runId)) this.#cancelledRuns.delete(runId)
  }

  #acceptBeforeStart(operationId: string, runId: string): ControlAcknowledgement {
    this.#cancelledRuns.add(runId)
    this.#prepared.delete(runId)
    this.#settleCancelled(runId)
    return { operationId, outcome: 'accepted', detail: 'cancelled-before-start' }
  }

  async #releaseRetainedEnvironment(
    runId: string,
    environmentId: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const provider = this.#providers.get(runId)
    const options = signal === undefined ? undefined : { signal }
    if (provider?.get === undefined || environmentId.length === 0) return false
    try {
      const environment = await provider.get(environmentId, options)
      if (environment === null) return true
      if (environment.destroy === undefined) return false
      try {
        await environment.destroy(options)
      } catch (error) {
        // Another process that followed or stopped the run may have released it in between.
        if ((await provider.get(environmentId, options)) !== null) throw error
      }
      return true
    } catch {
      return false
    }
  }
}
