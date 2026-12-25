/**
 * A run says several things, each its own part, and its provider names the final text at the end.
 * That text repeats what the parts show, or it is an answer no part carried. No stand-in Bridge can
 * leave its last text out of the stream, so this runs on a scripted provider at the execution port.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createBraidApplication } from '../src/app/composition.js'
import type { BraidRuntimeEvent, RuntimeEventEnvelope } from '../src/domain/runtime-events.js'
import type { ExecutionPort } from '../src/ports/execution.js'

const AT = '2026-12-25T00:00:00.000Z'

/** The texts of the finished turn, in the order a person reads them. */
async function shownTexts(said: readonly string[], finalText: string): Promise<readonly unknown[]> {
  const execution: ExecutionPort = {
    async *streamTurn({ runId }) {
      let sequence = 0
      const envelope = (event: BraidRuntimeEvent): RuntimeEventEnvelope => {
        sequence += 1
        return {
          runId,
          eventId: `${runId}:event-${sequence}`,
          sequence,
          receivedAt: AT,
          event,
        }
      }
      for (const [index, text] of said.entries())
        yield envelope({
          type: 'message.part.updated',
          part: {
            id: `text-${index}`,
            sessionID: 'session-final-text',
            messageID: `message-${index}`,
            type: 'text',
            text,
          },
          delta: text,
        })
      yield envelope({
        type: 'final',
        status: 'completed',
        reason: 'completed',
        text: finalText,
        task: { id: runId, intent: 'count' },
        timestamp: AT,
      } as BraidRuntimeEvent)
    },
  }
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  try {
    app.initialize('/workspace')
    await app.send({ operationId: 'operation-final-text', text: 'How many failed?' }).completion
    return (
      app
        .state()
        .messages.at(-1)
        ?.parts.filter((part) => part.kind === 'text')
        .map((part) => part.text) ?? []
    )
  } finally {
    await app.close()
  }
}

test('a last answer that no part carried is shown last, also when an earlier text contains it', async () => {
  const said = ['Of 512 tests, some failed.', 'Counting them.']
  assert.deepEqual(await shownTexts(said, '12'), [...said, '12'])
})

test('a final text that repeats the parts is not shown again', async () => {
  const said = ['Of 512 tests, some failed.', 'Counting them.', 'It is 12.']
  assert.deepEqual(await shownTexts(said, said.join('\n\n')), said, 'the whole text')
  assert.deepEqual(await shownTexts(said, said.slice(1).join(' ')), said, 'the last two texts')
})
