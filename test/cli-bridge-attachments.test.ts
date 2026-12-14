/**
 * Files and images sent with a turn, through the shipped entry: `braid rpc` over one CLI Bridge
 * connection. The Bridge is the runtime fixture; it records the turn body it received and answers
 * with the attachment paths it saw. No model is called.
 *
 * Braid must carry the text and each attachment to the Bridge as canonical input parts, refuse a
 * path no runner could open, show what was attached in the transcript, and keep it in the journal.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import {
  type BraidRpcProcess,
  createBraidRpcHome,
  startBraidRpc,
} from './support/braid-rpc-process.js'
import { startRuntimeBridgeServer } from './support/runtime-bridge-server.js'

const runners = [
  { harness: 'claude-code', model: 'claude-opus-5-5' },
  { harness: 'codex', model: 'gpt-5.5' },
] as const

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

type InputPart = Readonly<Record<string, unknown>>

/** The input a turn body carries, on the retained route (`parts`) or as one chat message. */
function inputPartsOf(body: Readonly<Record<string, unknown>>): readonly InputPart[] {
  if (Array.isArray(body.parts)) return body.parts as InputPart[]
  const messages = Array.isArray(body.messages) ? (body.messages as InputPart[]) : []
  const content = messages.at(-1)?.content
  return Array.isArray(content) ? (content as InputPart[]) : []
}

for (const { harness, model } of runners) {
  test(`an image and a file sent with a ${harness} turn reach the Bridge as input parts and stay in the journal`, {
    timeout: 120_000,
  }, async () => {
    const home = await createBraidRpcHome(`attach-${harness}`)
    const bearer = randomBytes(24).toString('hex')
    const image = join(home.workspace, 'drawing.png')
    const notes = join(home.workspace, 'notes.txt')
    await writeFile(image, ONE_PIXEL_PNG)
    await writeFile(notes, 'notes for the turn\n')
    const bridge = await startRuntimeBridgeServer({
      expectedBearer: bearer,
      advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
      nativeRetainedBackends: [harness],
      responseText: (body) =>
        `RECEIVED ${inputPartsOf(body)
          .filter((part) => part.type !== 'text')
          .map((part) => `${String(part.type)}=${String(part.path)}`)
          .join(' ')}`,
    })
    const prompt = 'Describe the attached image.'
    let rpc: BraidRpcProcess | undefined
    try {
      rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })

      // A relative path names nothing a runner can open: refused before any run starts.
      const relative = await rpc.request('send', {
        operationId: 'op-attach-relative',
        params: { text: prompt, parts: [{ type: 'image', path: 'drawing.png' }] },
      })
      assert.equal(relative.type, 'error', JSON.stringify(relative))
      assert.equal(relative.type === 'error' && relative.code, 'INVALID_PARAMS')
      assert.match(relative.type === 'error' ? relative.message : '', /absolute path/u)
      assert.equal(bridge.requests.length, 0)

      const sent = await rpc.request('send', {
        operationId: 'op-attach-send',
        params: {
          text: prompt,
          parts: [
            { type: 'image', path: image, mediaType: 'image/png' },
            { type: 'file', path: notes },
          ],
        },
      })
      assert.equal(sent.type, 'ack', JSON.stringify(sent))
      const finished = await rpc.until('a completed run', ({ state }) =>
        state.runs.some((candidate) => candidate.status === 'completed'),
      )

      // The Bridge received the text first, then each attachment unchanged, in one turn.
      assert.equal(bridge.requests.length, 1)
      assert.deepEqual(inputPartsOf(bridge.requests[0]?.body ?? {}), [
        { type: 'text', text: prompt },
        { type: 'image', path: image, mediaType: 'image/png' },
        { type: 'file', path: notes },
      ])
      // The same run's output names what the Bridge saw.
      const shown = (state: typeof finished.state): void => {
        assert.ok(
          state.messages.some(
            (message) =>
              message.role !== 'user' &&
              message.text.includes(`RECEIVED image=${image} file=${notes}`),
          ),
          JSON.stringify(state.messages),
        )
        const user = state.messages.find((message) => message.role === 'user')
        assert.ok(user?.text.includes(prompt), JSON.stringify(state.messages))
        assert.ok(user?.text.includes(`[Image: ${image}]`), JSON.stringify(state.messages))
        assert.ok(user?.text.includes(`[File: ${notes}]`), JSON.stringify(state.messages))
      }
      shown(finished.state)
      await rpc.shutdown()

      // A new process reads the turn back from the journal with its attachments.
      rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
      shown((await rpc.full()).state)
      assert.equal(bridge.requests.length, 1)
      await rpc.shutdown()
    } finally {
      await rpc?.kill()
      await bridge.close()
      await home.remove()
    }
  })
}
