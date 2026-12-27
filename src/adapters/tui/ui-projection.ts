import type {
  InteractionRequest,
  InteractionOutcome as ProtocolInteractionOutcome,
} from '@tangle-network/agent-interface'
import { sentFindingsInTurnText } from '../../app/conversation-context.js'
import { messagesVisibleOnBranch } from '../../app/conversation-visibility.js'
import { selectedRunConfiguration } from '../../app/effective-run-configuration.js'
import { profileModelSettings } from '../../app/profile-model-settings.js'
import { isSensitiveFieldName } from '../../domain/bounded-structured.js'
import type { BraidEventEnvelope } from '../../domain/events.js'
import { interactionRemainingMs, interactionRequestedAt } from '../../domain/interaction-timeout.js'
import { runOutcomeDetail } from '../../domain/provider-values.js'
import { runnerCommandsForBranch } from '../../domain/runner-commands.js'
import { isSettled } from '../../domain/settled-records.js'
import { activeRunForBranch, type BraidState, isActiveRunStatus } from '../../domain/state.js'
import { turnTranscriptText } from '../../domain/turn-input.js'
import {
  attentionViewFor,
  conversationAttentionViewFor,
} from '../../views/shared/attention-projection.js'
import { costWording } from '../../views/shared/cost-presentation.js'
import { environmentView } from '../../views/shared/environment-presentation.js'
import type { UiEvent } from '../../views/shared/intents.js'
import type {
  ActivityItemView,
  GraphNodeView,
  HeadlessState,
  InteractionOutcome,
  InteractionView,
  MessageView,
  QueuedInputView,
  RunnerCommandView,
  RunView,
  TranscriptPartView,
  ViewStatus,
  WorkStripItemView,
} from '../../views/shared/models.js'
import { freezeView } from '../../views/shared/models.js'
import { childTaskViews } from '../../views/shared/native-child-activity.js'
import { runnerDisplayName } from '../../views/shared/runner-display-name.js'
import {
  boundVisibleText,
  redactStructuredValue,
  sanitizeTerminalText,
} from '../../views/shared/sanitize.js'
import { queryActivity } from '../../views/shared/semantic-activity.js'
import { queryGraph } from '../../views/shared/semantic-graph.js'
import {
  projectSemanticEvent,
  semanticInteractionRequest,
  semanticPart,
} from '../../views/shared/semantic-projection.js'
import {
  type GraphQueryResult,
  viewStatusForSemanticStatus,
} from '../../views/shared/semantic-query-types.js'
import { sessionUsageFor, usageForRun } from '../../views/shared/usage-projection.js'
import { analysisReviewFor } from './analysis-review-projection.js'

export const MAX_VISIBLE_MESSAGES = 200
export const MAX_VISIBLE_RUNS = 500

const ALL_PROTOCOL_INTERACTION_OUTCOMES = [
  'accepted',
  'declined',
  'cancelled',
] as const satisfies readonly ProtocolInteractionOutcome[]

export function statusFor(state: BraidState): ViewStatus {
  const active = activeRunForBranch(state, state.conversationId, state.branchId)
  if (active) return viewStatusForRun(active.status)
  const status = state.runs
    .filter((run) => run.conversationId === state.conversationId && run.branchId === state.branchId)
    .at(-1)?.status
  if (!status) return state.messages.length === 0 ? 'empty' : 'ready'
  switch (status) {
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'aborted':
      return 'cancelled'
    case 'blocked':
    case 'waiting':
      return 'waiting'
    case 'prepared':
    case 'starting':
      return 'starting'
    case 'running':
    case 'streaming':
      return 'running'
    case 'reconnecting':
      return 'reconnecting'
    case 'cancelling':
      return 'cancelling'
    case 'detached':
      return 'detached'
    case 'cancelled':
      return 'cancelled'
    case 'expired':
      return 'expired'
    case 'unknown':
      return 'unknown'
    default:
      return 'unknown'
  }
}

function statusForRun(_state: BraidState, run: BraidState['runs'][number]): ViewStatus {
  return viewStatusForRun(run.status)
}

function viewStatusForRun(status: BraidState['runs'][number]['status']): ViewStatus {
  switch (status) {
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'aborted':
      return 'cancelled'
    case 'blocked':
    case 'waiting':
      return 'waiting'
    case 'prepared':
    case 'starting':
      return 'starting'
    case 'running':
    case 'streaming':
      return 'running'
    case 'reconnecting':
      return 'reconnecting'
    case 'cancelling':
      return 'cancelling'
    case 'detached':
      return 'detached'
    case 'cancelled':
      return 'cancelled'
    case 'expired':
      return 'expired'
    default:
      return 'unknown'
  }
}

/**
 * An unattended agent's approvals come from the policy its owner chose, one before nearly every tool
 * call. The tool's own card says what became of it, so the transcript leaves these out; the run's
 * activity keeps each one.
 */
const ANSWERED_BY_POLICY = 'INTERACTION_ANSWERED_BY_POLICY'

type MessagePart = BraidState['messages'][number]['parts'][number]
const partViews = new WeakMap<
  MessagePart,
  { readonly visibleText: string | undefined; readonly view: TranscriptPartView }
>()

/** A settled part cannot change, so its text is redacted and bounded once and not on every frame. */
function partView(part: MessagePart, visibleText: string | undefined): TranscriptPartView {
  if (!isSettled(part)) return semanticPart(part, visibleText)
  const known = partViews.get(part)
  if (known !== undefined && known.visibleText === visibleText) return known.view
  const view = semanticPart(part, visibleText)
  partViews.set(part, { visibleText, view })
  return view
}

function partFor(
  message: BraidState['messages'][number],
  visibleMessageText: string,
): TranscriptPartView[] {
  const parts = message.parts
    .filter((part) => part.kind !== 'warning' || part.status !== ANSWERED_BY_POLICY)
    .map((part) =>
      partView(
        part,
        part.kind === 'text' && part.text === message.text ? visibleMessageText : undefined,
      ),
    )
  if (parts.length > 0) return parts
  return visibleMessageText
    ? [
        {
          id: `${message.id}:text`,
          kind: 'text' as const,
          text: visibleMessageText,
          status: message.status === 'streaming' ? ('running' as const) : ('complete' as const),
        },
      ]
    : []
}

function messagesFor(
  state: BraidState,
  options: { readonly completeText?: boolean } = {},
): MessageView[] {
  const branchExists = state.branches.some((branch) => branch.id === state.branchId)
  const visible = branchExists ? messagesVisibleOnBranch(state, state.branchId) : state.messages
  const runs = new Map(state.runs.map((run) => [run.id, run]))
  const sentFindings = new Map<string, string[]>()
  for (const attachment of state.analysisAttachments) {
    if (attachment.destinationBranchId !== state.branchId || attachment.sourceRunId === undefined)
      continue
    const runId = String(attachment.sourceRunId)
    sentFindings.set(runId, [
      ...(sentFindings.get(runId) ?? []),
      ...attachment.selectedFindings.map((finding) => sanitizeTerminalText(finding.text)),
    ])
  }
  return visible.slice(-MAX_VISIBLE_MESSAGES).map((message) => {
    // Canonical message text is sanitized and byte-bounded before it enters state.
    // The terminal keeps that complete value so history navigation can restore it;
    // headless snapshots retain the smaller display projection by default.
    const text = options.completeText ? message.text : boundVisibleText(message.text)
    const run = message.role === 'assistant' && message.runId ? runs.get(message.runId) : undefined
    const outcome = run === undefined ? undefined : runOutcomeDetail(run)
    const continuedOn = run === undefined ? undefined : runnerSwitchLine(run)
    const childTasks = run === undefined ? [] : childTaskViews(run)
    const carried = message.role === 'user' ? sentFindingsInTurnText(message.text) : undefined
    return Object.freeze({
      id: message.id,
      role: message.role,
      text,
      status:
        message.status === 'aborted'
          ? ('cancelled' as const)
          : message.status === 'incomplete'
            ? ('incomplete' as const)
            : message.status,
      ...(message.runId ? { runId: message.runId } : {}),
      parts: Object.freeze(partFor(message, text)),
      ...(message.partsTruncated ? { partsTruncated: true } : {}),
      ...(outcome === undefined ? {} : { outcome: sanitizeTerminalText(outcome) }),
      ...(continuedOn === undefined ? {} : { continuedOn }),
      ...(childTasks.length === 0 ? {} : { childTasks: Object.freeze(childTasks) }),
      ...(message.role === 'assistant' && message.runId && sentFindings.has(message.runId)
        ? { reviewFindings: Object.freeze(sentFindings.get(message.runId) ?? []) }
        : {}),
      ...(carried === undefined
        ? {}
        : {
            sentFindings: Object.freeze({
              findings: Object.freeze(carried.findings.map((finding) => boundVisibleText(finding))),
              typed: boundVisibleText(carried.typed),
            }),
          }),
    })
  })
}

/** A turn on the same branch that carried this conversation into a newly selected agent. */
function runnerSwitchLine(run: BraidState['runs'][number]): string | undefined {
  const transfer = run.receipt.requested.portableContextTransferReceipt
  if (transfer === undefined || transfer.source.branchId !== run.branchId) return undefined
  const runner = run.receipt.requested.runner
  const agent = runner === undefined ? 'the selected agent' : runnerDisplayName(runner)
  return sanitizeTerminalText(`Continued on ${agent} with this conversation`)
}

export function runViews(state: BraidState): RunView[] {
  return state.runs.slice(-MAX_VISIBLE_RUNS).map((run) => {
    const outcomeDetail = runOutcomeDetail(run)
    const elapsed = completedRunDurationMs(run)
    const profile = run.receipt.requested.profile
    const modelSettings = profileModelSettings(profile)
    const runner = run.receipt.requested.runner ?? run.receipt.provider
    const model = run.model ?? run.receipt.requested.model
    const connectionId = run.connectionId === undefined ? undefined : String(run.connectionId)
    const connection =
      connectionId === undefined
        ? undefined
        : state.connections.find((candidate) => String(candidate.id) === connectionId)
    return Object.freeze({
      id: run.id,
      turnId: run.turnId,
      conversationId: String(run.conversationId),
      branchId: String(run.branchId),
      operationId: run.operationId,
      status: statusForRun(state, run),
      ...(outcomeDetail === undefined
        ? {}
        : { outcomeDetail: sanitizeTerminalText(outcomeDetail) }),
      ...(profile.name === undefined ? {} : { profileName: sanitizeTerminalText(profile.name) }),
      profileDigest: sanitizeTerminalText(run.receipt.profileDigest),
      ...(model === undefined ? {} : { model: sanitizeTerminalText(model) }),
      ...(modelSettings.reasoningEffort === undefined
        ? {}
        : { effort: sanitizeTerminalText(modelSettings.reasoningEffort) }),
      ...(modelSettings.maxVisibleOutputTokens === undefined
        ? {}
        : { maxVisibleOutputTokens: modelSettings.maxVisibleOutputTokens }),
      ...(modelSettings.maxReasoningTokens === undefined
        ? {}
        : { maxReasoningTokens: modelSettings.maxReasoningTokens }),
      ...(modelSettings.maxTotalOutputTokens === undefined
        ? {}
        : { maxTotalOutputTokens: modelSettings.maxTotalOutputTokens }),
      ...(run.error ? { error: sanitizeTerminalText(run.error) } : {}),
      ...(run.lastCursor ? { cursor: sanitizeTerminalText(run.lastCursor) } : {}),
      ...(run.providerSessionId
        ? { providerSessionId: sanitizeTerminalText(run.providerSessionId) }
        : {}),
      ...(run.harnessSessionId
        ? { harnessSessionId: sanitizeTerminalText(run.harnessSessionId) }
        : {}),
      ...(run.receipt.requestedSessionId === undefined
        ? {}
        : { requestedSessionId: sanitizeTerminalText(run.receipt.requestedSessionId) }),
      usage: usageForRun(
        run,
        elapsed === undefined || !Number.isFinite(elapsed) || elapsed < 0 ? undefined : elapsed,
      ),
      ...(runner === undefined ? {} : { runner: sanitizeTerminalText(runner) }),
      ...(run.receipt.provider === undefined
        ? {}
        : { provider: sanitizeTerminalText(run.receipt.provider) }),
      ...(connectionId === undefined ? {} : { connectionId }),
      ...(connectionId === undefined
        ? {}
        : {
            connection: sanitizeTerminalText(connection?.name ?? connectionId),
          }),
      ...(run.environmentId === undefined ? {} : { environmentId: String(run.environmentId) }),
      completeness: completenessFor(state, run),
      ...(run.contentBytes === undefined ? {} : { contentBytes: run.contentBytes }),
      ...(run.contentTruncated ? { contentTruncated: true } : {}),
      ...(run.activityTruncated ? { activityTruncated: true } : {}),
      ...(run.eventDetailsTruncated ? { eventDetailsTruncated: true } : {}),
      ...(run.interactionsTruncated ? { interactionsTruncated: true } : {}),
    })
  })
}

/** Projects the compact multi-run strip without widening the transcript layout. */
export function workStripFor(state: BraidState): readonly WorkStripItemView[] | undefined {
  const runs = state.runs.filter((run) => isActiveRunStatus(run.status))
  const queued = state.queuedInputs.flatMap((entry) => {
    const run = state.runs.find((candidate) => candidate.id === entry.runId)
    return run === undefined ? [] : [{ entry, run }]
  })
  const focusedRunId = state.focusedRunId ?? state.activeRunId
  const branchesByConversation = new Map<string, Set<string>>()
  for (const run of [...runs, ...queued.map(({ run }) => run)]) {
    const branches = branchesByConversation.get(run.conversationId) ?? new Set<string>()
    branches.add(run.branchId)
    branchesByConversation.set(run.conversationId, branches)
  }
  const labelFor = (run: BraidState['runs'][number]): string => {
    const title = state.conversations.find((item) => item.id === run.conversationId)?.title
    const label = branchLabel(state, String(run.branchId))
    if (title === undefined) return label
    const safeTitle = sanitizeTerminalText(title)
    return (branchesByConversation.get(run.conversationId)?.size ?? 0) > 1
      ? `${safeTitle} / ${label}`
      : safeTitle
  }
  const items: WorkStripItemView[] = runs.map((run) => ({
    id: run.id,
    runId: run.id,
    conversationId: String(run.conversationId),
    branchId: String(run.branchId),
    label: labelFor(run),
    state: viewStatusForRun(run.status),
    ...(run.receipt.requested.runner === undefined
      ? {}
      : { runner: sanitizeTerminalText(run.receipt.requested.runner) }),
    ...(run.model === undefined ? {} : { model: sanitizeTerminalText(run.model) }),
    interactionCount: run.interactions.filter((item) => item.status === 'pending').length,
    focused: run.id === focusedRunId,
    actions: {
      switch: true,
      ask: run.complete && (run.status === 'completed' || run.status === 'failed'),
      steer: run.capabilities.controls.steer,
      cancel: run.capabilities.controls.cancel,
    },
  }))
  for (const { entry, run } of queued) {
    items.push({
      id: entry.operationId,
      runId: run.id,
      conversationId: String(run.conversationId),
      branchId: String(run.branchId),
      label: labelFor(run),
      state: 'queued',
      ...(run.receipt.requested.runner === undefined
        ? {}
        : { runner: sanitizeTerminalText(run.receipt.requested.runner) }),
      ...(run.model === undefined ? {} : { model: sanitizeTerminalText(run.model) }),
      interactionCount: run.interactions.filter((item) => item.status === 'pending').length,
      focused: false,
      queueOperationId: entry.operationId,
      actions: {
        switch: true,
        ask: run.complete && (run.status === 'completed' || run.status === 'failed'),
        steer: false,
        cancel: false,
      },
    })
  }
  return items.length < 2 ? undefined : Object.freeze(items)
}

function completenessFor(
  state: BraidState,
  run: BraidState['runs'][number],
): RunView['completeness'] {
  if (run.status === 'unknown') return 'unknown'
  if (state.missingHistory.some((range) => range.runId === run.id)) return 'missing-history'
  if (run.status === 'failed') return 'failed'
  if (!run.complete) return run.status === 'streaming' ? 'incomplete' : 'incomplete'
  if (!run.capabilities.events.stableIdentity && !run.capabilities.streaming.replay)
    return 'unavailable'
  return 'complete'
}

export function interactionViews(state: BraidState, now = Date.now()): InteractionView[] {
  const views: Array<Omit<InteractionView, 'queueTotal'>> = []
  for (const run of state.runs) {
    for (const item of run.interactions) {
      if (item.status !== 'pending') continue
      const request = item.request
      const fields = Array.isArray(request.answerSpec?.fields) ? request.answerSpec.fields : []
      const answerSpec = answerSpecFor(fields, request.kind)
      const subject = request.subject
        ? {
            type: request.subject.type,
            title: sanitizeTerminalText(
              request.subject.type === 'tool'
                ? request.subject.toolName
                : request.subject.type === 'file'
                  ? request.subject.path
                  : request.subject.type === 'command'
                    ? request.subject.command
                    : request.subject.uri,
            ),
          }
        : undefined
      const requesterProfile =
        run.receipt.requested.profile.name ?? state.profile.name ?? 'unnamed profile'
      const requesterRunner = run.receipt.requested.runner ?? run.receipt.requested.profile.harness
      const remainingMs = interactionRemainingMs(
        request.timeoutMs,
        interactionRequestedAt(item),
        run.startedAt,
        now,
      )
      views.push({
        runId: run.id,
        interactionId: request.id,
        profileName: sanitizeTerminalText(requesterProfile),
        ...(requesterRunner === undefined ? {} : { runner: sanitizeTerminalText(requesterRunner) }),
        kind: sanitizeTerminalText(request.kind),
        prompt: sanitizeTerminalText(request.body ?? request.title),
        ...(subject === undefined ? {} : { subject }),
        answerSpec,
        allowedOutcomes: allowedOutcomesFor(request),
        responseScopes: (request.responseScopes ?? ['interaction']).map((scope) =>
          scope === 'interaction' ? 'once' : scope,
        ),
        ...(remainingMs === undefined ? {} : { remainingMs }),
        queuePosition: views.length,
        secret: fields.some((field) => field.type === 'secret' || isSensitiveFieldName(field.name)),
        ...(run.providerSessionId === undefined ? {} : { providerSession: run.providerSessionId }),
      })
    }
  }
  return views.map((view) => ({ ...view, queueTotal: views.length }))
}

function answerSpecFor(
  fields: ReturnType<typeof fieldsOf>,
  kind: string,
): NonNullable<InteractionView['answerSpec']> {
  const field = fields.length === 1 ? fields[0] : undefined
  if (fields.length > 1) {
    return {
      kind: 'form',
      fields: fields.slice(0, 64).map((candidate) => ({
        name: sanitizeTerminalText(candidate.name),
        label: sanitizeTerminalText(candidate.label),
        type:
          candidate.type === 'text' && isSensitiveFieldName(candidate.name)
            ? 'secret'
            : candidate.type,
        required: candidate.required ?? false,
        ...(candidate.type === 'select'
          ? {
              options: candidate.options.slice(0, 128).map((option) => ({
                value: sanitizeTerminalText(option.value),
                label: sanitizeTerminalText(option.label),
              })),
            }
          : {}),
        ...(candidate.type === 'number' && candidate.min !== undefined
          ? { minimum: candidate.min }
          : {}),
        ...(candidate.type === 'number' && candidate.max !== undefined
          ? { maximum: candidate.max }
          : {}),
      })),
    }
  }
  if (!field) return { kind: 'unknown', label: `${kind} response`, safeToCancel: true }
  switch (field.type) {
    case 'text':
      return {
        kind: 'text',
        required: field.required ?? false,
        secret: isSensitiveFieldName(field.name),
      }
    case 'number':
      return {
        kind: 'number',
        required: field.required ?? false,
        ...(field.min === undefined ? {} : { minimum: field.min }),
        ...(field.max === undefined ? {} : { maximum: field.max }),
      }
    case 'boolean':
      return {
        kind: 'boolean',
        required: field.required ?? false,
        ...(field.default === undefined ? {} : { defaultValue: field.default }),
      }
    case 'select':
      return {
        kind: 'select',
        required: field.required ?? false,
        options: field.options.slice(0, 128).map((option) => ({
          value: sanitizeTerminalText(option.value),
          label: sanitizeTerminalText(option.label),
        })),
      }
    case 'secret':
      return { kind: 'secret', required: field.required ?? false }
    default:
      return { kind: 'unknown', label: `${kind} response`, safeToCancel: true }
  }
}

function allowedOutcomesFor(request: InteractionRequest): readonly InteractionOutcome[] {
  const outcomes = request.allowedOutcomes ?? ALL_PROTOCOL_INTERACTION_OUTCOMES
  return outcomes.map(uiOutcomeForProtocolOutcome)
}

function uiOutcomeForProtocolOutcome(outcome: ProtocolInteractionOutcome): InteractionOutcome {
  switch (outcome) {
    case 'accepted':
      return 'accept'
    case 'declined':
      return 'reject'
    case 'cancelled':
      return 'cancel'
  }
}

function fieldsOf(request: BraidState['runs'][number]['interactions'][number]['request']) {
  return Array.isArray(request.answerSpec?.fields) ? request.answerSpec.fields : []
}

/** The runner's advertised slash commands for the branch in view, safe to draw. */
export function runnerCommandViews(
  state: BraidState,
): Pick<HeadlessState, 'runnerCommands' | 'runnerCommandsUnavailableReason'> {
  const { commands, unavailableReason } = runnerCommandsForBranch(
    state,
    state.conversationId,
    state.branchId,
  )
  const runnerCommands: RunnerCommandView[] = commands.map((command) => ({
    name: command.name,
    ...(command.description === undefined
      ? {}
      : { description: sanitizeTerminalText(command.description) }),
    ...(command.argumentHint === undefined
      ? {}
      : { argumentHint: sanitizeTerminalText(command.argumentHint) }),
    ...(command.source === undefined ? {} : { source: sanitizeTerminalText(command.source) }),
  }))
  return {
    runnerCommands: Object.freeze(runnerCommands),
    ...(unavailableReason === undefined
      ? {}
      : { runnerCommandsUnavailableReason: unavailableReason }),
  }
}

function queueViews(state: BraidState): readonly QueuedInputView[] {
  return state.queuedInputs.map((entry) => {
    const run = state.runs.find((candidate) => candidate.id === entry.runId)
    const reason = run === undefined ? undefined : queuedReason(run)
    return {
      operationId: entry.operationId,
      runId: entry.runId,
      text: sanitizeTerminalText(turnTranscriptText(entry.text, entry.attachments)),
      position: entry.position,
      status:
        run?.status === 'unknown'
          ? ('unknown' as const)
          : state.missingHistory.some((range) => range.runId === entry.runId)
            ? ('blocked' as const)
            : ('queued' as const),
      ...(reason === undefined ? {} : { reason: sanitizeTerminalText(reason) }),
    }
  })
}

/** Why a message waits for longer than the turn a person can see working; undefined while it does. */
function queuedReason(run: BraidState['runs'][number]): string | undefined {
  // A message also waits behind a lost run: until its end is known, its runner may still work.
  if (run.status === 'reconnecting' || run.status === 'unknown') {
    const latest = run.activity.findLast(
      (item) => item.type === 'lifecycle' && item.label === run.status,
    )
    // Without a reason of its own the activity carries only the cursor to replay from.
    return latest?.detail === undefined || latest.detail === run.lastCursor
      ? 'Braid is reconnecting to the turn'
      : latest.detail
  }
  if (run.backgroundWait === undefined || !isActiveRunStatus(run.status)) return undefined
  const { toolName, since } = run.backgroundWait
  return `the runner has not taken it yet; ${toolName} has run in the background since ${since.slice(11, 16)} UTC`
}

export function activityFor(state: BraidState): ActivityItemView[] {
  const workers = new Map(state.workers.map((worker) => [String(worker.id), worker] as const))
  const analyses = new Map(
    state.analyses.map((analysis) => [String(analysis.id), analysis] as const),
  )
  const workerDepth = new Map<string, number>()
  const runs = new Map(state.runs.map((run) => [String(run.id), run] as const))
  return queryActivity(state, { limit: MAX_VISIBLE_RUNS }).activity.map((item) => {
    const run = item.runId === undefined ? undefined : runs.get(item.runId)
    const worker = item.entityType === 'worker' ? workers.get(item.entityId ?? '') : undefined
    const analysis = item.entityType === 'analysis' ? analyses.get(item.entityId ?? '') : undefined
    const parentId =
      item.parentId ??
      (worker?.parentRuntimeRef !== undefined && worker.parentWorkerId === undefined
        ? undefined
        : (worker?.parentWorkerId ?? worker?.supervisorId))
    const depth =
      item.depth ??
      (item.entityType === 'supervisor'
        ? 0
        : item.entityType === 'worker' && item.entityId !== undefined
          ? depthForWorker(item.entityId, workers, workerDepth)
          : undefined)
    return {
      id: item.id,
      kind: item.kind,
      title: item.title,
      status:
        item.kind === 'native-child' && item.status === 'started'
          ? 'starting'
          : run !== undefined && item.entityType === 'run'
            ? statusForRun(state, run)
            : viewStatusForSemanticStatus(item.status),
      ...(item.detail === undefined ? {} : { detail: item.detail }),
      ...(item.elapsedMs === undefined ? {} : { elapsedMs: item.elapsedMs }),
      ...(item.startedAt === undefined ? {} : { startedAt: item.startedAt }),
      occurredAt: item.occurredAt,
      ...(item.sourceEventId === undefined ? {} : { sourceEventId: item.sourceEventId }),
      ...(item.runId === undefined ? {} : { runId: item.runId }),
      ...(item.entityType === undefined ? {} : { entityType: item.entityType }),
      ...(item.entityId === undefined ? {} : { entityId: item.entityId }),
      ...(parentId === undefined ? {} : { parentId: String(parentId) }),
      ...(depth === undefined ? {} : { depth }),
      ...(worker === undefined ? {} : { supervisorId: String(worker.supervisorId) }),
      ...(analysis === undefined
        ? {}
        : {
            analysisReview: analysisReviewFor(state, analysis),
          }),
    }
  })
}

function depthForWorker(
  workerId: string,
  workers: ReadonlyMap<string, BraidState['workers'][number]>,
  memo: Map<string, number>,
): number {
  const known = memo.get(workerId)
  if (known !== undefined) return known
  const path: string[] = []
  const seen = new Set<string>()
  let cursor: string | undefined = workerId
  let depth = 0
  while (cursor !== undefined) {
    const previous = memo.get(cursor)
    if (previous !== undefined) {
      depth = previous
      break
    }
    if (seen.has(cursor) || path.length >= 256) break
    seen.add(cursor)
    path.push(cursor)
    cursor = workers.get(cursor)?.parentWorkerId
  }
  for (let index = path.length - 1; index >= 0; index -= 1) {
    depth += 1
    const id = path[index]
    if (id !== undefined) memo.set(id, depth)
  }
  return memo.get(workerId) ?? 1
}

/**
 * Names a branch for people. Branch records carry no name, so the label is derived:
 * a conversation's first branch is "main" and later ones are "branch 2", "branch 3"
 * and so on, in creation order.
 */
export function branchLabel(state: Pick<BraidState, 'branches'>, branchId: string): string {
  const branch = state.branches.find((candidate) => String(candidate.id) === branchId)
  if (branch === undefined) return 'branch'
  const index = conversationBranches(state, String(branch.conversationId)).findIndex(
    (candidate) => String(candidate.id) === branchId,
  )
  return index <= 0 ? 'main' : `branch ${index + 1}`
}

/** The label the next branch created in a conversation receives. */
export function nextBranchLabel(
  state: Pick<BraidState, 'branches'>,
  conversationId: string,
): string {
  return `branch ${conversationBranches(state, conversationId).length + 1}`
}

function conversationBranches(
  state: Pick<BraidState, 'branches'>,
  conversationId: string,
): BraidState['branches'] {
  return state.branches
    .filter((branch) => String(branch.conversationId) === conversationId)
    .toSorted((left, right) =>
      left.createdAt === right.createdAt
        ? String(left.id).localeCompare(String(right.id))
        : left.createdAt.localeCompare(right.createdAt),
    )
}

const GRAPH_TITLE_COLUMNS = 60

/**
 * The semantic query titles nodes by id ("run run-…") for headless readers. The
 * terminal names them by what a person recognizes: the branch label, the message
 * that started a turn, the runner of a run, or the question an analysis asked.
 */
function graphTitleFor(state: BraidState, node: GraphQueryResult['nodes'][number]): string {
  const generic = node.title.toLocaleLowerCase() === `${node.type} ${node.id}`.toLocaleLowerCase()
  switch (node.type) {
    case 'branch':
      return branchLabel(state, node.id)
    case 'turn': {
      const turn = state.turns.find((candidate) => String(candidate.id) === node.id)
      const text = turn === undefined ? undefined : messageTextFor(state, turn.userMessageId)
      return text ?? (generic ? 'turn' : node.title)
    }
    case 'run': {
      // An execution observation records a run node titled only "Run".
      if (!generic && node.title.trim().toLocaleLowerCase() !== 'run') return node.title
      const run = state.runs.find((candidate) => String(candidate.id) === node.id)
      const runner = run?.receipt.requested.runner ?? run?.receipt.provider
      return runner === undefined ? 'run' : `${runnerDisplayName(sanitizeTerminalText(runner))} run`
    }
    case 'analysis': {
      const analysis = state.analyses.find((candidate) => String(candidate.id) === node.id)
      const question = analysis?.question?.trim()
      if (question) return oneLine(question)
      return generic ? 'analysis' : node.title
    }
    default:
      return generic ? node.type : node.title
  }
}

/** The branch a fork continues and the turn it starts after, titled by its message. */
function forkedFromFor(
  state: BraidState,
  branchId: string,
): GraphNodeView['forkedFrom'] | undefined {
  const source = state.branches.find((candidate) => String(candidate.id) === branchId)?.source
  if (source === undefined) return undefined
  const throughMessage =
    source.throughMessageId === undefined
      ? undefined
      : state.messages.find((candidate) => candidate.id === source.throughMessageId)
  const turnId = source.throughTurnId ?? throughMessage?.turnId
  const turn =
    turnId === undefined ? undefined : state.turns.find((candidate) => candidate.id === turnId)
  const turnTitle =
    turn === undefined
      ? throughMessage?.role === 'user'
        ? messageTextFor(state, throughMessage.id)
        : undefined
      : messageTextFor(state, turn.userMessageId)
  return {
    branch: branchLabel(state, String(source.branchId)),
    ...(turnTitle === undefined ? {} : { turn: turnTitle }),
  }
}

function messageTextFor(state: BraidState, messageId: string): string | undefined {
  const message = state.messages.find((candidate) => String(candidate.id) === messageId)
  const text = message?.text.trim()
  return text ? oneLine(text) : undefined
}

function oneLine(value: string): string {
  const line = sanitizeTerminalText(value).replace(/\s+/gu, ' ').trim()
  return line.length <= GRAPH_TITLE_COLUMNS ? line : `${line.slice(0, GRAPH_TITLE_COLUMNS - 1)}…`
}

export function graphFor(
  state: BraidState,
  result: GraphQueryResult = queryGraph(state),
): GraphNodeView[] {
  const runs = new Map(state.runs.map((run) => [String(run.id), run] as const))
  const canonicalNodes: Map<string, BraidState['graphNodes'][number]> = new Map(
    state.graphNodes.map((node) => [`${node.reference.kind}:${node.reference.id}`, node] as const),
  )
  const incoming: Map<string, string> = new Map()
  const semanticIncoming: Map<string, string> = new Map()
  const semanticParents = new Map<string, Set<string>>()
  for (const edge of result.edges) {
    incoming.set(edge.destinationNodeId, edge.kind)
    const destination = `${edge.destinationType}:${edge.destination}`
    semanticIncoming.set(destination, edge.kind)
    const parents = semanticParents.get(destination) ?? new Set<string>()
    parents.add(`${edge.sourceType}:${edge.source}`)
    semanticParents.set(destination, parents)
  }
  const canonicalIncoming: Map<string, string> = new Map(
    state.graphEdges.map((edge) => [edge.destination, edge.kind]),
  )
  const remoteSupervisors = new Set(
    state.supervisors
      .filter(
        (record) => record.remoteEndpointEnv !== undefined || record.discoveryRunId !== undefined,
      )
      .map((record) => record.id),
  )
  const remoteNodes = new Set([
    ...[...remoteSupervisors].map((id) => `supervisor:${id}`),
    ...state.workers
      .filter((record) => remoteSupervisors.has(record.supervisorId))
      .map((record) => `worker:${record.id}`),
  ])
  const nodes: GraphNodeView[] = result.nodes.map((node) => {
    const remote = remoteNodes.has(`${node.type}:${node.id}`)
    const run = node.type === 'run' ? runs.get(node.id) : undefined
    const canonicalNode = canonicalNodes.get(`${node.type}:${node.id}`)
    const edgeLabel =
      (canonicalNode === undefined
        ? semanticIncoming.get(`${node.type}:${node.id}`)
        : (canonicalIncoming.get(canonicalNode.id) ?? incoming.get(canonicalNode.id))) ?? undefined
    const parentIds = semanticParents.get(`${node.type}:${node.id}`)
    const forkedFrom = node.type === 'branch' ? forkedFromFor(state, node.id) : undefined
    return {
      id: node.id,
      type: node.type,
      title: graphTitleFor(state, node),
      status: run ? statusForRun(state, run) : viewStatusForSemanticStatus(node.status),
      depth: node.depth,
      ...(edgeLabel === undefined ? {} : { edgeLabel }),
      ...(parentIds === undefined ? {} : { parentIds: Object.freeze([...parentIds].sort()) }),
      ...(node.runner === undefined ? {} : { runner: node.runner }),
      ...(node.elapsedMs === undefined || remote ? {} : { elapsedMs: node.elapsedMs }),
      ...(remote ? {} : { startedAt: node.createdAt }),
      ...(node.costUsd === undefined ? {} : { costUsd: node.costUsd }),
      ...(forkedFrom === undefined ? {} : { forkedFrom }),
    }
  })
  // The semantic query is chronological. A tree display must place a parent before its
  // descendants even when a single remote snapshot gives every agent the same timestamp.
  const byId = new Map(nodes.map((node) => [`${node.type}:${node.id}`, node]))
  const children = new Map<string, GraphNodeView[]>()
  const roots: GraphNodeView[] = []
  for (const node of nodes) {
    const parentId = node.parentIds?.find((id) => {
      const parent = byId.get(id)
      return parent !== undefined && parent.depth < node.depth
    })
    if (parentId === undefined) roots.push(node)
    else {
      const siblings = children.get(parentId) ?? []
      siblings.push(node)
      children.set(parentId, siblings)
    }
  }
  const ordered: GraphNodeView[] = []
  const seen = new Set<string>()
  const pending = roots.reverse()
  while (pending.length > 0) {
    const node = pending.pop()
    if (node === undefined) break
    const id = `${node.type}:${node.id}`
    if (seen.has(id)) continue
    seen.add(id)
    ordered.push(node)
    pending.push(...(children.get(id) ?? []).toReversed())
  }
  // Retain every node if a malformed or partial graph has no usable hierarchy.
  for (const node of nodes) {
    if (!seen.has(`${node.type}:${node.id}`)) ordered.push(node)
  }
  return ordered
}

export function toHeadlessState(
  state: BraidState,
  storageFailure?: string,
  cleanupUncertain?: string,
): HeadlessState {
  const messages = messagesFor(state)
  const replayCursorByRun = new Map(state.replayCursors.map((entry) => [entry.runId, entry]))
  const configuration = selectedRunConfiguration(state, state.profile)
  const modelSettings = profileModelSettings(configuration.profile)
  const branch = state.branches.find((candidate) => candidate.id === state.branchId)
  const attention = attentionViewFor(state)
  return freezeView({
    schemaVersion: state.schemaVersion,
    revision: state.revision,
    sequence: state.sequence,
    workspace: state.workspace ? sanitizeTerminalText(state.workspace) : null,
    conversationId: state.conversationId,
    branchId: state.branchId,
    conversations: state.conversations
      .filter((conversation) => conversation.deletedAt === undefined)
      .map((conversation) => {
        const attention = conversationAttentionViewFor(state, String(conversation.id))
        return {
          id: conversation.id,
          title: sanitizeTerminalText(conversation.title),
          branchId: conversation.activeBranchId,
          archived: conversation.archived,
          updatedAt: conversation.updatedAt,
          ...(attention === undefined ? {} : { attention }),
        }
      }),
    ...(attention === undefined ? {} : { attention }),
    profile: redactStructuredValue(state.profile, undefined, {
      maxBytes: 16 * 1024 * 1024,
    }) as Readonly<Record<string, unknown>>,
    runConfiguration: {
      profileName: sanitizeTerminalText(configuration.profile.name ?? 'Unnamed profile'),
      runner: sanitizeTerminalText(configuration.profile.harness ?? 'automatic'),
      model: sanitizeTerminalText(configuration.profile.model?.default ?? 'automatic'),
      ...(modelSettings.reasoningEffort === undefined
        ? {}
        : { effort: sanitizeTerminalText(modelSettings.reasoningEffort) }),
      ...(modelSettings.maxVisibleOutputTokens === undefined
        ? {}
        : { maxVisibleOutputTokens: modelSettings.maxVisibleOutputTokens }),
      ...(modelSettings.maxReasoningTokens === undefined
        ? {}
        : { maxReasoningTokens: modelSettings.maxReasoningTokens }),
      ...(modelSettings.maxTotalOutputTokens === undefined
        ? {}
        : { maxTotalOutputTokens: modelSettings.maxTotalOutputTokens }),
      ...(configuration.mode === undefined
        ? {}
        : { mode: sanitizeTerminalText(configuration.mode) }),
      ...(configuration.connectionId === undefined
        ? {}
        : { connectionId: String(configuration.connectionId) }),
      overrides: {
        ...(branch?.overrides.runner === undefined
          ? {}
          : { runner: sanitizeTerminalText(branch.overrides.runner) }),
        ...(branch?.overrides.model === undefined
          ? {}
          : { model: sanitizeTerminalText(branch.overrides.model) }),
        ...(branch?.overrides.effort === undefined
          ? {}
          : { effort: sanitizeTerminalText(branch.overrides.effort) }),
        ...(branch?.overrides.mode === undefined
          ? {}
          : { mode: sanitizeTerminalText(branch.overrides.mode) }),
      },
    },
    draft: sanitizeTerminalText(state.draft),
    messages,
    runs: state.runs.slice(-MAX_VISIBLE_RUNS).map((run) => {
      const replayCursor = replayCursorByRun.get(run.id)
      const durationMs = completedRunDurationMs(run)
      const outcomeDetail = runOutcomeDetail(run)
      const cost = costWording(usageForRun(run))
      return {
        id: run.id,
        turnId: run.turnId,
        operationId: run.operationId,
        status: run.status,
        ...(outcomeDetail === undefined
          ? {}
          : { outcomeDetail: sanitizeTerminalText(outcomeDetail) }),
        startedAt: run.startedAt,
        updatedAt: run.updatedAt,
        ...(run.terminalAt === undefined ? {} : { terminalAt: run.terminalAt }),
        ...(durationMs === undefined ? {} : { durationMs }),
        inputTokens: run.inputTokens,
        outputTokens: run.outputTokens,
        tokensKnown: run.tokensKnown !== false,
        usdKnown: run.usdKnown !== false,
        tokenStatus: usageForRun(run).tokenStatus ?? 'unknown',
        ...(run.reasoningTokens === undefined ? {} : { reasoningTokens: run.reasoningTokens }),
        ...(run.costUsd === undefined ? {} : { costUsd: run.costUsd }),
        ...(run.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: run.estimatedCostUsd }),
        costStatus: usageForRun(run).costStatus ?? 'unknown',
        ...(cost === undefined ? {} : { costLabel: cost.label }),
        ...(cost?.note === undefined ? {} : { costNote: cost.note }),
        ...(run.promptCache === undefined ? {} : { promptCache: run.promptCache }),
        ...(run.llmCalls === undefined ? {} : { llmCalls: run.llmCalls }),
        ...(run.llmLatencyMs === undefined ? {} : { llmLatencyMs: run.llmLatencyMs }),
        ...(run.model === undefined ? {} : { model: sanitizeTerminalText(run.model) }),
        ...(run.receipt.provider === undefined
          ? {}
          : { provider: sanitizeTerminalText(run.receipt.provider) }),
        ...(run.receipt.requested.runner === undefined
          ? {}
          : { runner: sanitizeTerminalText(run.receipt.requested.runner) }),
        ...(run.connectionId === undefined ? {} : { connectionId: String(run.connectionId) }),
        ...(run.receipt.requestedSessionId === undefined
          ? {}
          : { requestedSessionId: sanitizeTerminalText(run.receipt.requestedSessionId) }),
        ...(run.error === undefined ? {} : { error: sanitizeTerminalText(run.error) }),
        completeness: completenessFor(state, run),
        ...(run.providerSessionId === undefined
          ? {}
          : { providerSessionId: run.providerSessionId }),
        ...(run.harnessSessionId === undefined ? {} : { harnessSessionId: run.harnessSessionId }),
        ...(run.environmentId === undefined ? {} : { environmentId: run.environmentId }),
        ...(run.controlRef === undefined ? {} : { controlRef: structuredClone(run.controlRef) }),
        ...(run.receipt.materializationDigest === undefined
          ? {}
          : { materializationDigest: run.receipt.materializationDigest }),
        ...(run.lastCursor === undefined ? {} : { cursor: run.lastCursor }),
        ...(replayCursor === undefined
          ? {}
          : { cursorCommittedSequence: replayCursor.committedSequence }),
        ...(run.contentBytes === undefined ? {} : { contentBytes: run.contentBytes }),
        ...(run.contentTruncated ? { contentTruncated: true } : {}),
        ...(run.activityTruncated ? { activityTruncated: true } : {}),
        ...(run.eventDetailsTruncated ? { eventDetailsTruncated: true } : {}),
        ...(run.interactionsTruncated ? { interactionsTruncated: true } : {}),
      }
    }),
    sessionUsage: sessionUsageFor(state),
    environments: Object.freeze(state.environments.map(environmentView)),
    interactions: interactionViews(state).map((view) => {
      const interaction = state.runs
        .find((run) => run.id === view.runId)
        ?.interactions.find((item) => item.request.id === view.interactionId)
      return {
        ...view,
        ...(interaction
          ? {
              request: semanticInteractionRequest(interaction.request, interaction.responseBinding),
            }
          : {}),
      }
    }),
    queue: queueViews(state),
    ...runnerCommandViews(state),
    activeRunId: state.activeRunId,
    focusedRunId: state.focusedRunId,
    activeRuns: state.activeRuns,
    lastError: state.lastError ? sanitizeTerminalText(state.lastError) : null,
    ...(storageFailure === undefined
      ? {}
      : { storageFailure: sanitizeTerminalText(storageFailure) }),
    ...(cleanupUncertain === undefined
      ? {}
      : { cleanupUncertain: sanitizeTerminalText(cleanupUncertain) }),
  })
}

function completedRunDurationMs(run: BraidState['runs'][number]): number | undefined {
  if (run.terminalAt === undefined) return undefined
  const duration = Date.parse(run.terminalAt) - Date.parse(run.startedAt)
  return Number.isFinite(duration) && duration >= 0 ? duration : undefined
}

export function toEvent(envelope: BraidEventEnvelope): UiEvent {
  const payload = projectSemanticEvent(envelope)
  return freezeView({
    sequence: envelope.sequence,
    revision: envelope.revision,
    kind: envelope.event.kind,
    payload: Object.freeze(payload),
  })
}

export { messagesFor, queueViews }
