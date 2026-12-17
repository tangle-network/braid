/**
 * Attaching a file or an image from the terminal composer: the real terminal app over a virtual
 * terminal, a real workspace on disk, and an execution port that records the turn it was given
 * and reports which input part types it carries.
 */
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createBraidApplication } from '../src/app/composition.js'
import type { ExecuteTurnInput, ExecutionPort } from '../src/ports/execution.js'
import { DEFAULT_RUN_CAPABILITIES } from '../src/ports/execution.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { FlowRecording } from './support/flow-recording.js'

async function waitUntil(
  predicate: () => boolean,
  what: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const paste = (text: string): string => `\u001b[200~${text}\u001b[201~`

async function openComposer(
  flow: string,
  inputParts: readonly ('text' | 'file' | 'image')[] | undefined,
) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'braid-composer-attach-')))
  const image = join(workspace, 'drawing.png')
  const notes = join(workspace, 'notes.txt')
  await writeFile(image, 'not decoded by Braid')
  await writeFile(notes, 'notes for the turn\n')
  const turns: ExecuteTurnInput[] = []
  const execution: ExecutionPort = {
    capabilities: () => ({
      ...DEFAULT_RUN_CAPABILITIES,
      ...(inputParts === undefined ? {} : { inputParts }),
    }),
    async *streamTurn(input) {
      turns.push(input)
      yield {
        type: 'final',
        status: 'completed',
        reason: 'completed',
        text: 'The drawing shows a kite.',
        metadata: { tokenUsage: { input: 1, output: 1 } },
        task: { id: input.runId, intent: input.text },
        timestamp: '2026-12-14T00:00:00.000Z',
      }
    },
  }
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize(workspace)
  const recording = new FlowRecording(flow, process.env.BRAID_COMPOSER_ATTACH_CAPTURE_ROOT, 100, 30)
  const { terminal } = recording
  const { TuiMainScreen } = await import('@earendil-works/pi-tui')
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace,
    nextOperationId: () => {
      operation += 1
      return `operation-composer-attach-${operation}`
    },
  })
  const done = view.start()
  return {
    app,
    recording,
    terminal,
    view,
    turns,
    image,
    notes,
    screen: () => terminal.getViewport().join('\n'),
    async close() {
      view.stop()
      await done
      await app.close()
      await rm(workspace, { recursive: true, force: true })
    },
  }
}

test('a pasted image path and an @file reference in the composer are sent as attachments', async () => {
  const composer = await openComposer('attach', ['text', 'file', 'image'])
  const { app, recording, terminal, view, turns, image, notes } = composer
  try {
    // Dropping an image on the terminal pastes its path; the composer turns it into a reference.
    terminal.sendInput(paste(image))
    await waitUntil(() => view.editor.getText() === `@${image} `, 'the pasted image reference')
    terminal.sendInput(paste('what does this show? See @notes.txt, and ask @nobody.'))
    const typed = `@${image} what does this show? See @notes.txt, and ask @nobody.`
    await waitUntil(() => view.editor.getText() === typed, 'the composed message')
    await recording.frame('image-pasted-and-file-referenced')
    terminal.sendInput('\r')

    await waitUntil(() => turns.length === 1, 'the turn to reach the provider')
    // The provider got the text as typed and each named file once; `@nobody` names no file.
    assert.equal(turns[0]?.text, typed)
    assert.deepEqual(turns[0]?.attachments, [
      { type: 'image', path: image, mediaType: 'image/png' },
      { type: 'file', path: notes },
    ])
    await waitUntil(
      () => app.state().runs.some((run) => run.status === 'completed'),
      'the run to complete',
    )
    await terminal.waitForRender()
    // The transcript names what went with the turn.
    const user = app.state().messages.find((message) => message.role === 'user')
    assert.ok(user, 'the transcript has no user message')
    assert.ok(user.text.includes(`[Image: ${image}]`), user.text)
    assert.ok(user.text.includes(`[File: ${notes}]`), user.text)
    assert.match(composer.screen(), /Attached files:/u)
    assert.match(composer.screen(), /The drawing shows a kite\./u)
    assert.equal(view.editor.getText(), '')
    await recording.frame('turn-lists-what-was-attached')
    await recording.finish(
      'Composer: a pasted image path and an @file reference sent as attachments',
    )
  } finally {
    await composer.close()
  }
})

test('the composer says why an attachment cannot be sent when the provider carries text only', async () => {
  const composer = await openComposer('refused', undefined)
  const { app, recording, terminal, view, turns, image } = composer
  try {
    terminal.sendInput(paste(image))
    await waitUntil(() => view.editor.getText() === `@${image} `, 'the pasted image reference')
    terminal.sendInput('\r')
    await waitUntil(
      () => /does not accept image attachments/u.test(composer.screen()),
      'the plain refusal',
    )
    // Nothing ran, and the message is back in the composer to send without the image.
    assert.equal(turns.length, 0)
    assert.equal(app.state().runs.length, 0)
    assert.equal(view.editor.getText(), `@${image}`)
    await recording.frame('attachment-refused-with-the-reason')
    await recording.finish(
      'Composer: an attachment the provider cannot carry is refused with the reason',
    )
  } finally {
    await composer.close()
  }
})
