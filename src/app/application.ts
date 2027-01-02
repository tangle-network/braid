import { randomUUID } from 'node:crypto'
import type { AgentProfile, InteractionResponse } from '@tangle-network/agent-interface'
import { canonicalAgentProfileDigestHex } from '../adapters/agent-interface/profile-runtime.js'
import type { BraidEvent, BraidEventEnvelope } from '../domain/events.js'
import { providerEventKey } from '../domain/events.js'
import { assertBraidState } from '../domain/invariants.js'
import type { NativeSessionSummary } from '../domain/native-sessions.js'
import type {
  ContextTransferReceipt,
  NativeContextBoundaryProof,
  RunAdmissionReceipt,
} from '../domain/receipts.js'
import { QUEUED_NOT_SENT } from '../domain/recovered-message.js'
import { redactSensitiveText } from '../domain/redaction.js'
import { replayEvents } from '../domain/reducer.js'
import { conversationView } from '../domain/reducer-conversation-events.js'
import type { RuntimeEventEnvelope } from '../domain/runtime-events.js'
import {
  activeRunForBranch,
  type BraidState,
  initialState,
  isLiveRunStatus,
  type QueuedInput,
} from '../domain/state.js'
import type { Clock } from '../ports/clock.js'
import type { EffectStoragePort } from '../ports/effect-storage.js'
import type { ExecuteTurnInput, ExecutionPort } from '../ports/execution.js'
import type { IdSource } from '../ports/ids.js'
import { ActiveReconnects } from './active-reconnects.js'
import { snapshotAnalysisExecutionTarget } from './analysis-execution-target.js'
import {
  admissionIsAsync,
  assertWritable,
  operationId,
  readOnlyEffectStorage,
  readOnlyRefusal,
} from './application-guards.js'
import { ApplicationInteractionActions } from './application-interaction-actions.js'
import { ApplicationLifecycle, boundedDrain } from './application-lifecycle.js'
import type { BraidApplicationOptions, CancelInput, CancelReceipt } from './application-options.js'
import type { PortViews } from './application-port-builder.js'
import type {
  ControlEffectRequest,
  ReconcileInput,
  ReconnectInput,
  RuntimeEventIngestionResult,
} from './application-ports.js'
import { wireApplicationRuntime } from './application-runtime-wiring.js'
import { commitEventsAndWaitAtRevision } from './application-transition.js'
import type {
  AppSubscriber,
  ControlReceipt,
  InteractionReceipt,
  QueueReceipt,
  SendInput,
  SendReceipt,
  ShutdownReceipt,
} from './application-types.js'
import type { AutomationActions } from './automation-actions.js'
import { runnerSessionUnsupported } from './connection-errors.js'
import { executeControlEffect } from './control-effects.js'
import { createConversationActions } from './conversation-composition.js'
import { ConversationOperationCoordinator } from './conversation-operation-coordinator.js'
import { closeProviderSessions, endedTerminalSessions } from './conversation-session-close.js'
import type { ConversationActions } from './conversations.js'
import { createDurableSender } from './durable-send.js'
import { SerializedEffectCoordinator } from './effect-coordinator.js'
import { projectEffectRecord } from './effect-projection.js'
import { effectiveRunConfiguration } from './effective-run-configuration.js'
import { AppError } from './errors.js'
import { FailClosedJournal } from './fail-closed-journal.js'
import { createIntelligenceActions, type IntelligenceActions } from './intelligence-actions.js'
import { MemoryJournal } from './journal.js'
import { JournalFollower } from './journal-follower.js'
import { legacyCancel } from './legacy-cancel.js'
import { deliverToHeldRun } from './queued-delivery.js'
import { isSameQueuedInput, notSentReason, refuseMaskedInputs } from './queued-input.js'
import {
  admitRun,
  continueNative,
  runEffectRequest,
  sendRun,
  sendRunAsync,
  validateNativeProof,
} from './run-admission.js'
import { nativeContinuationSource } from './run-continuation.js'
import { cancelRun, detachRun, queueConflict, queueRunInput, steerRun } from './run-controls.js'
import {
  type RunExecutionSnapshot,
  snapshotRunExecution,
  snapshotRunRetry,
  snapshotRunnerRefusal,
  snapshotSendRefusal,
} from './run-execution-snapshot.js'
import { continueAfterRun } from './run-execution.js'
import { recoverPendingFinalResults } from './run-final-recovery.js'
import { createRunLedger } from './run-ledger.js'
import { reconcileRun, reconnectRun } from './run-replay.js'
import { routeSwitchFor, transferForRouteSwitch } from './run-route-switch.js'
import { isStoppableRun, isTerminal, waitForIdle } from './run-status.js'
import { resolveConversationTarget } from './run-targets.js'
import { shutdownApplication } from './shutdown-controller.js'
import { createTaskFeedbackActions, type TaskFeedbackActions } from './task-feedback.js'
import { snapshotWorkspaceRequest } from './workspace-request.js'

export type { SendInput, SendReceipt } from './application-types.js'
export { AppError } from './errors.js'

import {
  type ApplicationJournal,
  admitPersistedSend,
  isEffectStorage,
  reconcileRestartRun,
  restoreApplicationOperations,
} from './application-support.js'
import {
  commitEvent,
  commitEventAndWait,
  commitEventAndWaitRecovery,
  commitEventRecovery,
  type TransitionHost,
} from './application-transition.js'
import {
  type ConfigurationActionTransition,
  createConfigurationActionTransition,
} from './configuration-action-transition.js'
import {
  createInMemoryOperationFingerprint,
  storedOperationFingerprint,
} from './operation-fingerprint.js'
import { RuntimeSelection } from './runtime-selection.js'
import {
  describeStorageFailure,
  type StorageFailureDiagnostic,
} from './storage-failure-diagnostic.js'

export type { BraidApplicationOptions, CancelInput, CancelReceipt } from './application-options.js'

const MAX_MESSAGE_BYTES = 1024 * 1024
const DEFAULT_CANCEL_TIMEOUT_MS = 60_000
const DEFAULT_STEER_TIMEOUT_MS = 60_000

/** Never a real send operation: it only probes the next send's execution snapshot. */
const SEND_AVAILABILITY_PROBE = 'operation-send-availability-probe'

export class BraidApplication {
  readonly conversations: ConversationActions
  readonly intelligence: IntelligenceActions
  readonly feedback: TaskFeedbackActions
  readonly automation: AutomationActions
  readonly configuration: ConfigurationActionTransition
  readonly runtimeSelection: RuntimeSelection
  readonly #execution: ExecutionPort
  readonly #executionProfile: Readonly<AgentProfile>
  readonly #workspaceRequest:
    | Readonly<import('@tangle-network/agent-interface').WorkspaceRequest>
    | undefined
  readonly #ids: IdSource
  readonly #clock: Clock
  readonly #journal: ApplicationJournal
  readonly #effects: SerializedEffectCoordinator
  readonly #lifecycle = new ApplicationLifecycle()
  readonly #ledger = createRunLedger()
  readonly #conversationOperations = new ConversationOperationCoordinator()
  readonly #interactions: ApplicationInteractionActions
  readonly #subscribers = new Set<AppSubscriber>()
  readonly #activeReconnects = new ActiveReconnects()
  readonly #controlOwner = `braid-control-${randomUUID()}`
  readonly #lateSteers = new Set<Promise<void>>()
  readonly #steerTimeoutMs: number
  readonly #cancelTimeoutMs: number
  readonly #asynchronousJournal: boolean
  readonly #portViews: PortViews
  readonly #transition: TransitionHost
  readonly #durableSender: ReturnType<typeof createDurableSender>
  #transitionTail: Promise<void> = Promise.resolve()
  #storageFailure: unknown
  #storageFailureAt: string | undefined
  readonly #storageFailureListeners = new Set<() => void>()
  #cleanupUncertain: string | undefined
  #restartReconciliation: Promise<void> = Promise.resolve()
  #automationReconciliation: Promise<void> = Promise.resolve()
  #state: BraidState
  /** This process views a journal another Braid writes; see `readOnly` in the options. */
  readonly readOnly: boolean
  /** The conversation a read-only viewer opened; it is never recorded. */
  #viewedConversation: string | undefined
  #follower: JournalFollower | undefined

  constructor(options: BraidApplicationOptions) {
    this.#execution = options.execution
    this.#executionProfile = structuredClone(options.profile)
    this.#workspaceRequest = snapshotWorkspaceRequest(options.workspaceRequest)
    this.runtimeSelection = new RuntimeSelection(this.#executionProfile)
    this.#ids = options.ids
    this.#clock = options.clock
    const fallback =
      options.journal === undefined && options.effectStorage === undefined
        ? new MemoryJournal(options.clock)
        : new FailClosedJournal(options.clock)
    this.#journal = options.journal ?? fallback
    this.#asynchronousJournal = this.#journal.asynchronous === true
    this.readOnly = options.readOnly === true
    const sharedEffects =
      options.effectStorage ?? (isEffectStorage(this.#journal) ? this.#journal : fallback)
    const effectStorage: EffectStoragePort = this.readOnly
      ? readOnlyEffectStorage(sharedEffects)
      : sharedEffects
    const effectFingerprint = effectStorage.fingerprint?.bind(effectStorage)
    const fingerprint = effectFingerprint ?? createInMemoryOperationFingerprint().fingerprint
    const storedFingerprint =
      storedOperationFingerprint(effectStorage) ??
      (isEffectStorage(this.#journal) ? storedOperationFingerprint(this.#journal) : undefined)
    this.#effects =
      options.effectCoordinator ??
      new SerializedEffectCoordinator(effectStorage, options.clock, {
        onRecord: (record) => this.#recordEffect(record),
      })
    this.#steerTimeoutMs = options.steerTimeoutMs ?? DEFAULT_STEER_TIMEOUT_MS
    this.#cancelTimeoutMs = options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS

    const persisted = this.#journal.replay?.() ?? this.#journal.all()
    for (const envelope of persisted) {
      const key = providerEventKey(envelope.event)
      if (key) this.#ledger.addProviderEvent(key)
    }
    const restored = this.#journal.initialState?.()
    const baseState =
      restored ??
      initialState(this.#executionProfile, {
        ...(options.conversationId === undefined ? {} : { conversationId: options.conversationId }),
        ...(options.branchId === undefined ? {} : { branchId: options.branchId }),
      })
    this.#state = replayEvents(baseState, persisted)
    assertBraidState(this.#state)
    this.runtimeSelection.syncFromState(this.#state)
    const interactionReconciliation = Promise.withResolvers<void>()
    // Keep startup failures observable to callers without creating an unhandled rejection when
    // no interaction action consumes the barrier.
    void interactionReconciliation.promise.catch(() => undefined)
    this.#interactions = new ApplicationInteractionActions({
      state: () => this.#state,
      events: () => this.#journal.all(),
      commitAndWait: (event) => {
        if (this.#asynchronousJournal) return this.#commitAndWait(event)
        this.#commit(event)
        return undefined
      },
      now: () => this.#clock.now(),
      execution: this.#execution,
      ledger: this.#ledger,
      effects: this.#effects,
      fingerprint,
      owner: this.#controlOwner,
      ports: () => this.#portViews,
      whenDurable: () => this.whenDurable(),
      startupReconciliation: interactionReconciliation.promise,
      ...(options.interactionResponseTimeoutMs === undefined
        ? {}
        : { responseTimeoutMs: options.interactionResponseTimeoutMs }),
    })
    this.automation = this.#interactions.automation
    const runtime = wireApplicationRuntime({
      currentState: () => this.#state,
      setState: (state) => {
        const waited = this.#state.queuedInputs
        this.#state = state
        if (state.queuedInputs === waited) return
        const waiting = new Set(state.queuedInputs.map(({ operationId }) => operationId))
        for (const { operationId } of waited)
          if (!waiting.has(operationId)) this.#ledger.forgetQueuedInput(operationId)
      },
      // Only compared with a refused run's profile before its message is sent again.
      profile: () => this.runtimeSelection.loadedProfile(),
      commit: (event) => this.#commit(event),
      commitAndWait: (event) => {
        if (this.#asynchronousJournal) return this.#commitAndWait(event)
        this.#commit(event)
        return undefined
      },
      commitAndWaitRecovery: (event) => {
        if (this.#asynchronousJournal) return this.#commitAndWaitRecovery(event)
        commitEventRecovery(this.#transition, event)
        return undefined
      },
      execution: this.#execution,
      ledger: this.#ledger,
      clock: this.#clock,
      ids: this.#ids,
      effects: this.#effects,
      journal: this.#journal,
      subscribers: this.#subscribers,
      asynchronousJournal: this.#asynchronousJournal,
      transitionTail: () => this.#transitionTail,
      setTransitionTail: (tail) => {
        this.#transitionTail = tail
      },
      storageFailure: () => this.#storageFailure,
      markStorageFailure: (error) => this.#latchStorageFailure(error),
      readOnly: this.readOnly,
      flush: () => this.whenDurable(),
      executeControl: (input, options) => this.#executeControl(input, options),
      admitPersistedSend: (operationId, digest) =>
        admitPersistedSend({
          effects: this.#effects,
          operations: this.#ledger,
          state: () => this.#state,
          operationId,
          digest,
        }),
      fingerprint,
      controlFingerprint: storedFingerprint,
      send: (input) => this.send(input),
      afterRuntimeEvent: (envelope, result) => {
        this.#interactions.acceptRuntimeEvent(envelope, result)
        if (result.accepted && envelope.event.type === 'tool-heartbeat')
          this.#deliverQueued(envelope.runId)
      },
    })
    this.#portViews = runtime.ports
    this.#transition = runtime.transition
    this.configuration = createConfigurationActionTransition(this.#transition)
    this.feedback = createTaskFeedbackActions({
      state: () => this.#state,
      now: () => this.#clock.now(),
      fingerprint,
      commit: async (event, expectedRevision) => {
        this.#assertNotClosed()
        assertWritable(this.#storageFailure)
        await commitEventsAndWaitAtRevision(this.#transition, [event], expectedRevision)
      },
    })
    this.intelligence = createIntelligenceActions(
      {
        ...(storedFingerprint === undefined ? {} : { fingerprint: storedFingerprint }),
        currentState: () => this.#state,
        eventHistory: () => this.#journal.all(),
        loadEventHistory: (source) =>
          source.runId === undefined || this.#journal.loadEvents === undefined
            ? Promise.resolve(this.#journal.all())
            : this.#journal.loadEvents({ runId: source.runId }),
        loadRuntimeRun: async (reference) =>
          (await import('../adapters/analysis/runtime-run-evidence.js')).readRuntimeRunEvidence(
            reference,
          ),
        commit: (event) => this.#commit(event),
        commitAndWait: (event) => {
          if (this.#asynchronousJournal) return this.#commitAndWait(event)
          this.#commit(event)
          return undefined
        },
        now: () => this.#clock.now(),
        analysisExecutionTarget: (state) => {
          const profile = this.runtimeSelection.profile()
          const profileDigest = canonicalAgentProfileDigestHex(profile)
          const selectedProfile =
            state.selectedProfileId === null
              ? undefined
              : state.profiles.find(
                  (candidate) =>
                    candidate.id === state.selectedProfileId &&
                    String(candidate.executionDigest ?? candidate.digest) === profileDigest,
                )
          const connectionId = this.runtimeSelection.connectionId()
          const connection = state.connections.find(
            (candidate) => String(candidate.id) === connectionId,
          )
          return snapshotAnalysisExecutionTarget({
            profile,
            ...(selectedProfile === undefined ? {} : { profileId: selectedProfile.id }),
            ...(connection === undefined ? {} : { connection }),
          })
        },
      },
      options.intelligence,
    )
    this.conversations = createConversationActions({
      state: () => this.#state,
      now: () => this.#clock.now(),
      commit: async (event) => {
        if (this.#asynchronousJournal) await this.#commitAndWait(event)
        else this.#commit(event)
      },
      coordinate: (input, action) =>
        this.#conversationOperations.run(input.operationId, input.digest, action),
      profile: () => this.runtimeSelection.profile(),
      workspaceRequest: () => this.#workspaceRequest,
      execution: this.#execution,
      send: (input) => this.send(input),
      ...(options.conversationStorage === undefined
        ? {}
        : { storage: options.conversationStorage }),
    })
    restoreApplicationOperations(persisted, {
      canRestoreReasonFingerprint: storedFingerprint !== undefined,
      state: () => this.#state,
      ledger: this.#ledger,
    })
    if (this.readOnly) {
      // A viewer reconciles nothing: each run's owner does, and the viewer follows its events.
      interactionReconciliation.resolve()
      this.#follower = new JournalFollower(this.#transition, {
        view: () => this.state(),
        isClosed: () => this.#lifecycle.isClosed(),
        fail: (error) => this.#latchStorageFailure(error),
      })
    } else {
      let replayable: readonly string[] = []
      const runReconciliation = reconcileRestartRun(
        this.#portViews.restart,
        this.#journal.runOwnership?.claim,
      ).then((runIds) => {
        replayable = runIds
        return recoverPendingFinalResults(
          this.#portViews.replay,
          this.#journal.loadEvents?.bind(this.#journal),
          undefined,
          this.#journal.runOwnership?.claim,
        )
      })
      // A terminal session found ended just now, or ended by a process that died before it
      // released the session, still holds the environment Braid created. The start waits for none
      // of it.
      void runReconciliation
        .then(() =>
          this.#lifecycle.isClosed()
            ? undefined
            : closeProviderSessions(
                this.#portViews.restart.execution,
                endedTerminalSessions(this.#state),
              ),
        )
        .catch(() => undefined)
      this.#restartReconciliation = runReconciliation
        .then(() => this.conversations.lifecycle.reconcilePendingDeletes())
        .catch((error: unknown) => {
          this.#latchStorageFailure(error)
          throw error
        })
      // A run still live in its provider re-attaches as /reconnect would, without waiting for it.
      void this.#restartReconciliation.then(
        () => {
          if (!this.#lifecycle.isClosed())
            void refuseMaskedInputs(
              this.#portViews.queue,
              (runId) => this.#journal.runOwnership?.owns(runId) ?? true,
            ).catch(() => undefined)
          for (const run of this.#lifecycle.isClosed() ? [] : this.#state.runs)
            if (replayable.includes(run.id) && isLiveRunStatus(run.status))
              ActiveReconnects.reattach(run.id, (input) => this.reconnectRun(input))
        },
        () => undefined,
      )
      this.#automationReconciliation = this.#restartReconciliation.then(() =>
        this.#interactions.reconcile({ bypassStartupReconciliation: true }),
      )
      void this.#automationReconciliation.then(
        () => interactionReconciliation.resolve(),
        (error: unknown) => interactionReconciliation.reject(error),
      )
    }
    this.#durableSender = createDurableSender({
      currentState: () => this.#state,
      ids: this.#ids,
      restartReconciliation: this.#restartReconciliation,
      transitionTail: () => this.#transitionTail,
      admitPersistedSend: (operationId, digest) =>
        admitPersistedSend({
          effects: this.#effects,
          operations: this.#ledger,
          state: () => this.#state,
          operationId,
          digest,
        }),
      requestDigest: (_state, value) =>
        fingerprint({ effectKind: 'run.execute', request: runEffectRequest(value) }),
      registerAdmission: (runId) => this.#lifecycle.registerAdmission(runId),
      sendAsync: async (value, ids, signal) =>
        sendRunAsync(
          this.#portViews.asyncAdmission,
          await this.#carryAcrossRouteSwitch(value),
          ids,
          signal,
        ),
      queueInput: (input) => this.queueInput(input),
    })
  }

  /** The turn's snapshot after any runner or model switch carried this conversation across. */
  async #carryAcrossRouteSwitch(snapshot: RunExecutionSnapshot): Promise<RunExecutionSnapshot> {
    const routeSwitch = routeSwitchFor(
      this.#state,
      snapshot,
      this.#execution,
      this.#workspaceRequest,
    )
    if (routeSwitch === undefined) return snapshot
    if (routeSwitch.kind === 'refused')
      throw new AppError('CONTEXT_TRANSFER_UNAVAILABLE', routeSwitch.reason)
    return transferForRouteSwitch(
      {
        state: () => this.#state,
        now: () => this.#clock.now(),
        commit: async (event) => {
          if (this.#asynchronousJournal) await this.#commitAndWait(event)
          else this.#commit(event)
        },
        execution: this.#execution,
      },
      snapshot,
      routeSwitch,
    )
  }

  /**
   * The sessions the selected profile's runner started itself in this workspace, newest first,
   * on the connection the next turn would use. A connection that cannot continue one refuses.
   */
  async nativeSessions(
    input: { readonly limit?: number; readonly signal?: AbortSignal } = {},
  ): Promise<readonly NativeSessionSummary[]> {
    if (this.#execution.nativeSessions === undefined) throw runnerSessionUnsupported()
    const configuration = effectiveRunConfiguration(
      this.#state,
      () => this.runtimeSelection.profile(),
      {},
    )
    return this.#execution.nativeSessions({
      profile: configuration.profile,
      ...(configuration.connectionId === undefined
        ? {}
        : { connectionId: configuration.connectionId }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
  }

  state(): BraidState {
    return structuredClone(
      this.#viewedConversation === undefined
        ? this.#state
        : conversationView(this.#state, this.#viewedConversation),
    )
  }

  /** Shows one conversation to a read-only viewer without recording a selection. */
  viewConversation(conversationId: string): BraidState {
    if (!this.readOnly) throw new AppError('INVALID_INTENT', 'Open a conversation to select it')
    if (!this.#state.conversations.some((conversation) => conversation.id === conversationId))
      throw new AppError('UNKNOWN_CONVERSATION', `Conversation ${conversationId} does not exist`)
    this.#viewedConversation = conversationId
    return this.state()
  }

  revision(): number {
    return this.#state.revision
  }

  events(): readonly BraidEventEnvelope[] {
    return this.#journal.all()
  }

  storageFailure(): string | undefined {
    if (this.#storageFailure === undefined) return undefined
    return this.#storageFailure instanceof Error ? this.#storageFailure.message : 'Storage failure'
  }

  /** The latched failure and the frames of the write that failed; undefined while healthy. */
  storageFailureDiagnostic(): StorageFailureDiagnostic | undefined {
    if (this.#storageFailure === undefined) return undefined
    return describeStorageFailure(this.#storageFailure, this.#storageFailureAt ?? this.#clock.now())
  }

  /** Calls the listener once when a failed commit latches this application read-only. */
  onStorageFailure(listener: () => void): () => void {
    this.#storageFailureListeners.add(listener)
    return () => this.#storageFailureListeners.delete(listener)
  }

  #latchStorageFailure(error: unknown): void {
    if (this.#storageFailure !== undefined) return
    this.#storageFailure = error
    this.#storageFailureAt = this.#clock.now()
    // No journal event records the latch, so subscribers would otherwise keep the last frame.
    for (const listener of this.#storageFailureListeners) {
      try {
        listener()
      } catch {
        // A renderer failure cannot change the latched failure.
      }
    }
  }

  cleanupUncertain(): string | undefined {
    return this.#cleanupUncertain
  }

  markCleanupUncertain(reason: string): void {
    this.#cleanupUncertain = redactSensitiveText(reason).slice(0, 512)
    for (const run of this.#state.activeRuns) {
      this.#ledger.getAbort(run.runId)?.abort(new Error('Cleanup deadline exceeded'))
    }
  }

  async whenDurable(): Promise<void> {
    await this.#restartReconciliation
    await this.#transitionTail
    await this.#journal.flush?.()
    if (this.#storageFailure !== undefined) throw this.#storageFailure
  }

  subscribe(subscriber: AppSubscriber): () => void {
    this.#subscribers.add(subscriber)
    return () => this.#subscribers.delete(subscriber)
  }

  initialize(workspace: string): BraidState {
    if (!workspace) throw new AppError('INVALID_WORKSPACE', 'Workspace must not be empty')
    if (this.#state.workspace === workspace) return this.state()
    if (this.#state.workspace !== null)
      throw new AppError('ALREADY_INITIALIZED', 'Braid is already initialized')
    this.#commit({ kind: 'workspace.opened', workspace })
    return this.state()
  }

  /**
   * A fresh in-memory application over this one's execution, clock and ids, for
   * replaying a held-out task under another profile. It records nothing in this
   * application's journal; the caller selects its workspace and connection.
   */
  replayApplication(profile: Readonly<AgentProfile>): BraidApplication {
    return new BraidApplication({
      profile,
      execution: this.#execution,
      clock: this.#clock,
      ids: this.#ids,
    })
  }

  send(input: SendInput): SendReceipt {
    this.#assertAdmissionOpen()
    assertWritable(this.#storageFailure)
    operationId(input.operationId, 'send')
    if (Buffer.byteLength(input.text, 'utf8') > MAX_MESSAGE_BYTES)
      throw new AppError('MESSAGE_TOO_LARGE', 'Message must not exceed 1 MiB')
    if (!input.text.trim() && (input.attachments?.length ?? 0) === 0)
      throw new AppError('EMPTY_MESSAGE', 'Message must not be empty')
    const pending = this.#durableSender.pending(input.operationId)
    if (pending !== undefined)
      return this.#durableSender(snapshotRunRetry(input, this.#state, pending))
    const previous = this.#ledger.getOperation(input.operationId)
    if (previous?.request !== undefined) {
      const retry = snapshotRunRetry(input, this.#state, previous.request)
      const receipt = this.#portViews.admission.admitPersistedSend(
        input.operationId,
        this.#portViews.admission.fingerprint({
          effectKind: 'run.execute',
          request: runEffectRequest(retry),
        }),
      )
      if (receipt !== undefined) return receipt
      throw new AppError('OPERATION_CONFLICT', 'The original send receipt is unavailable')
    }
    const resolvedInput = {
      ...input,
      ...resolveConversationTarget(
        this.#state,
        input,
        this.#state.runs.find((run) => run.operationId === input.operationId),
      ),
    }
    const configuration = effectiveRunConfiguration(
      this.#state,
      () => this.runtimeSelection.profile(),
      resolvedInput,
    )
    const snapshot = snapshotRunExecution(
      resolvedInput,
      this.#state,
      configuration.profile,
      configuration.connectionId,
      configuration.mode,
      this.#workspaceRequest,
    )
    if (previous !== undefined) {
      const receipt = this.#portViews.admission.admitPersistedSend(
        input.operationId,
        this.#portViews.admission.fingerprint({
          effectKind: 'run.execute',
          request: runEffectRequest(snapshot),
        }),
      )
      if (receipt !== undefined) return receipt
      throw new AppError('OPERATION_CONFLICT', 'The original send receipt is unavailable')
    }
    const runnerRefusal = snapshotRunnerRefusal(this.#state, snapshot)
    if (runnerRefusal) throw new AppError('RUNNER_UNAVAILABLE', runnerRefusal)
    // A runner or model switch carries the conversation into the new agent before its turn,
    // which is provider I/O, so it always takes the asynchronous admission path.
    const routeSwitch = routeSwitchFor(
      this.#state,
      snapshot,
      this.#execution,
      this.#workspaceRequest,
    )
    if (routeSwitch?.kind === 'refused')
      throw new AppError('CONTEXT_TRANSFER_UNAVAILABLE', routeSwitch.reason)
    validateNativeProof(this.#portViews.admission, snapshot)
    if (
      routeSwitch !== undefined ||
      this.#asynchronousJournal ||
      admissionIsAsync(this.#execution)
    ) {
      assertWritable(this.#storageFailure)
      const receipt = this.#durableSender(snapshot)
      this.#trackOperation(receipt)
      return receipt
    }
    try {
      const receipt = sendRun(this.#portViews.admission, snapshot)
      this.#trackOperation(receipt)
      return receipt
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'ASYNC_ADMISSION_REQUIRED') throw error
      const receipt = this.#durableSender(snapshot)
      this.#trackOperation(receipt)
      return receipt
    }
  }

  nativeContinuationRunId(
    input: Pick<SendInput, 'conversationId' | 'branchId'> = {},
  ): string | undefined {
    const target = resolveConversationTarget(this.#state, input)
    const configuration = effectiveRunConfiguration(
      this.#state,
      () => this.runtimeSelection.profile(),
      target,
    )
    return nativeContinuationSource({
      state: this.#state,
      ...target,
      profile: configuration.profile,
      ...(configuration.connectionId === undefined
        ? {}
        : { connectionId: configuration.connectionId }),
    })?.run.id
  }

  /**
   * The plain reason a new send on this branch would be refused before it runs, or undefined.
   * It builds the same execution snapshot as `send`, so the send capability and admission share
   * one rule; admission still checks the connection's live answer.
   */
  sendRefusal(input: Pick<SendInput, 'conversationId' | 'branchId'> = {}): string | undefined {
    if (this.readOnly) return readOnlyRefusal().message
    const state = this.#state
    if (state.workspace === null) return undefined
    try {
      const target = resolveConversationTarget(state, input)
      if (activeRunForBranch(state, target.conversationId, target.branchId)) return undefined
      if (this.nativeContinuationRunId(target) !== undefined) return undefined
      const configuration = effectiveRunConfiguration(
        state,
        () => this.runtimeSelection.profile(),
        target,
      )
      const snapshot = snapshotRunExecution(
        { operationId: SEND_AVAILABILITY_PROBE, text: '', ...target },
        state,
        configuration.profile,
        configuration.connectionId,
        configuration.mode,
        this.#workspaceRequest,
      )
      const runnerRefusal = snapshotRunnerRefusal(state, snapshot)
      if (runnerRefusal) return runnerRefusal
      const routeSwitch = routeSwitchFor(state, snapshot, this.#execution, this.#workspaceRequest)
      if (routeSwitch !== undefined)
        return routeSwitch.kind === 'refused' ? routeSwitch.reason : undefined
      return snapshotSendRefusal(state, snapshot)
    } catch (error) {
      if (error instanceof AppError && error.code === 'PROFILE_NOT_KEPT') return error.message
      // A branch this probe cannot resolve gets admission's own, more specific refusal.
      return undefined
    }
  }

  queueInput(input: {
    readonly operationId: string
    readonly text: string
    readonly attachments?: NonNullable<SendInput['attachments']>
    readonly runId?: string
  }): QueueReceipt {
    if (Buffer.byteLength(input.text, 'utf8') > MAX_MESSAGE_BYTES)
      throw new AppError('MESSAGE_TOO_LARGE', 'Message must not exceed 1 MiB')
    const receipt = queueRunInput(this.#portViews.queue, {
      ...input,
      operationId: operationId(input.operationId, 'queue'),
    })
    void Promise.resolve(receipt.completion).then(
      () => this.#deliverQueued(receipt.runId),
      () => undefined,
    )
    return receipt
  }

  /** Refuses a queue operation asked again with other input, or whose message was never sent. */
  assertQueuedInput(queued: QueuedInput, input: Pick<SendInput, 'text' | 'attachments'>): void {
    if (!isSameQueuedInput(this.#portViews.queue, queued, input))
      throw queueConflict(queued.operationId)
    const reason = notSentReason(this.#portViews.queue, queued.operationId)
    if (reason !== undefined) throw new AppError(QUEUED_NOT_SENT, reason)
  }

  /** A message that cannot be handed over now stays queued, and the next heartbeat asks again. */
  #deliverQueued(runId: string): void {
    if (this.#lifecycle.isClosed()) return
    void deliverToHeldRun(
      this.#portViews.executionRun,
      this.#portViews.control,
      runId,
      this.#journal.runOwnership?.owns(runId) ?? true,
    ).catch(() => undefined)
  }

  async steer(input: {
    readonly operationId: string
    readonly runId?: string
    readonly text: string
  }): Promise<ControlReceipt> {
    return steerRun(this.#portViews.control, {
      ...input,
      operationId: operationId(input.operationId, 'steer'),
    })
  }

  async cancelRun(input: {
    readonly operationId: string
    readonly runId?: string
    readonly reason?: string
    readonly terminalStatus?: 'cancelled' | 'aborted'
    readonly legacy?: boolean
  }): Promise<ControlReceipt> {
    return cancelRun(this.#portViews.control, {
      ...input,
      operationId: operationId(input.operationId, 'cancel'),
    })
  }

  cancel(input: CancelInput): CancelReceipt {
    return legacyCancel(
      {
        state: () => this.#state,
        snapshot: () => this.state(),
        ledger: this.#ledger,
        fingerprint: this.#portViews.control.fingerprint,
        // The synchronous API has always sent the provider a masked reason.
        cancelRun: (value) => cancelRun(this.#portViews.control, value, true),
      },
      input,
    )
  }

  cancelActive(): boolean {
    if (!this.canCancel()) return false
    const runId = this.#state.activeRunId
    if (!runId) return false
    try {
      this.cancel({ operationId: this.#ids.next('operation'), runId })
      return true
    } catch {
      return false
    }
  }

  focusRun(input: { readonly operationId: string; readonly runId: string }): BraidState {
    operationId(input.operationId, 'focus-run')
    const run = this.#state.runs.find((candidate) => candidate.id === input.runId)
    if (!run) throw new AppError('UNKNOWN_RUN', `Run ${input.runId} is unknown`)
    if (
      this.#state.focusedRunId === run.id &&
      this.#state.conversationId === run.conversationId &&
      this.#state.branchId === run.branchId
    )
      return this.state()
    this.#commit({
      kind: 'run.focused',
      runId: run.id,
      selection: { conversationId: run.conversationId, branchId: run.branchId },
    })
    return this.state()
  }

  canCancel(): boolean {
    const runId = this.#state.activeRunId
    const run = runId ? this.#state.runs.find((candidate) => candidate.id === runId) : undefined
    const abort = runId ? this.#ledger.getAbort(runId) : undefined
    return Boolean(
      run &&
        isStoppableRun(run) &&
        run.status !== 'cancelling' &&
        run.capabilities.controls.cancel &&
        (abort || run.status === 'unknown') &&
        this.#ledger.controlForRun(run.id, 'cancel') === undefined,
    )
  }

  canRespondToInteractions(runId?: string): boolean {
    return this.#interactions.canRespond(runId)
  }

  async detachRun(input: {
    readonly operationId: string
    readonly runId?: string
  }): Promise<ControlReceipt> {
    return detachRun(this.#portViews.control, {
      ...input,
      operationId: operationId(input.operationId, 'detach'),
    })
  }

  async respondInteraction(input: {
    readonly operationId: string
    readonly runId: string
    readonly interactionId: string
    readonly response: InteractionResponse
  }): Promise<InteractionReceipt> {
    return this.#interactions.respond({
      ...input,
      operationId: operationId(input.operationId, 'respond-interaction'),
    })
  }

  async #executeControl(
    input: ControlEffectRequest,
    options: import('./application-ports.js').ControlDispatchOptions = {},
  ): Promise<import('../ports/execution.js').ControlAcknowledgement> {
    return executeControlEffect({
      effects: this.#effects,
      execution: this.#execution,
      request: input,
      owner: this.#controlOwner,
      timeoutMs: input.control === 'steer' ? this.#steerTimeoutMs : this.#cancelTimeoutMs,
      whenDurable: () => this.whenDurable(),
      ...(input.control !== 'steer'
        ? {}
        : {
            trackLateSettlement: (task: Promise<void>) => {
              this.#lateSteers.add(task)
              void task.finally(() => this.#lateSteers.delete(task))
            },
          }),
      canSettleLate: () => !this.#lifecycle.isClosed(),
      onLateSettlement: options.onLateSettlement,
    })
  }

  reconnectRun(input: ReconnectInput): Promise<BraidState> {
    if (this.readOnly) return Promise.reject(readOnlyRefusal())
    return this.#activeReconnects.run(input, (attempt) => {
      if (this.#journal.runOwnership?.claim(input.runId) === false)
        throw new AppError('RUN_OWNED', 'Another live Braid process owns this run')
      return reconnectRun(this.#portViews.replay, attempt).then((state) => {
        // The turn's own end goes on itself; a run followed again after a restart ends here.
        void continueAfterRun(this.#portViews.executionRun, input.runId).catch(() => undefined)
        return state
      })
    })
  }

  async reconcileRun(input: ReconcileInput): Promise<BraidState> {
    const statusNow = () => this.#state.runs.find((run) => run.id === input.runId)?.status
    const followed = statusNow() !== 'unknown' && statusNow() !== 'detached'
    const state = await reconcileRun(this.#portViews.replay, input)
    // Nothing follows a lost or detached run, so one found still working is followed again to its end.
    const found = statusNow()
    if (!followed && found !== undefined && isLiveRunStatus(found))
      ActiveReconnects.reattach(input.runId, (attempt) => this.reconnectRun(attempt))
    return state
  }

  async continueNative(input: {
    readonly operationId: string
    readonly text: string
    readonly attachments?: SendInput['attachments']
    readonly runId?: string
  }): Promise<SendReceipt> {
    const source =
      input.runId === undefined ? undefined : this.#state.runs.find((run) => run.id === input.runId)
    if (input.runId !== undefined && source === undefined)
      throw new AppError('UNKNOWN_RUN', 'The native continuation run is unavailable')
    const configuration = effectiveRunConfiguration(
      this.#state,
      () => this.runtimeSelection.profile(),
      source === undefined
        ? {}
        : { conversationId: source.conversationId, branchId: source.branchId },
    )
    return continueNative(this.#portViews.nativeContinuation, {
      profile: configuration.profile,
      ...input,
      operationId: operationId(input.operationId, 'continue'),
      ...(configuration.connectionId === undefined
        ? {}
        : { connectionId: configuration.connectionId }),
    })
  }

  shutdown(input: {
    readonly operationId: string
    readonly mode?: 'wait' | 'detach' | 'cancel'
  }): ShutdownReceipt {
    const opId = operationId(input.operationId, 'shutdown')
    return shutdownApplication({
      operationId: opId,
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      state: () => this.#state,
      ownsRun: (runId) => this.#journal.runOwnership?.owns(runId) ?? true,
      ledger: this.#ledger,
      commit: (event) => {
        // A viewer that leaves records nothing; it owns no run to cancel or detach.
        if (!this.readOnly) this.#commit(event)
      },
      cancelRun: (value) => this.cancelRun(value),
      detachRun: (value) => this.detachRun(value),
      waitForIdle: () => this.waitForIdle(),
    })
  }

  async waitForIdle(): Promise<BraidState> {
    return waitForIdle(this.#portViews.status, (id) => this.#journal.runOwnership?.owns(id) ?? true)
  }

  close(): Promise<void> {
    void this.#follower?.stop()
    return this.#lifecycle.close(() => this.#closeStorage())
  }

  async #closeStorage(): Promise<void> {
    let failure: unknown
    try {
      await this.#follower?.stop()
      await this.#lifecycle.settleActive({
        runIds: this.#activeRunIds(),
        shouldSettleRun: (runId) => {
          const run = this.#state.runs.find((candidate) => candidate.id === runId)
          return run !== undefined && isLiveRunStatus(run.status)
        },
        timeoutMs: this.#cancelTimeoutMs,
        cancel: (runId) => this.#cancelForClose(runId),
        markUnknown: (runId) => this.#markRunUnknownAfterCloseDeadline(runId),
      })
      if (!(await boundedDrain(this.#lateSteers, DEFAULT_STEER_TIMEOUT_MS)))
        throw new AppError('CONTROL_OUTCOME_UNKNOWN', 'A pending steer did not settle before close')
      await this.#automationReconciliation
      await this.#interactions.whenIdle()
      await this.whenDurable()
    } catch (error) {
      failure = error
    } finally {
      await this.#journal.close?.()
    }
    if (failure !== undefined) throw failure
  }

  ingestRuntimeEvent(envelope: RuntimeEventEnvelope): RuntimeEventIngestionResult {
    return this.#portViews.ingestion.ingestRuntimeEvent(envelope) as RuntimeEventIngestionResult
  }

  admit(
    input: ExecuteTurnInput,
    conversationId: string,
    branchId: string,
    contextTransfer?: ContextTransferReceipt,
    turnId?: string,
    contextPlanDigest?: string,
    nativeContextBoundaryProof?: NativeContextBoundaryProof,
  ): RunAdmissionReceipt {
    this.#assertAdmissionOpen()
    return admitRun(
      this.#portViews.admission,
      { ...input, operationId: operationId(input.operationId, 'admit') },
      conversationId,
      branchId,
      contextTransfer,
      turnId,
      contextPlanDigest,
      nativeContextBoundaryProof,
    )
  }

  #recordEffect(record: import('../ports/effect-storage.js').EffectRecord): void {
    this.#commit({ kind: 'effect.upserted', effect: projectEffectRecord(record) })
  }

  #commit(event: BraidEvent): void {
    this.#assertNotClosed()
    commitEvent(this.#transition, event)
  }

  #commitAndWait(event: BraidEvent): Promise<void> {
    this.#assertNotClosed()
    return commitEventAndWait(this.#transition, event)
  }

  #commitAndWaitRecovery(event: BraidEvent): Promise<void> {
    if (this.#lifecycle.isClosed()) return Promise.resolve()
    return commitEventAndWaitRecovery(this.#transition, event)
  }

  #assertAdmissionOpen(): void {
    if (!this.#lifecycle.acceptsAdmission())
      throw new AppError('APPLICATION_CLOSING', 'Braid is closing and cannot admit a new run')
  }

  #assertNotClosed(): void {
    if (this.#lifecycle.isClosed())
      throw new AppError('APPLICATION_CLOSED', 'Braid is closed and cannot commit events')
  }

  #trackOperation(receipt: SendReceipt): void {
    this.#lifecycle.track({ runId: receipt.runId, completion: receipt.completion })
  }

  #activeRunIds(): readonly string[] {
    return this.#state.runs
      .filter(
        (run) => isLiveRunStatus(run.status) && (this.#journal.runOwnership?.owns(run.id) ?? true),
      )
      .map((run) => run.id)
  }

  async #cancelForClose(runId: string): Promise<void> {
    const run = this.#state.runs.find((candidate) => candidate.id === runId)
    if (run === undefined || !isStoppableRun(run)) return
    const receipt = await this.cancelRun({
      operationId: `operation-close-${runId}`,
      runId,
      reason: 'Braid is shutting down',
      terminalStatus: 'aborted',
      legacy: true,
    })
    await receipt.completion
  }

  async #markRunUnknownAfterCloseDeadline(runId: string): Promise<void> {
    this.#ledger.getAbort(runId)?.abort(new Error('Application close deadline exceeded'))
    const run = this.#state.runs.find((candidate) => candidate.id === runId)
    if (run === undefined || isTerminal(run.status)) return
    await this.#commitAndWaitRecovery({
      kind: 'run.unknown',
      runId,
      detail: 'Application close deadline exceeded before the run settled',
    })
  }
}
