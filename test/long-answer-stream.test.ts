import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { createDurableBraidApplication, DETERMINISTIC_PROFILE } from '../src/app/composition.js'
import type { BraidRuntimeEvent, RuntimeEventEnvelope } from '../src/domain/runtime-events.js'
import type { BraidState } from '../src/domain/state.js'
import { projectSemanticEvent } from '../src/views/shared/semantic-projection.js'
import { SequenceIds } from '../src/ports/ids.js'

const AT = '2026-12-26T00:00:00.000Z'

function lines(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `Line ${String(index).padStart(5, '0')} ${'the answer goes on '.repeat(10)}\n`,
  )
}

function answerText(state: BraidState, kind: 'text' | 'reasoning'): string {
  return (
    state.messages
      .filter((message) => message.role === 'assistant')
      .flatMap((message) => message.parts)
      .find((part) => part.kind === kind)?.text ?? ''
  )
}

/** Streams the pieces as one text part; returns its text while it streams, at its end, reopened. */
async function streamed(
  pieces: readonly string[],
  kind: 'text' | 'reasoning' = 'text',
  deltas?: string[],
): Promise<readonly string[]> {
  const root = await mkdtemp(join(tmpdir(), 'braid-long-answer-'))
  let finish!: () => void
  const read = new Promise<void>((resolve) => {
    finish = resolve
  })
  async function* answer(runId: string): AsyncIterable<RuntimeEventEnvelope> {
    let sequence = 0
    let text = ''
    const envelope = (event: BraidRuntimeEvent): RuntimeEventEnvelope => {
      sequence += 1
      return { runId, eventId: `provider-event-${sequence}`, sequence, receivedAt: AT, event }
    }
    for (const delta of pieces) {
      text += delta
      yield envelope({
        type: 'message.part.updated',
        part: { id: 'text-1', sessionID: 'session-1', messageID: 'message-1', type: kind, text },
        delta,
      })
    }
    await read
    yield envelope({
      type: 'final',
      status: 'completed',
      reason: 'completed',
      text,
      task: { id: runId, intent: 'write a long answer' },
      timestamp: AT,
    } as BraidRuntimeEvent)
  }
  const options = {
    path: join(root, 'braid.sqlite'),
    workspaceRoot: root,
    credentialStore: new MemoryCredentialStore(),
    profile: DETERMINISTIC_PROFILE,
    ids: new SequenceIds(),
    execution: { streamTurn: (input: { readonly runId: string }) => answer(input.runId) },
  }
  const { app } = await createDurableBraidApplication(options)
  app.initialize(root)
  await app.whenDurable()
  const run = app.send({ operationId: 'op-long-answer', text: 'write a long answer' })
  await run.admissionReady
  while (
    (app.state().runs.find((item) => item.id === run.runId)?.lastProviderSequence ?? 0) <
    pieces.length
  )
    await new Promise((resolve) => setTimeout(resolve, 1))
  const live = answerText(app.state(), kind)
  finish()
  await run.completion
  const finished = answerText(app.state(), kind)
  if (deltas) {
    for (const entry of app.events()) {
      if (entry.event.kind !== 'run.part.updated' || entry.event.part.kind !== kind) continue
      const { delta } = projectSemanticEvent(entry)
      if (typeof delta === 'string') deltas.push(delta)
    }
  }
  await app.close()

  const reopened = await createDurableBraidApplication(options)
  const resumed = answerText(reopened.app.state(), kind)
  await reopened.app.close()
  return [live, finished, resumed]
}

function assertWhole(texts: readonly string[], expected: string): void {
  for (const [index, when] of ['while it streams', 'at its end', 'reopened'].entries())
    assert.ok(texts[index] === expected, `${when}: ${texts[index]?.length} of ${expected.length}`)
}

test('an answer longer than one journal event stays whole on screen and in the journal', {
  timeout: 120_000,
}, async () => {
  const pieces = lines(700)
  const expected = pieces.join('')
  assert.ok(expected.length > 2 * 64 * 1024)
  assertWhole(await streamed(pieces), expected)
})

test('an answer that is already long at its first update stays whole and goes on', {
  timeout: 120_000,
}, async () => {
  const [first, ...rest] = [lines(500).join(''), ...lines(3)]
  assert.ok(first !== undefined && first.length > 64 * 1024)
  assertWhole(await streamed([first, ...rest]), [first, ...rest].join(''))
})

test('a final text that no longer fits the run does not cut the answer it repeats', {
  timeout: 120_000,
}, async () => {
  const pieces = Array.from({ length: 6 }, () => lines(250).join(''))
  const expected = pieces.join('')
  assert.ok(expected.length > 256 * 1024 && expected.length < 512 * 1024)
  assertWhole(await streamed(pieces), expected)
})

test('text and reasoning publish stable deltas and flush the pending tail once', {
  timeout: 120_000,
}, async () => {
  for (const kind of ['text', 'reasoning'] as const) {
    const deltas: string[] = []
    const expected = 'Ready.\n[redacted bearer]\nDone.'
    const texts = await streamed(['Ready.\nBearer fixture', '-sample-value\nDone.'], kind, deltas)
    assertWhole(texts, expected)
    assert.deepEqual(deltas, ['Ready.\n', '[redacted bearer]\n', 'Done.'])
  }
  const deltas: string[] = []
  assertWhole(await streamed(['One reply.'], 'text', deltas), 'One reply.')
  assert.deepEqual(deltas, ['', 'One reply.'])
})
