import { canonicalDigest } from './canonical.js'
import type { OperationRecord, RunRecord, TurnRecord } from './entities.js'
import type { BraidEvent, BraidEventEnvelope } from './events.js'
import { parseMessageId, parseOperationId, parseRunId, parseTurnId } from './ids.js'
import { DomainInvariantError } from './invariants.js'
import {
  dateAt,
  ensureWorkspaceGraph,
  find,
  legacyMessage,
  legacyRunFields,
  legacyTextPart,
  operationForRun,
  runStatusTerminal,
  updateMessageFinal,
  updateMessageText,
  updateRun,
  upsert,
} from './reducer-helpers.js'
import { attachRequestedRunToConversation } from './reducer-run-graph.js'
import { terminalPartStatus } from './reducer-support.js'
import { finalizeRunUsage } from './run-usage.js'
import { activeRunForBranch, isActiveRunStatus, type BraidState } from './state.js'

function legacyOperation(
  state: BraidState,
  operationId: ReturnType<typeof parseOperationId>,
  event: BraidEvent,
  at: string,
  shape: Pick<OperationRecord, 'kind'> & Partial<Pick<OperationRecord, 'target'>>,
): OperationRecord {
  const existing = state.operations.find((entry) => entry.id === operationId)
  return (
    existing ?? {
      id: operationId,
      kind: shape.kind,
      requestDigest: canonicalDigest(event),
      status: 'pending',
      ...(shape.target === undefined ? {} : { target: shape.target }),
      createdAt: at,
      updatedAt: at,
    }
  )
}

export function reduceLegacyEvent(
  state: BraidState,
  event: Extract<
    BraidEvent,
    {
      readonly kind:
        | 'workspace.opened'
        | 'draft.changed'
        | 'run.requested'
        | 'run.text.delta'
        | 'run.cancel.requested'
        | 'run.finished'
        | 'application.shutdown.requested'
        | 'application.shutdown.completed'
    }
  >,
  envelope: BraidEventEnvelope,
): BraidState {
  const at = dateAt(envelope)
  switch (event.kind) {
    case 'workspace.opened':
      return ensureWorkspaceGraph(state, event.workspace, at)
    case 'draft.changed':
      return {
        ...state,
        draft: event.text,
        drafts: state.drafts.map((draft) =>
          draft.branchId === state.branchId ? { ...draft, text: event.text, updatedAt: at } : draft,
        ),
      }
    case 'run.requested': {
      const runId = parseRunId(event.runId)
      const turnId = parseTurnId(event.turnId)
      const operationId = parseOperationId(event.operationId)
      const userMessageId = parseMessageId(event.userMessageId)
      const assistantMessageId = parseMessageId(event.assistantMessageId)
      const existing = activeRunForBranch(state, state.conversationId, state.branchId)
      if (existing) throw new DomainInvariantError(`Run ${existing.id} is already active`)
      const userMessage = legacyMessage(
        state,
        userMessageId,
        'user',
        event.text,
        runId,
        turnId,
        'complete',
        at,
      )
      const assistantMessage = legacyMessage(
        state,
        assistantMessageId,
        'assistant',
        '',
        runId,
        turnId,
        'streaming',
        at,
      )
      const turn: TurnRecord = {
        id: turnId,
        conversationId: state.conversationId,
        branchId: state.branchId,
        userMessageId,
        runIds: [runId],
        status: 'running',
        createdAt: at,
        updatedAt: at,
      }
      const run: RunRecord = {
        id: runId,
        conversationId: state.conversationId,
        branchId: state.branchId,
        turnId,
        operationId,
        status: 'streaming',
        inputTokens: 0,
        outputTokens: 0,
        tokensKnown: false,
        usdKnown: false,
        llmCalls: 0,
        complete: false,
        startedAt: at,
        updatedAt: at,
        ...legacyRunFields(state, event, at),
      }
      const operation = operationForRun(state, operationId, runId, event, at)
      const messageParts = [legacyTextPart(userMessage, at), legacyTextPart(assistantMessage, at)]
      return attachRequestedRunToConversation(
        {
          ...state,
          draft: '',
          drafts: state.drafts.map((draft) =>
            draft.branchId === state.branchId ? { ...draft, text: '', updatedAt: at } : draft,
          ),
          focusedRunId: runId,
          activeRunId: runId,
          lastError: null,
          messages: upsert(upsert(state.messages, userMessage), assistantMessage),
          messageParts: messageParts.reduce(upsert, state.messageParts),
          turns: upsert(state.turns, turn),
          runs: upsert(state.runs, run),
          operations: upsert(state.operations, operation),
        },
        { run, turn, userMessage, assistantMessage, at },
      )
    }
    case 'run.text.delta': {
      const runId = parseRunId(event.runId)
      const run = state.runs.find((candidate) => candidate.id === runId)
      if (!run || !isActiveRunStatus(run.status))
        throw new DomainInvariantError(`Text arrived for inactive run ${runId}`)
      return updateMessageText(state, runId, event.text, at)
    }
    case 'run.cancel.requested': {
      const runId = parseRunId(event.runId)
      const run = find(state.runs, runId, 'Run')
      const next = runStatusTerminal(run.status)
        ? state
        : updateRun(state, { ...run, status: 'cancelling' }, at)
      return {
        ...next,
        operations: upsert(
          next.operations,
          legacyOperation(next, parseOperationId(event.operationId), event, at, {
            kind: 'cancel-run',
            target: { kind: 'run', id: runId },
          }),
        ),
      }
    }
    case 'application.shutdown.requested':
      return {
        ...state,
        operations: upsert(
          state.operations,
          legacyOperation(state, parseOperationId(event.operationId), event, at, {
            kind: 'custom',
          }),
        ),
      }
    case 'application.shutdown.completed':
      return {
        ...state,
        operations: state.operations.map((operation) =>
          operation.id === event.operationId
            ? { ...operation, status: 'terminal', updatedAt: at }
            : operation,
        ),
      }
    case 'run.finished': {
      const runId = parseRunId(event.runId)
      const run = find(state.runs, runId, 'Run')
      const status = event.status
      const messageStatus =
        status === 'completed' ? 'complete' : status === 'unknown' ? 'incomplete' : status
      let next = updateRun(
        state,
        {
          ...finalizeRunUsage(run, event.usage),
          status,
          ...(event.error === undefined ? {} : { error: event.error }),
          complete: true,
        },
        at,
      )
      next = updateMessageFinal(
        next,
        runId,
        event.finalText,
        messageStatus,
        terminalPartStatus(event.status),
        at,
        event.finalTextMode === 'append' ? 'append' : 'replace',
      )
      const turn = next.turns.find((entry) => entry.id === run.turnId)
      if (turn)
        next = {
          ...next,
          turns: upsert(next.turns, {
            ...turn,
            status:
              status === 'completed'
                ? 'completed'
                : status === 'aborted' || status === 'cancelled'
                  ? 'cancelled'
                  : status === 'failed'
                    ? 'failed'
                    : 'unknown',
            selectedRunId: runId,
            updatedAt: at,
          }),
        }
      const operation = next.operations.find((entry) => entry.id === run.operationId)
      if (operation) {
        next = {
          ...next,
          operations: upsert(next.operations, {
            ...operation,
            status:
              status === 'completed' ? 'terminal' : status === 'unknown' ? 'unknown' : 'failed',
            terminalOutcome:
              status === 'aborted' || status === 'cancelled'
                ? 'cancelled'
                : status === 'blocked'
                  ? 'failed'
                  : status,
            updatedAt: at,
          }),
        }
      }
      return { ...next, lastError: event.error ?? null }
    }
    default: {
      const exhaustive: never = event
      return exhaustive
    }
  }
}
