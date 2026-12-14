import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TuiMainScreen } from '@earendil-works/pi-tui'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createBraidApplication } from '../src/app/composition.js'
import { laneStatePath, reportAttention } from '../src/bin/attention-reporters.js'
import {
  createInteractionRequest,
  rebindInteractionRequest,
} from '../src/app/interaction-request.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import { runRpc } from '../src/views/headless/rpc.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { heldFixtureExecution } from './support/held-fixture.js'
import { RecordingTerminal } from './support/recording-terminal.js'
import { interactionResponseRunCapabilities } from './support/run-capabilities.js'

async function waitUntil(
  label: string,
  condition: () => boolean,
  screen: () => readonly string[],
  timeoutMs = 10_000,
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

/** Writes the frame and its recording when a capture run asks for evidence. */
async function writeCapture(terminal: RecordingTerminal, name: string, title: string) {
  const root = process.env.BRAID_ATTENTION_CAPTURE_ROOT
  if (!root) return
  await mkdir(root, { recursive: true })
  const frame = terminal.getViewport().join('\n')
  await writeFile(join(root, `${name}.txt`), `${frame.replace(/[ \t]+$/gmu, '')}\n`)
  await writeFile(join(root, `${name}.cast`), terminal.cast(title))
}

test('a run that waits in another conversation is marked in the work strip, the conversation list and rpc at 80x24', async () => {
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
  const terminal = new RecordingTerminal(80, 24)
  let operation = 0
  const controller = createApplicationUiController(app)
  // The same view feeds the two readers that have no screen: the terminal Braid runs in, told
  // with Program Status Protocol reports, and a supervisor, told with the state file.
  const lane = await mkdtemp(join(tmpdir(), 'braid-attention-lane-'))
  const reported: string[] = []
  const attention = reportAttention({
    controller,
    statePath: laneStatePath(join(lane, 'braid.json')),
  })
  attention.attachTerminal((report) => reported.push(report.slice(7, -2)))
  const view = new BraidTerminalApp({
    controller,
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `op-attention-${++operation}`,
  })
  const done = view.start()
  const screen = () => terminal.getViewport()
  const drawn = () => screen().join('\n')
  const type = async (text: string) => {
    for (const character of text) terminal.sendInput(character)
    await terminal.waitForRender()
    terminal.sendInput('\r')
  }
  let stopped = false
  try {
    await terminal.waitForRender()
    await type('run A')
    await waitUntil('run A start', () => app.state().activeRuns.length === 1, screen)
    const first = app.state().conversationId
    await type('/new B conversation')
    await waitUntil('/new', () => app.state().conversationId !== first, screen)
    ask()
    await waitUntil(
      'run A waiting on its permission',
      () => app.state().runs.find((run) => run.conversationId === first)?.status === 'waiting',
      screen,
    )
    await type('run B')
    await waitUntil('run B admission', () => app.state().activeRuns.length === 2, screen)

    // Two conversations run at once. The user looks at B; A is the one that needs them.
    await waitUntil(
      'the work strip naming the waiting run',
      () => screen().some((line) => /^work .+ · waiting for you/u.test(line.trimStart())),
      screen,
    )
    const strip = screen().filter((line) => /^(?:focus|work) /u.test(line.trimStart()))
    assert.equal(strip.length, 2, `work strip rows:\n${drawn()}`)
    assert.ok(
      strip.some((line) => /^focus /u.test(line.trimStart()) && !/waiting for you/u.test(line)),
      `the open conversation's own run is not marked as waiting:\n${drawn()}`,
    )
    // The request's own notice says how to answer it; the count beside it says how many
    // conversations other than the open one need their user.
    assert.match(drawn(), /permission waiting · alt\+p/u)
    assert.ok(
      screen().some(
        (line) => /1 waiting for you/u.test(line) && !/^(?:focus|work) /u.test(line.trimStart()),
      ),
      `the status line counts the conversation that waits elsewhere:\n${drawn()}`,
    )
    await writeCapture(
      terminal,
      '80x24-two-conversations-work-strip',
      'Two conversations run; the one that waits for its user is marked',
    )

    const value = (report: string | undefined, key: string): string | undefined => {
      const pair = report?.split(':').find((candidate) => candidate.startsWith(`${key}=`))
      return pair === undefined
        ? undefined
        : Buffer.from(pair.slice(key.length + 1), 'base64').toString('utf8')
    }
    const root = reported.findLast((report) => !report.includes(':id=') && report !== 'state=clear')
    assert.ok(
      root?.startsWith('state=blocked:kind=permission:app=braid:msg='),
      `the terminal hears that Braid waits on a permission: ${reported.join(' | ')}`,
    )
    assert.equal(value(root, 'msg'), 'waiting for you: New conversation')
    const records = new Map<string, string>()
    for (const report of reported) {
      const id = report.split(':').find((pair) => pair.startsWith('id='))
      if (id !== undefined) records.set(id, report)
    }
    const described = (report: string): string => {
      const kind = report.includes(':kind=permission:') ? 'permission' : 'none'
      return `${report.split(':id=')[0]} ${kind} ${value(report, 'title')}`
    }
    assert.deepEqual(
      [...records.values()].map(described).sort(),
      ['state=blocked permission New conversation', 'state=working none B conversation'],
      'each running conversation has its own record',
    )
    const statePath = laneStatePath(join(lane, 'braid.json'))
    const laneState = async () => {
      try {
        return JSON.parse(await readFile(statePath, 'utf8')) as {
          conversation: string
          run: { id: string; status: string; error: string | null } | null
          attention: { kind: string } | null
        }
      } catch {
        return undefined
      }
    }
    const waitingRun = app.state().runs.find((run) => run.conversationId === first)
    let written = await laneState()
    const deadline = Date.now() + 5_000
    while (written?.attention?.kind !== 'permission' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      written = await laneState()
    }
    assert.deepEqual(
      { conversation: written?.conversation, run: written?.run, kind: written?.attention?.kind },
      {
        conversation: String(first),
        run: { id: String(waitingRun?.id), status: 'running', error: null },
        kind: 'permission',
      },
      'the state file names the run that waits, though another conversation is open',
    )

    await type('/open')
    await waitUntil('the conversation list', () => /conversations/u.test(drawn()), screen)
    await waitUntil(
      'the waiting conversation marked in the list',
      () => /waiting for you · permission/u.test(drawn()),
      screen,
    )
    const rows = screen().filter((line) => /waiting for you|working · /u.test(line))
    assert.ok(
      rows.some((line) => /B conversation/u.test(line) && /working · /u.test(line)),
      `the open conversation reads as working in the list:\n${drawn()}`,
    )
    assert.ok(
      rows.every((line) => line.length <= 80),
      `every row fits 80 columns:\n${drawn()}`,
    )
    await writeCapture(
      terminal,
      '80x24-two-conversations-list',
      'The conversation list marks the conversation that waits for its user',
    )
    terminal.sendInput('\u001b')
    await terminal.waitForRender()

    view.stop()
    await done
    stopped = true

    // `braid rpc` answers the same question for a program that cannot see the screen.
    const responses: {
      requestId?: string
      type: string
      state?: {
        attention?: {
          waiting: number
          working: number
          detached: number
          runs: { state: string; need?: string; terminal: boolean; conversationId: string }[]
        }
        conversations?: { attention?: unknown }[]
      }
    }[] = []
    const lines = [
      {
        version: 1,
        requestId: 'req-init',
        command: 'initialize',
        params: { workspace: '/workspace', subscribe: false },
      },
      {
        version: 1,
        requestId: 'req-summary',
        command: 'get_state',
        params: { projection: 'summary' },
      },
      { version: 1, requestId: 'req-full', command: 'get_state', params: { projection: 'full' } },
      { version: 1, requestId: 'req-stop', operationId: 'op-attention-stop', command: 'shutdown' },
    ]
    async function* input(): AsyncGenerator<string> {
      yield `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`
    }
    await runRpc(createApplicationUiController(app), input(), {
      write: (chunk) => {
        responses.push(JSON.parse(chunk))
        return true
      },
    })
    for (const requestId of ['req-summary', 'req-full']) {
      const attention = responses.find(
        (response) => response.type === 'state' && response.requestId === requestId,
      )?.state?.attention
      assert.deepEqual(
        attention === undefined
          ? undefined
          : {
              waiting: attention.waiting,
              working: attention.working,
              detached: attention.detached,
              runs: attention.runs.map((run) => ({
                state: run.state,
                need: run.need,
                terminal: run.terminal,
                elsewhere: run.conversationId === first,
              })),
            },
        {
          waiting: 1,
          working: 1,
          detached: 0,
          runs: [
            { state: 'waiting', need: 'permission', terminal: false, elsewhere: true },
            { state: 'working', need: undefined, terminal: false, elsewhere: false },
          ],
        },
        `${requestId} names every active run's state`,
      )
    }
    const full = responses.find(
      (response) => response.type === 'state' && response.requestId === 'req-full',
    )
    assert.equal(
      full?.state?.conversations?.filter((conversation) => conversation.attention !== undefined)
        .length,
      2,
      'each running conversation carries its own state in the list rpc returns',
    )
  } finally {
    held.release()
    if (!stopped) {
      view.stop()
      await done
    }
    await attention.dispose()
    await rm(lane, { recursive: true, force: true })
  }
})
