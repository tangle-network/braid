import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import type { BraidApplication } from '../src/app/application.js'
import { createBraidApplication } from '../src/app/composition.js'
import { draftProfileFromFeedback } from '../src/app/profile-learning.js'
import type { BraidResponse } from '../src/views/headless/protocol.js'
import { runRpc } from '../src/views/headless/rpc.js'

const PROFILE = defineAgentProfile({
  name: 'Reviewed engineering profile',
  description: 'Keep the user’s tests meaningful.',
  harness: 'pi',
  model: { default: 'openai/gpt-5' },
  prompt: { instructions: ['Preserve public behavior.'] },
  metadata: { privateNote: 'PRIVATE-LEARNING-CANARY' },
})
const REASON =
  'Preserve the expected result; repair the implementation before changing an assertion.'

async function prepare(app: BraidApplication): Promise<string> {
  const sent = app.send({
    operationId: 'op-learning-run',
    text: 'Fix the Unicode implementation without weakening the test.',
  })
  await sent.completion
  await app.feedback.record({
    operationId: 'op-learning-correction',
    runId: sent.runId,
    outcome: 'reject',
    reason: REASON,
  })
  return sent.runId
}

const rpcSessions = new Map<
  BraidApplication,
  { input: PassThrough; responses: BraidResponse[]; completion: Promise<number>; serial: number }
>()

async function rpc(
  app: BraidApplication,
  commands: readonly Record<string, unknown>[],
): Promise<BraidResponse[]> {
  let session = rpcSessions.get(app)
  if (session === undefined) {
    const input = new PassThrough({ encoding: 'utf8' })
    const responses: BraidResponse[] = []
    async function* lines() {
      for await (const chunk of input) yield String(chunk)
    }
    const completion = runRpc(createApplicationUiController(app), lines(), {
      write(chunk) {
        responses.push(
          ...chunk
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as BraidResponse),
        )
        return true
      },
    })
    session = { input, responses, completion, serial: 0 }
    rpcSessions.set(app, session)
    input.write(
      `${JSON.stringify({ version: 1, requestId: 'init', command: 'initialize', params: { workspace: app.state().workspace } })}\n`,
    )
    await waitFor(async () =>
      responses.some((item) => item.type === 'ack' && item.requestId === 'init'),
    )
  }
  const offset = session.responses.length
  for (const command of commands) {
    const requestId = `req-${session.serial++}`
    session.input.write(`${JSON.stringify({ version: 1, requestId, ...command })}\n`)
    const responses = session.responses
    await waitFor(async () =>
      responses
        .slice(offset)
        .some(
          (item) => (item.type === 'ack' || item.type === 'error') && item.requestId === requestId,
        ),
    )
  }
  return session.responses.slice(offset)
}

async function closeRpc(app: BraidApplication): Promise<void> {
  const session = rpcSessions.get(app)
  if (session === undefined) return
  session.input.end()
  await session.completion
  rpcSessions.delete(app)
}

function ack(responses: readonly BraidResponse[], index = 0): unknown {
  const response = responses.filter((item) => item.type === 'ack')[index]
  assert(
    response?.type === 'ack',
    JSON.stringify(responses.filter((item) => item.type === 'error')),
  )
  return response.result
}

test('a feedback draft is portable, and the learn and advice commands are gone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-profile-learning-'))
  const target = join(root, 'learned.json')
  const existing = join(root, 'existing.json')
  const app = createBraidApplication({
    fixture: 'deterministic',
    profile: PROFILE,
    chunkDelayMs: 0,
  })
  app.initialize(root)
  try {
    for (const command of ['learn_profile', 'runner_advice']) {
      const refused = await rpc(app, [{ command, params: { task: 'next' } }])
      assert(
        refused.some(
          (item) => item.type === 'error' && item.message.includes(`Unknown command: ${command}`),
        ),
        JSON.stringify(refused),
      )
    }
    await assert.rejects(
      async () =>
        draftProfileFromFeedback(app.runtimeSelection.profile(), await app.feedback.list()),
      (error: unknown) =>
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'PROFILE_LESSONS_UNAVAILABLE',
    )
    await prepare(app)
    const draft = await draftProfileFromFeedback(
      app.runtimeSelection.profile(),
      await app.feedback.list(),
    )
    assert.equal(draft.status, 'unmeasured')
    assert.equal(draft.redacted, true)
    assert.equal(draft.profile.harness, PROFILE.harness)
    assert.deepEqual(draft.profile.model, PROFILE.model)
    assert.equal(draft.profile.description, PROFILE.description)
    assert.match(draft.profile.prompt?.instructions?.join('\n') ?? '', /Preserve public behavior/u)
    assert.match(draft.profile.prompt?.instructions?.join('\n') ?? '', /repair the implementation/u)
    assert.doesNotMatch(JSON.stringify(draft), /PRIVATE-LEARNING-CANARY/u)
    await assert.rejects(access(target))
    assert.deepEqual(app.runtimeSelection.profile(), PROFILE)
    const save = {
      command: 'save_profile',
      operationId: 'op-save-learned',
      params: { ref: target, profile: draft.profile, createOnly: true },
    }
    const saved = await rpc(app, [save, save])
    ack(saved)
    assert(saved.some((item) => item.type === 'ack' && item.replayed === true))
    const loaded = defineAgentProfile(JSON.parse(await readFile(target, 'utf8')))
    assert.deepEqual(loaded, draft.profile)
    const repeated = await draftProfileFromFeedback(loaded, await app.feedback.list())
    assert.equal(
      repeated.candidateDigest,
      draft.candidateDigest,
      'relearning must replace owned guidance, not stack it',
    )
    await writeFile(existing, 'private existing bytes')
    const collision = await rpc(app, [
      { ...save, operationId: 'op-save-existing', params: { ...save.params, ref: existing } },
    ])
    assert(collision.some((item) => item.type === 'error'))
    assert.equal(await readFile(existing, 'utf8'), 'private existing bytes')
    assert.deepEqual(
      app.runtimeSelection.profile(),
      PROFILE,
      'saving a candidate must not select it',
    )
    ack(
      await rpc(app, [
        {
          command: 'select_profile',
          operationId: 'op-select-learned',
          params: { ref: relative(process.cwd(), target) },
        },
      ]),
    )
    assert.deepEqual(
      app.runtimeSelection.profile(),
      draft.profile,
      'a saved profile remains selectable through its relative file reference',
    )
  } finally {
    await closeRpc(app)
    await rm(root, { recursive: true, force: true })
  }
})

async function waitFor(predicate: () => Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 30_000
  while (!(await predicate())) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting for the profile draft')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
