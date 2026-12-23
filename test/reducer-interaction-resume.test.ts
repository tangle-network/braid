import assert from 'node:assert/strict'
import test from 'node:test'
import type {
  InteractionBinding,
  InteractionRequest,
  InteractionRequestMaterial,
} from '@tangle-network/agent-interface'
import { DETERMINISTIC_PROFILE } from '../src/app/composition.js'
import { createInteractionRequest } from '../src/app/interaction-request.js'
import type { BraidEvent, BraidEventEnvelope } from '../src/domain/events.js'
import {
  createConversationId,
  createEventId,
  createMessageId,
  createOperationId,
  createRunId,
  createTurnId,
} from '../src/domain/ids.js'
import { localInteractionId } from '../src/domain/interaction-identity.js'
import { replayEvents } from '../src/domain/reducer.js'
import { initialState } from '../src/domain/state.js'

const AT = '2026-12-16T09:01:27.621Z'
const conversationId = createConversationId('conversation-interaction-resume')
const runId = createRunId('run-interaction-resume')
const turnId = createTurnId('turn-interaction-resume')

interface LocalInteraction {
  readonly request: InteractionRequest
  readonly responseBinding: InteractionBinding
}

function interaction(providerInteractionId: string): LocalInteraction {
  const material: InteractionRequestMaterial = {
    id: providerInteractionId,
    kind: 'permission',
    title: 'Allow Bash?',
    answerSpec: {
      fields: [{ type: 'boolean', name: 'allow', label: 'Allow', required: true }],
    },
    responseScopes: ['interaction'],
    binding: {
      runId,
      provider: 'claude-code',
      environmentId: 'environment-interaction-resume',
      sessionId: 'session-interaction-resume',
      executionId: runId,
      interactionId: providerInteractionId,
    },
  }
  const providerRequest = createInteractionRequest(material)
  const localId = localInteractionId(runId, providerInteractionId)
  const { requestDigest: _requestDigest, binding, ...fields } = providerRequest
  return {
    request: createInteractionRequest({
      ...fields,
      id: localId,
      binding: { ...binding, interactionId: localId },
    }),
    responseBinding: {
      ...providerRequest.binding,
      interactionId: providerInteractionId,
      requestDigest: providerRequest.requestDigest,
    },
  }
}

function envelope(sequence: number, event: BraidEvent): BraidEventEnvelope {
  return {
    eventId: createEventId(`event-interaction-resume-${sequence}`),
    sequence,
    revision: sequence,
    occurredAt: AT,
    event,
  }
}

function requestedEvents(): BraidEventEnvelope[] {
  return [
    envelope(1, { kind: 'workspace.opened', workspace: '/workspace/interaction-resume' }),
    envelope(2, {
      kind: 'run.requested',
      operationId: createOperationId('operation-interaction-resume'),
      runId,
      turnId,
      userMessageId: createMessageId('message-interaction-resume-user'),
      assistantMessageId: createMessageId('message-interaction-resume-assistant'),
      text: 'run several bash commands',
    }),
  ]
}

function asked(
  sequence: number,
  providerInteractionId: string,
): { readonly events: readonly BraidEventEnvelope[]; readonly interaction: LocalInteraction } {
  const local = interaction(providerInteractionId)
  return {
    events: [
      envelope(sequence, {
        kind: 'run.interaction',
        runId,
        request: local.request,
        responseBinding: local.responseBinding,
        provider: {
          eventId: `provider-${providerInteractionId}`,
          providerSequence: sequence,
          receivedAt: AT,
        },
      }),
    ],
    interaction: local,
  }
}

function responseEvents(
  sequence: number,
  local: LocalInteraction,
  operationId: string,
): readonly BraidEventEnvelope[] {
  return [
    envelope(sequence, {
      kind: 'run.interaction.response.requested',
      runId,
      interactionId: local.request.id,
      operationId,
      outcome: 'accepted',
      containsSecret: false,
    }),
    envelope(sequence + 1, {
      kind: 'run.interaction.responded',
      runId,
      interactionId: local.request.id,
      operationId,
      outcome: 'accepted',
      containsSecret: false,
    }),
  ]
}

function runStatus(state: ReturnType<typeof replayEvents>): string | undefined {
  return state.runs.find((run) => run.id === runId)?.status
}

function pendingInteractionIds(
  state: ReturnType<typeof replayEvents>,
): readonly string[] | undefined {
  return state.runs.find((run) => run.id === runId)?.pendingInteractionIds
}

test('an answered approval returns the run from waiting to streaming', () => {
  const approval = asked(3, 'permission-one')
  const operationId = 'operation-answer-one'

  const waiting = replayEvents(initialState(DETERMINISTIC_PROFILE, { conversationId }), [
    ...requestedEvents(),
    ...approval.events,
  ])
  assert.equal(runStatus(waiting), 'waiting')
  assert.deepEqual(pendingInteractionIds(waiting), [approval.interaction.request.id])

  const answered = replayEvents(initialState(DETERMINISTIC_PROFILE, { conversationId }), [
    ...requestedEvents(),
    ...approval.events,
    ...responseEvents(4, approval.interaction, operationId),
  ])
  assert.equal(runStatus(answered), 'streaming')
  assert.deepEqual(pendingInteractionIds(answered), [])
})

test('two overlapping approvals keep the run waiting until the last one is answered', () => {
  const first = asked(3, 'permission-overlap-a')
  const second = asked(4, 'permission-overlap-b')

  const bothPending = replayEvents(initialState(DETERMINISTIC_PROFILE, { conversationId }), [
    ...requestedEvents(),
    ...first.events,
    ...second.events,
  ])
  assert.equal(runStatus(bothPending), 'waiting')

  const oneAnswered = replayEvents(initialState(DETERMINISTIC_PROFILE, { conversationId }), [
    ...requestedEvents(),
    ...first.events,
    ...second.events,
    ...responseEvents(5, first.interaction, 'operation-answer-a'),
  ])
  assert.equal(runStatus(oneAnswered), 'waiting')
  assert.deepEqual(pendingInteractionIds(oneAnswered), [second.interaction.request.id])

  const allAnswered = replayEvents(initialState(DETERMINISTIC_PROFILE, { conversationId }), [
    ...requestedEvents(),
    ...first.events,
    ...second.events,
    ...responseEvents(5, first.interaction, 'operation-answer-a'),
    ...responseEvents(7, second.interaction, 'operation-answer-b'),
  ])
  assert.equal(runStatus(allAnswered), 'streaming')
  assert.deepEqual(pendingInteractionIds(allAnswered), [])
})

test('an answer that arrives after the run ended does not wake it', () => {
  const approval = asked(3, 'permission-late')
  const operationId = 'operation-answer-late'
  const responseRequest = responseEvents(4, approval.interaction, operationId)[0]
  assert(responseRequest)
  const finished = envelope(5, {
    kind: 'run.finished',
    runId,
    status: 'completed',
    finalText: 'done',
    usage: { input: 10, output: 20 },
  })

  // The run ends while the answer is still in flight; the answer settles afterwards.
  const answeredAfterEnd = replayEvents(initialState(DETERMINISTIC_PROFILE, { conversationId }), [
    ...requestedEvents(),
    ...approval.events,
    responseRequest,
    finished,
    envelope(6, {
      kind: 'run.interaction.responded',
      runId,
      interactionId: approval.interaction.request.id,
      operationId,
      outcome: 'accepted',
      containsSecret: false,
    }),
  ])
  assert.equal(runStatus(answeredAfterEnd), 'completed')

  // A repeated delivery of the recorded answer is idempotent and equally must not wake the run.
  const repeated = replayEvents(initialState(DETERMINISTIC_PROFILE, { conversationId }), [
    ...requestedEvents(),
    ...approval.events,
    responseRequest,
    finished,
    envelope(6, {
      kind: 'run.interaction.responded',
      runId,
      interactionId: approval.interaction.request.id,
      operationId,
      outcome: 'accepted',
      containsSecret: false,
    }),
    envelope(7, {
      kind: 'run.interaction.responded',
      runId,
      interactionId: approval.interaction.request.id,
      operationId,
      outcome: 'accepted',
      containsSecret: false,
    }),
  ])
  assert.equal(runStatus(repeated), 'completed')
})
