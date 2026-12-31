/**
 * What Braid's encrypted journal keeps of a person's answer to an agent's question. A short secret,
 * such as a PIN, can be found from a plain digest by hashing every guess, so no stored value may
 * equal a digest that anyone can compute. The same answer must still be recognized after a restart.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { InteractionRequestMaterial } from '@tangle-network/agent-interface'
import { openSqliteStorage } from '../src/adapters/storage/sqlite.js'
import { createBraidApplication } from '../src/app/composition.js'
import { effectRequestDigest } from '../src/app/effect-coordinator.js'
import { createInteractionRequest } from '../src/app/interaction-request.js'
import {
  checkInteractionResponse,
  createInteractionResponseCommand,
} from '../src/app/interaction-response.js'
import { StorageJournal } from '../src/app/storage-journal.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { BraidRuntimeEvent } from '../src/domain/runtime-events.js'
import { FixedClock } from '../src/ports/clock.js'
import { credentialRef } from '../src/ports/credentials.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import { FileCredentialStore } from './support/file-credentials.js'
import { interactionResponseRunCapabilities } from './support/run-capabilities.js'

const NOW = '2026-12-30T00:00:00.000Z'
const ANSWER_OPERATION = 'operation-answer'

type Field = InteractionRequestMaterial['answerSpec']['fields'][number]

/** One Braid over the store in `root`; its agent asks for `field` and waits until released. */
async function openBraid(root: string, field: Field) {
  const storage = await openSqliteStorage({
    path: join(root, 'braid.sqlite'),
    workspaceRoot: root,
    credentialStore: new FileCredentialStore(join(root, 'credentials')),
    databaseKeyRef: credentialRef('cred:v1:answer-digest-test'),
  })
  const journal = await StorageJournal.fromStorage(storage, new FixedClock(NOW))
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  const received: unknown[] = []
  const execution: ExecutionPort = {
    capabilities: () => interactionResponseRunCapabilities(),
    async *streamTurn(input): AsyncIterable<BraidRuntimeEvent> {
      const binding = {
        runId: input.runId,
        provider: 'test-provider',
        environmentId: 'environment-test',
        sessionId: 'session-test',
        executionId: input.runId,
        interactionId: 'interaction-answer-digest',
      }
      const request = createInteractionRequest({
        id: binding.interactionId,
        kind: 'question',
        title: 'Which code opens the door?',
        answerSpec: { fields: [field] },
        responseScopes: ['interaction'],
        binding,
      })
      yield { type: 'interaction', request }
      await Promise.race([
        released,
        new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve())),
      ])
      yield {
        type: 'final',
        task: { id: input.runId, intent: 'ask for a code' },
        status: 'completed',
        reason: 'completed',
        text: 'done',
        timestamp: NOW,
      }
    },
    respondInteraction: async ({ command }) => {
      received.push(command.response.data)
      return { operationId: command.operationId, outcome: 'accepted' as const }
    },
  }
  const app = createBraidApplication({
    fixture: 'deterministic',
    execution,
    journal,
    clock: new FixedClock(NOW),
  })
  app.initialize('/workspace')
  await app.whenDurable()
  return { app, journal, received, release, storage }
}

type Braid = Awaited<ReturnType<typeof openBraid>>

/** Sends one message and waits for the agent's question. */
async function askedQuestion({ app }: Braid) {
  const send = app.send({ operationId: 'operation-send', text: 'open the door' })
  const deadline = performance.now() + 30_000
  for (;;) {
    const run = app.state().runs[0]
    const interaction = run?.interactions[0]
    if (run !== undefined && interaction?.status === 'pending') return { send, run, interaction }
    if (performance.now() >= deadline) throw new Error('The agent asked no question')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

type Question = Awaited<ReturnType<typeof askedQuestion>>

function answerWith({ run, interaction }: Question, data: Record<string, string>) {
  return {
    operationId: ANSWER_OPERATION,
    runId: run.id,
    interactionId: interaction.request.id,
    response: { id: interaction.request.id, outcome: 'accepted' as const, data },
  }
}

/** The digest anyone who reads the stored question can compute for a guessed answer. */
function guessDigest({ interaction }: Question, data: Record<string, string>): string {
  const { response } = checkInteractionResponse(interaction.request, {
    id: interaction.request.id,
    outcome: 'accepted',
    data,
  })
  const request = createInteractionResponseCommand(interaction.responseBinding, ANSWER_OPERATION, {
    ...response,
    id: interaction.responseBinding.interactionId,
  })
  return effectRequestDigest({ effectKind: 'interaction.respond', request })
}

for (const field of [
  { type: 'secret', name: 'pin', label: 'PIN', required: true },
  // A question that does not mark its field as secret can still be answered with one.
  { type: 'text', name: 'reply', label: 'Reply', required: true },
] as const satisfies readonly Field[]) {
  test(`no stored value tests a guess of a ${field.type} answer, and its repeat is recognized`, {
    timeout: 120_000,
  }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'braid-answer-digest-'))
    const right = { [field.name]: '4821' }
    let braid: Braid | undefined
    try {
      braid = await openBraid(root, field)
      const question = await askedQuestion(braid)
      const first = await braid.app.respondInteraction(answerWith(question, right))
      await first.completion
      assert.equal(first.acknowledgement.outcome, 'accepted')
      assert.deepEqual(braid.received, [right])
      braid.release()
      await question.send.completion
      await braid.app.close()

      braid = await openBraid(root, field)
      const stored = JSON.stringify([
        braid.storage.history(ANSWER_OPERATION),
        braid.journal.all(),
        braid.app.state(),
      ])
      assert.ok(stored.includes(ANSWER_OPERATION))
      for (const digest of [guessDigest(question, right), canonicalDigest(right)])
        assert.ok(!stored.includes(digest), 'a stored digest confirms the right guess')

      const same = answerWith(question, right)
      const { id } = same.response
      const refused = [
        ['OPERATION_CONFLICT', answerWith(question, { [field.name]: '4822' })],
        ['OPERATION_CONFLICT', { ...same, response: { id, outcome: 'declined' as const } }],
        ['INTERACTION_STALE', { ...same, operationId: 'operation-other-answer' }],
      ] as const
      // The snapshot of the finished run stands for the events that recorded the answer.
      assert.ok(
        !braid.journal.all().some(({ event }) => event.kind === 'run.interaction.responded'),
      )
      for (const time of ['first', 'second']) {
        for (const [code, input] of refused)
          await assert.rejects(braid.app.respondInteraction(input), { code }, `${time} ${code}`)
        const repeat = await braid.app.respondInteraction(same)
        assert.equal(repeat.replayed, true)
        assert.equal(repeat.acknowledgement.outcome, 'already-applied')
      }
      assert.deepEqual(braid.received, [], 'a repeated answer was sent to the agent again')
    } finally {
      braid?.release()
      await braid?.app.close()
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('an answer recorded with a plain digest by an older Braid is still recognized', {
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-answer-digest-old-'))
  let braid: Braid | undefined
  try {
    braid = await openBraid(root, { type: 'secret', name: 'pin', label: 'PIN', required: true })
    const question = await askedQuestion(braid)
    // The older Braid stopped after it recorded the answer and before the agent received it.
    braid.storage.reserveEffect({
      operationId: ANSWER_OPERATION,
      effectKind: 'interaction.respond',
      requestDigest: guessDigest(question, { pin: '4821' }),
      status: 'pending',
      attempt: 1,
      createdAt: NOW,
      updatedAt: NOW,
      metadata: {},
    })
    await assert.rejects(braid.app.respondInteraction(answerWith(question, { pin: '4822' })), {
      code: 'OPERATION_CONFLICT',
    })
    const resumed = await braid.app.respondInteraction(answerWith(question, { pin: '4821' }))
    await resumed.completion
    assert.equal(resumed.acknowledgement.outcome, 'accepted')
    assert.deepEqual(braid.received, [{ pin: '4821' }])
    braid.release()
    await question.send.completion
  } finally {
    braid?.release()
    await braid?.app.close()
    await rm(root, { recursive: true, force: true })
  }
})
