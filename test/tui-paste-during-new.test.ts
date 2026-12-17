import assert from 'node:assert/strict'
import test from 'node:test'
import { TuiMainScreen } from '@earendil-works/pi-tui'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createBraidApplication } from '../src/app/composition.js'
import {
  createInteractionRequest,
  rebindInteractionRequest,
} from '../src/app/interaction-request.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { heldFixtureExecution } from './support/held-fixture.js'
import { interactionResponseRunCapabilities } from './support/run-capabilities.js'
import { VirtualTerminal } from './support/virtual-terminal.js'

const PROMPT = `This turn is part of Braid's live release test. ${'Write the marker file and report it. '.repeat(20)}`

async function waitUntil(
  label: string,
  condition: () => boolean,
  screen: () => readonly string[],
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) {
      const drawn = screen().filter((line) => line.trim().length > 0)
      throw new Error(`${label} did not happen in time; screen:\n${drawn.join('\n')}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

// LIVE-07 pasted branch B's prompt while `/new` was still opening the conversation under a
// streaming run; the inline frame then drew only the composer line and B's work never showed.
test('a prompt pasted while /new is still opening is admitted and the frame keeps rendering', async () => {
  const { execution, release } = heldFixtureExecution()
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  const lifecycle = app.conversations.lifecycle
  const create = lifecycle.create.bind(lifecycle)
  let opening = false
  let resumeCreate!: () => void
  const pasted = new Promise<void>((resolve) => {
    resumeCreate = resolve
  })
  lifecycle.create = async (input) => {
    opening = true
    await pasted
    return create(input)
  }
  const terminal = new VirtualTerminal(120, 40)
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `op-paste-during-new-${++operation}`,
  })
  const done = view.start()
  try {
    await terminal.waitForRender()
    const type = async (text: string) => {
      for (const character of text) terminal.sendInput(character)
      await terminal.waitForRender()
      terminal.sendInput('\r')
    }
    await type('run A')
    await waitUntil(
      'run A start',
      () => app.state().activeRuns.length === 1,
      () => terminal.getViewport(),
    )

    await type('/new B conversation')
    await waitUntil(
      '/new to start opening',
      () => opening,
      () => terminal.getViewport(),
    )
    terminal.sendInput(`\u001b[200~${PROMPT}\u001b[201~`)
    terminal.sendInput('\r')
    resumeCreate()
    await waitUntil(
      'run B admission',
      () => app.state().activeRuns.length === 2,
      () => terminal.getViewport(),
      20_000,
    )
    await terminal.waitForRender()

    const screen = terminal.getViewport()
    const drawn = screen.filter((line) => line.trim().length > 0)
    assert.ok(drawn.length > 3, `frame drew only:\n${drawn.join('\n')}`)
    assert.ok(
      !drawn.some((line) => /queued \d+\./u.test(line)),
      `the prompt was queued behind the old run:\n${drawn.join('\n')}`,
    )
    assert.equal(app.state().queuedInputs.length, 0)
    // LIVE-07 waits for both runs in the work strip; its frame listed two while the screen drew none.
    const work = drawn.filter((line) => /^(?:focus|work) .+ · running/u.test(line.trimStart()))
    assert.equal(work.length, 2, `work strip rows:\n${drawn.join('\n')}`)
  } finally {
    resumeCreate()
    release()
    view.stop()
    await done
  }
})

// LIVE-07 again: run A asked for a permission right after `/new`, its form opened over the empty
// composer, and branch B's pasted prompt went into A's form. The request can also land while
// `/new` is still opening, before the screen's conversation changes. Focusing the asking run from
// the activity browser, as LIVE-07 does, must leave its form open or waiting, never lost.
const TIMINGS = [
  'after /new',
  'while /new opens',
  'focus from activity',
  'under the activity browser',
] as const
for (const timing of TIMINGS) {
  test(`another conversation's request waits in the status line (${timing})`, async () => {
    const held = heldFixtureExecution()
    let ask!: () => void
    const asked = new Promise<void>((resolve) => {
      ask = resolve
    })
    const request = createInteractionRequest({
      id: 'interaction-run-a',
      kind: 'permission',
      title: 'Allow tool "bash"?',
      answerSpec: { fields: [{ type: 'boolean', name: 'allow', label: 'Allow', required: true }] },
      responseScopes: ['interaction'],
      binding: {
        runId: 'run-a',
        provider: 'test-provider',
        environmentId: 'environment-run-a',
        sessionId: 'session-run-a',
        executionId: 'run-a',
        interactionId: 'interaction-run-a',
      },
    })
    let turns = 0
    const execution: ExecutionPort = {
      ...held.execution,
      capabilities: () => interactionResponseRunCapabilities(),
      async *streamTurn(input) {
        if (++turns === 1) {
          await asked
          yield {
            type: 'interaction',
            request: rebindInteractionRequest(request, {
              ...request.binding,
              runId: input.runId,
              executionId: input.runId,
            }),
          }
        }
        yield* held.execution.streamTurn(input)
      },
    }
    const app = createBraidApplication({ fixture: 'deterministic', execution })
    app.initialize('/workspace')
    let creating = false
    let resumeCreate!: () => void
    const requestSeen = new Promise<void>((resolve) => {
      resumeCreate = resolve
    })
    if (timing === 'while /new opens') {
      const lifecycle = app.conversations.lifecycle
      const create = lifecycle.create.bind(lifecycle)
      lifecycle.create = async (input) => {
        creating = true
        await requestSeen
        return create(input)
      }
    }
    const terminal = new VirtualTerminal(120, 40)
    let operation = 0
    const view = new BraidTerminalApp({
      controller: createApplicationUiController(app),
      tui: new TuiMainScreen(terminal),
      theme: createBraidTheme(false),
      workspace: '/workspace',
      nextOperationId: () => `op-foreign-interaction-${++operation}`,
    })
    const done = view.start()
    const screen = () => terminal.getViewport()
    try {
      await terminal.waitForRender()
      for (const character of 'run A') terminal.sendInput(character)
      terminal.sendInput('\r')
      await waitUntil('run A start', () => app.state().activeRuns.length === 1, screen)
      // The form's footer; the activity browser lists the same request title.
      const form = () => /alt\+a automate/u.test(screen().join('\n'))
      const waiting = () => /permission waiting/u.test(screen().join('\n'))
      if (timing === 'under the activity browser') {
        // LIVE-07's Ctrl+C for run B landed in B's form that had just opened, and denied bash.
        terminal.sendInput('\u001bOQ')
        await waitUntil(
          'the activity browser',
          () => /activity/iu.test(screen().join('\n')),
          screen,
        )
        ask()
        await waitUntil('the request', () => app.state().runs[0]?.interactions.length === 1, screen)
        await waitUntil(
          'the request in the activity browser',
          () => screen().join('\n').includes(request.title),
          screen,
        )
        assert.ok(!form(), `the form took the activity browser:\n${screen().join('\n')}`)
        terminal.sendInput('\u001b')
        await waitUntil('the form after the browser closes', form, screen)
        return
      }
      const first = app.state().conversationId
      for (const character of '/new B conversation') terminal.sendInput(character)
      terminal.sendInput('\r')
      if (timing !== 'while /new opens') {
        await waitUntil('/new', () => app.state().conversationId !== first, screen)
      } else await waitUntil('/new to start opening', () => creating, screen)
      ask()
      await waitUntil(
        'the provider request',
        () => app.state().runs[0]?.interactions.length === 1,
        screen,
      )
      resumeCreate()
      await waitUntil('the deferred request', waiting, screen)
      await waitUntil('/new', () => app.state().conversationId !== first, screen)
      terminal.sendInput(`\u001b[200~${PROMPT}\u001b[201~`)
      terminal.sendInput('\r')
      await waitUntil('run B admission', () => app.state().activeRuns.length === 2, screen)

      const runA = app.state().runs.find((run) => run.conversationId === first)
      assert.equal(runA?.interactions[0]?.status, 'pending')
      if (timing === 'focus from activity') {
        terminal.sendInput('\u001bOQ')
        await waitUntil(
          'the activity browser',
          () => /activity/iu.test(screen().join('\n')),
          screen,
        )
        terminal.sendInput('\t')
        await terminal.waitForRender()
        terminal.sendInput('\u001b[B')
        await terminal.waitForRender()
        terminal.sendInput('\r')
        await waitUntil('run A focus', () => app.state().focusedRunId === runA?.id, screen)
        await terminal.waitForRender()
        for (
          let back = 0;
          back < 4 && !/type \/ for commands/u.test(screen().join('\n'));
          back += 1
        ) {
          terminal.sendInput('\u001b')
          await terminal.waitForRender()
        }
        await waitUntil('the form or its notice', () => form() || waiting(), screen)
        if (form()) return
      }
      terminal.sendInput('\u001bp')
      await waitUntil('the opened form', form, screen)
    } finally {
      resumeCreate()
      held.release()
      view.stop()
      await done
    }
  })
}
