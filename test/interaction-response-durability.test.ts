import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type {
  InteractionBinding,
  InteractionRequest,
  InteractionRequestMaterial,
} from '@tangle-network/agent-interface'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import type { SqliteStorage } from '../src/adapters/storage/sqlite.js'
import { openSqliteStorage } from '../src/adapters/storage/sqlite.js'
import type { StoredAutomationRule } from '../src/app/automation-matching.js'
import { ruleUseReservationId } from '../src/app/automation-rule-persistence.js'
import { automationOperationRecord } from '../src/app/automation-rule-store.js'
import { createBraidApplication, DETERMINISTIC_PROFILE } from '../src/app/composition.js'
import { InteractionAutomationCoordinator } from '../src/app/interaction-automation-coordinator.js'
import {
  createInteractionRequest,
  rebindInteractionRequest,
} from '../src/app/interaction-request.js'
import { MemoryJournal } from '../src/app/journal.js'
import { StorageJournal } from '../src/app/storage-journal.js'
import { toJson } from '../src/app/storage-journal-support.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { BraidEvent, BraidEventEnvelope } from '../src/domain/events.js'
import {
  createConversationId,
  createEventId,
  createInteractionId,
  createMessageId,
  createOperationId,
  createRuleId,
  createRunId,
  createTurnId,
  createWorkspaceId,
} from '../src/domain/ids.js'
import { localInteractionId } from '../src/domain/interaction-identity.js'
import { createMaterializedStateSnapshot } from '../src/domain/materialized-state-snapshot.js'
import { replayEvents } from '../src/domain/reducer.js'
import type { BraidRuntimeEvent } from '../src/domain/runtime-events.js'
import { type BraidState, initialState } from '../src/domain/state.js'
import { FixedClock } from '../src/ports/clock.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import type { JournalEvent } from '../src/ports/storage.js'
import { interactionResponseRunCapabilities } from './support/run-capabilities.js'

const NOW = '2026-08-09T00:00:00.000Z'
const RESPONSE_TIMEOUT_MS = 25
// An upper bound for "settles at all", not a latency bar: gate hosts run under heavy CPU pressure.
const RESPONSE_SETTLE_TIMEOUT_MS = 30_000
const SNAPSHOT_SEQUENCE = 128

function interactionRequest(id: string, runId = 'run-response-durability'): InteractionRequest {
  const material: InteractionRequestMaterial = {
    id,
    kind: 'question',
    title: 'Continue?',
    answerSpec: {
      fields: [{ type: 'boolean', name: 'continue', label: 'Continue', required: true }],
    },
    responseScopes: ['interaction'],
    binding: {
      runId,
      provider: 'test-provider',
      environmentId: 'environment-test',
      sessionId: 'session-test',
      executionId: runId,
      interactionId: id,
    },
  }
  return createInteractionRequest(material)
}

function localInteractionRequest(providerRequest: InteractionRequest): {
  readonly request: InteractionRequest
  readonly responseBinding: InteractionBinding
} {
  const localId = localInteractionId(providerRequest.binding.runId, providerRequest.id)
  const { requestDigest: _requestDigest, binding, ...requestFields } = providerRequest
  const request = createInteractionRequest({
    ...requestFields,
    id: localId,
    binding: { ...binding, interactionId: localId },
  })
  return {
    request,
    responseBinding: {
      ...providerRequest.binding,
      interactionId: providerRequest.id,
      requestDigest: providerRequest.requestDigest,
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting for the expected state')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function observeSettlement(
  label: string,
  action: Promise<unknown>,
): Promise<{
  readonly label: string
  readonly status: 'fulfilled' | 'rejected' | 'timed-out'
  readonly error?: string
}> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  try {
    await Promise.race([
      action,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          reject(new Error(`${label} did not settle within ${RESPONSE_SETTLE_TIMEOUT_MS}ms`))
        }, RESPONSE_SETTLE_TIMEOUT_MS)
      }),
    ])
    return { label, status: 'fulfilled' }
  } catch (error) {
    return {
      label,
      status: timedOut ? 'timed-out' : 'rejected',
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

test('a hung provider response cannot strand manual response, rule mutation, or shutdown', async () => {
  const source = interactionRequest('interaction-hung-provider')
  let responseStarted: (() => void) | undefined
  const responseStartedPromise = new Promise<void>((resolve) => {
    responseStarted = resolve
  })
  let responseCalls = 0
  let receivedSignal: AbortSignal | undefined
  const execution: ExecutionPort = {
    capabilities: () => interactionResponseRunCapabilities(),
    async *streamTurn(input): AsyncIterable<{
      readonly type: 'interaction'
      readonly request: InteractionRequest
    }> {
      yield {
        type: 'interaction',
        request: rebindInteractionRequest(source, {
          ...source.binding,
          runId: input.runId,
          executionId: input.runId,
        }),
      }
      await responseStartedPromise
    },
    respondInteraction: (input) => {
      responseCalls += 1
      receivedSignal = input.signal
      responseStarted?.()
      return new Promise<never>(() => {})
    },
  }
  const app = createBraidApplication({
    fixture: 'deterministic',
    execution,
    interactionResponseTimeoutMs: RESPONSE_TIMEOUT_MS,
  })
  app.initialize('/workspace')
  await app.automation.create({
    operationId: 'operation-create-hung-provider-rule',
    ruleId: 'rule-hung-provider',
    request: source,
    answer: { continue: true },
    responseScope: 'once',
    maximumUses: 1,
  })

  const send = app.send({ operationId: 'operation-send-hung-provider', text: 'ask' })
  await responseStartedPromise
  await waitFor(() => app.state().runs[0]?.interactions[0]?.status === 'responding')
  const run = app.state().runs[0]
  const interaction = run?.interactions[0]
  assert(run && interaction)

  const manual = app.respondInteraction({
    operationId: 'operation-manual-after-hung-provider',
    runId: run.id,
    interactionId: interaction.request.id,
    response: {
      id: interaction.request.id,
      outcome: 'accepted',
      data: { continue: false },
    },
  })
  const disable = app.automation.disable({
    operationId: 'operation-disable-hung-provider-rule',
    ruleId: 'rule-hung-provider',
  })
  const close = app.close()
  const settlements = await Promise.all([
    observeSettlement('manual response', manual),
    observeSettlement('rule disable', disable),
    observeSettlement('app close', close),
  ])

  assert.deepEqual(
    settlements.map(({ label, status }) => ({ label, status })),
    [
      { label: 'manual response', status: 'rejected' },
      { label: 'rule disable', status: 'fulfilled' },
      { label: 'app close', status: 'fulfilled' },
    ],
  )
  assert.equal(responseCalls, 1)
  assert.equal(receivedSignal?.aborted, true)
  assert.equal(app.state().runs[0]?.interactions[0]?.status, 'unknown')
  assert.equal(app.state().rules[0]?.enabled, false)
  await observeSettlement('send completion', send.completion)
})

test('a restarted unknown response reconciles the same provider operation once', async () => {
  const journal = new MemoryJournal(new FixedClock(NOW))
  const request = interactionRequest('interaction-restart-response-retry')
  let releaseStream: (() => void) | undefined
  let firstResponseCount = 0
  const firstExecution: ExecutionPort = {
    capabilities: () => interactionResponseRunCapabilities(),
    async *streamTurn(input): AsyncIterable<BraidRuntimeEvent> {
      yield {
        type: 'interaction',
        request: rebindInteractionRequest(request, {
          ...request.binding,
          runId: input.runId,
          executionId: input.runId,
        }),
      }
      await new Promise<void>((resolve) => {
        releaseStream = resolve
        if (input.signal.aborted) resolve()
        else input.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      yield {
        type: 'final',
        task: { id: input.runId, intent: 'restart response retry' },
        status: 'completed',
        reason: 'completed',
        text: 'done',
        metadata: { tokenUsage: { input: 1, output: 1 } },
        timestamp: NOW,
      }
    },
    respondInteraction: async (input) => {
      firstResponseCount += 1
      return {
        operationId: input.command.operationId,
        outcome: 'unknown' as const,
        detail: 'INTERACTION_RESPONSE_UNKNOWN',
      }
    },
  }
  const app = createBraidApplication({
    fixture: 'deterministic',
    execution: firstExecution,
    journal,
    interactionResponseTimeoutMs: RESPONSE_TIMEOUT_MS,
  })
  app.initialize('/workspace')
  const send = app.send({ operationId: 'operation-send-restart-response-retry', text: 'ask' })
  await waitFor(() => app.state().runs[0]?.interactions[0]?.status === 'pending')
  const run = app.state().runs[0]
  const interaction = run?.interactions[0]
  assert(run && interaction)
  const input = {
    operationId: 'operation-restart-response-retry',
    runId: run.id,
    interactionId: interaction.request.id,
    response: {
      id: interaction.request.id,
      outcome: 'accepted' as const,
      data: { continue: true },
    },
  }

  const first = await app.respondInteraction(input)
  await first.completion
  assert.equal(first.acknowledgement.outcome, 'unknown')
  assert.equal(firstResponseCount, 1)
  releaseStream?.()
  await send.completion
  await app.close()

  let resumedResponseCount = 0
  const restarted = createBraidApplication({
    fixture: 'deterministic',
    journal,
    execution: {
      capabilities: () => interactionResponseRunCapabilities(),
      async *streamTurn(): AsyncIterable<BraidRuntimeEvent> {},
      respondInteraction: async (response) => {
        resumedResponseCount += 1
        return { operationId: response.command.operationId, outcome: 'accepted' as const }
      },
    },
  })
  restarted.initialize('/workspace')
  const retry = await restarted.respondInteraction(input)
  await retry.completion

  assert.equal(retry.acknowledgement.outcome, 'accepted')
  assert.equal(resumedResponseCount, 1)
  assert.equal(restarted.state().runs[0]?.interactions[0]?.status, 'resolved')
  assert.equal(
    journal.all().filter((envelope) => envelope.event.kind === 'run.interaction.responded').length,
    2,
  )
  await restarted.close()
})

test('a response waits for startup reconciliation before provider dispatch', async () => {
  const journal = new MemoryJournal(new FixedClock(NOW))
  const request = interactionRequest('interaction-startup-response-race')
  let releaseStream: (() => void) | undefined
  const firstExecution: ExecutionPort = {
    capabilities: () => interactionResponseRunCapabilities(),
    async *streamTurn(input): AsyncIterable<BraidRuntimeEvent> {
      yield {
        type: 'interaction',
        request: rebindInteractionRequest(request, {
          ...request.binding,
          runId: input.runId,
          executionId: input.runId,
        }),
      }
      await new Promise<void>((resolve) => {
        releaseStream = resolve
        if (input.signal.aborted) resolve()
        else input.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      yield {
        type: 'final',
        task: { id: input.runId, intent: 'startup response race' },
        status: 'completed',
        reason: 'completed',
        text: 'done',
        metadata: { tokenUsage: { input: 1, output: 1 } },
        timestamp: NOW,
      }
    },
    respondInteraction: async (input) => ({
      operationId: input.command.operationId,
      outcome: 'unknown' as const,
      detail: 'INTERACTION_RESPONSE_UNKNOWN',
    }),
  }
  const app = createBraidApplication({
    fixture: 'deterministic',
    execution: firstExecution,
    journal,
  })
  app.initialize('/workspace')
  const send = app.send({ operationId: 'operation-send-startup-response-race', text: 'ask' })
  await waitFor(() => app.state().runs[0]?.interactions[0]?.status === 'pending')
  const run = app.state().runs[0]
  const interaction = run?.interactions[0]
  assert(run && interaction)
  const input = {
    operationId: 'operation-startup-response-race',
    runId: run.id,
    interactionId: interaction.request.id,
    response: {
      id: interaction.request.id,
      outcome: 'accepted' as const,
      data: { continue: true },
    },
  }
  const first = await app.respondInteraction(input)
  await first.completion

  let statusCalls = 0
  let releaseStatus!: () => void
  const statusReady = new Promise<void>((resolve) => {
    releaseStatus = resolve
  })
  let responseCalls = 0
  const restarted = createBraidApplication({
    fixture: 'deterministic',
    journal,
    execution: {
      capabilities: () => interactionResponseRunCapabilities(),
      async *streamTurn(): AsyncIterable<BraidRuntimeEvent> {},
      status: async (statusInput) => {
        statusCalls += 1
        await statusReady
        return {
          runId: statusInput.runId,
          status: 'completed' as const,
          ...(statusInput.providerSessionId === undefined
            ? {}
            : { sessionId: statusInput.providerSessionId }),
        }
      },
      respondInteraction: async (response) => {
        responseCalls += 1
        return { operationId: response.command.operationId, outcome: 'accepted' as const }
      },
    },
  })
  restarted.initialize('/workspace')
  const retry = restarted.respondInteraction(input)
  await waitFor(() => statusCalls === 1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(responseCalls, 0)

  releaseStatus()
  const receipt = await retry
  await receipt.completion
  assert.equal(receipt.acknowledgement.outcome, 'accepted')
  assert.equal(responseCalls, 1)
  assert.equal(restarted.state().runs[0]?.interactions[0]?.status, 'resolved')

  releaseStream?.()
  await send.completion
  await restarted.close()
  await app.close()
})

function envelope(sequence: number, event: BraidEvent): BraidEventEnvelope {
  return {
    eventId: createEventId(`event-response-durability-${sequence}`),
    sequence,
    revision: sequence,
    occurredAt: NOW,
    event,
  }
}

function journalEvent(
  item: BraidEventEnvelope,
  workspaceId: ReturnType<typeof createWorkspaceId>,
  conversationId: ReturnType<typeof createConversationId>,
  runId: ReturnType<typeof createRunId>,
): JournalEvent {
  if (item.eventId === undefined) throw new Error('Durability fixture event needs an event ID')
  return {
    workspaceId,
    conversationId,
    runId,
    eventId: item.eventId,
    sequence: item.sequence,
    kind: item.event.kind,
    payload: toJson({
      __braidEvent: item.event,
      __braidEnvelope: {
        sequence: item.sequence,
        revision: item.revision,
        occurredAt: item.occurredAt,
        eventId: item.eventId,
      },
    }),
    occurredAt: item.occurredAt,
    terminal: false,
  }
}

function boundaryFixture(): {
  readonly events: readonly BraidEventEnvelope[]
  readonly state: BraidState
  readonly runId: ReturnType<typeof createRunId>
  readonly interactionId: ReturnType<typeof createInteractionId>
  readonly operationId: ReturnType<typeof createOperationId>
  readonly rule: StoredAutomationRule
  readonly workspaceId: ReturnType<typeof createWorkspaceId>
  readonly conversationId: ReturnType<typeof createConversationId>
} {
  const workspaceId = createWorkspaceId('workspace-response-durability')
  const conversationId = createConversationId('conversation-response-durability')
  const runId = createRunId('run-response-durability')
  const turnId = createTurnId('turn-response-durability')
  const providerInteractionId = createInteractionId('interaction-response-durability')
  const interactionId = localInteractionId(runId, providerInteractionId)
  const operationId = createOperationId('operation-automation-response-durability')
  const userMessageId = createMessageId('message-user-response-durability')
  const assistantMessageId = createMessageId('message-assistant-response-durability')
  const { request, responseBinding } = localInteractionRequest(
    interactionRequest(providerInteractionId, runId),
  )
  const rule: StoredAutomationRule = {
    id: createRuleId('rule-response-durability'),
    enabled: true,
    matcher: { interactionKind: 'question' },
    answer: { continue: true },
    responseScope: 'once',
    createdAt: NOW,
    maximumUses: 2,
    uses: 0,
  }
  const reservedRule: StoredAutomationRule = { ...rule, uses: 1 }
  const reservationId = ruleUseReservationId(operationId, rule.id)
  const reservationDigest = canonicalDigest({
    kind: 'automation.rule.use',
    operationId,
    ruleId: rule.id,
    uses: reservedRule.uses,
  })
  const events: BraidEventEnvelope[] = [
    envelope(1, { kind: 'workspace.opened', workspace: '/workspace/response-durability' }),
    envelope(2, {
      kind: 'run.requested',
      operationId,
      runId,
      turnId,
      userMessageId,
      assistantMessageId,
      text: 'wait for an interaction',
    }),
    envelope(3, {
      kind: 'run.interaction',
      runId,
      request,
      responseBinding,
      provider: {
        eventId: 'provider-event-response-durability',
        providerSequence: 1,
        occurredAt: NOW,
      },
    }),
    envelope(4, {
      kind: 'rule.upserted',
      rule,
      operation: automationOperationRecord(
        createOperationId('operation-create-response-durability-rule'),
        canonicalDigest({ kind: 'automation.rule.create', rule }),
        NOW,
      ),
    }),
  ]
  for (let sequence = 5; sequence < SNAPSHOT_SEQUENCE - 1; sequence += 1) {
    events.push(envelope(sequence, { kind: 'draft.changed', text: `history-${sequence}` }))
  }
  events.push(
    envelope(SNAPSHOT_SEQUENCE - 1, {
      kind: 'rule.upserted',
      rule: reservedRule,
      operation: automationOperationRecord(reservationId, reservationDigest, NOW),
    }),
    envelope(SNAPSHOT_SEQUENCE, {
      kind: 'run.interaction.response.requested',
      runId,
      interactionId,
      operationId,
      outcome: 'accepted',
      containsSecret: false,
      automationRule: reservedRule,
    }),
  )
  return {
    events,
    state: replayEvents(initialState(DETERMINISTIC_PROFILE, { conversationId }), events),
    runId,
    interactionId,
    operationId,
    rule: reservedRule,
    workspaceId,
    conversationId,
  }
}

test('a response request at the snapshot boundary resumes its reserved answer after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-interaction-response-durability-'))
  const path = join(root, 'braid.sqlite')
  const credentials = new MemoryCredentialStore()
  const databaseKeyRef = `cred:v1:interaction-response-durability-${Date.now()}` as const
  let storage: SqliteStorage | undefined
  try {
    const fixture = boundaryFixture()
    storage = await openSqliteStorage({
      path,
      workspaceRoot: root,
      credentialStore: credentials,
      databaseKeyRef,
    })
    await storage.append(
      fixture.events.map((item) =>
        journalEvent(item, fixture.workspaceId, fixture.conversationId, fixture.runId),
      ),
    )
    const snapshot = createMaterializedStateSnapshot({
      scopeId: storage.snapshotScopeId(),
      generation: SNAPSHOT_SEQUENCE,
      eventId: fixture.events[SNAPSHOT_SEQUENCE - 1]?.eventId ?? createEventId('event-missing'),
      state: fixture.state,
    })
    await storage.writeStateSnapshot(snapshot)
    await storage.close()
    storage = await openSqliteStorage({
      path,
      workspaceRoot: root,
      credentialStore: credentials,
      databaseKeyRef,
    })
    const journal = await StorageJournal.fromStorage(storage, { now: () => NOW })
    const restored = journal.initialState()
    assert(restored)
    const restoredRun = restored.runs.find((run) => run.id === fixture.runId)
    const restoredInteraction = restoredRun?.interactions.find(
      (item) => item.request.id === fixture.interactionId,
    )
    assert(restoredInteraction)
    const liveRule = { ...fixture.rule, answer: { continue: false } }
    const liveState: BraidState = {
      ...restored,
      rules: restored.rules.map((rule) => (rule.id === fixture.rule.id ? liveRule : rule)),
    }
    const resumed: Array<{ readonly operationId: string; readonly answer?: unknown }> = []
    const coordinator = new InteractionAutomationCoordinator({
      state: () => liveState,
      events: () => journal.all(),
      apply: async ({ operationId }) => {
        const target = liveState.runs
          .find((run) => run.id === fixture.runId)
          ?.interactions.find((item) => item.request.id === fixture.interactionId)
        const durable = target
        resumed.push({
          operationId,
          answer: durable?.responseOperation?.automationRule?.answer,
        })
      },
    })
    await coordinator.reconcile()

    assert.deepEqual(
      {
        snapshotSequence: restored.sequence,
        postSnapshotTail: journal.all().length,
        responseOperationId: restoredInteraction.responseOperation?.operationId,
        responseAutomationRule: restoredInteraction.responseOperation?.automationRule,
        liveAnswer: liveState.rules.find((rule) => rule.id === fixture.rule.id)?.answer,
        resumed,
      },
      {
        snapshotSequence: SNAPSHOT_SEQUENCE,
        postSnapshotTail: 0,
        responseOperationId: fixture.operationId,
        responseAutomationRule: fixture.rule,
        liveAnswer: { continue: false },
        resumed: [{ operationId: fixture.operationId, answer: fixture.rule.answer }],
      },
    )
  } finally {
    await storage?.close()
    await rm(root, { force: true, recursive: true })
  }
})
