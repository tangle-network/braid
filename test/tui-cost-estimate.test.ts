/**
 * What a conversation cost, as a person reads it at 80x24: the real terminal app over a virtual
 * terminal and the shipped rpc loop, with an execution port that reports each turn's usage the
 * way a provider does. A runner on a subscription reports what its tokens would cost at list
 * price, and nobody is billed that amount, so an estimate must never read as spend.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { TuiMainScreen } from '@earendil-works/pi-tui'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createBraidApplication } from '../src/app/composition.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import { DEFAULT_RUN_CAPABILITIES } from '../src/ports/execution.js'
import { runRpc } from '../src/views/headless/rpc.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { FlowRecording } from './support/flow-recording.js'

const ESTIMATE_NOTE = 'estimate, not a bill; a subscription seat is not billed per token'

async function waitUntil(
  predicate: () => boolean,
  what: string,
  screen: () => string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline) {
      throw new Error(`Timed out waiting for ${what}; screen:\n${screen()}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** What one turn's provider says about its cost, as final-event metadata. */
type TurnCost = Readonly<Record<string, unknown>>

function reportingExecution(costs: readonly TurnCost[]): ExecutionPort {
  let turn = 0
  return {
    capabilities: () => DEFAULT_RUN_CAPABILITIES,
    admit: (input) => ({ providerSessionId: input.sessionId ?? 'session-cost' }),
    async *streamTurn(input) {
      const cost = costs[Math.min(turn, costs.length - 1)] ?? {}
      turn += 1
      yield {
        type: 'final',
        status: 'completed',
        reason: 'completed',
        text: `Answer ${turn}.`,
        metadata: { tokenUsage: { input: 1200, output: 340 }, ...cost },
        task: { id: input.runId, intent: input.text },
        timestamp: '2026-12-14T00:00:00.000Z',
      }
    },
  }
}

interface CostState {
  readonly runs?: readonly {
    readonly costStatus?: string
    readonly costUsd?: number
    readonly estimatedCostUsd?: number
    readonly costLabel?: string
    readonly costNote?: string
  }[]
  readonly sessionUsage?: {
    readonly cost?: { readonly label?: string; readonly note?: string; readonly shortNote?: string }
  }
}

/** The full state the shipped rpc loop answers with; its shutdown closes the application. */
async function rpcState(app: ReturnType<typeof createBraidApplication>): Promise<CostState> {
  const responses: { type?: string; requestId?: string; state?: CostState }[] = []
  const lines = [
    {
      version: 1,
      requestId: 'req-init',
      command: 'initialize',
      params: { workspace: '/workspace', subscribe: false },
    },
    { version: 1, requestId: 'req-full', command: 'get_state', params: { projection: 'full' } },
    { version: 1, requestId: 'req-stop', operationId: 'op-cost-stop', command: 'shutdown' },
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
  const full = responses.find(
    (response) => response.type === 'state' && response.requestId === 'req-full',
  )?.state
  assert.ok(full, 'rpc answered get_state')
  return full
}

function startTerminal(app: ReturnType<typeof createBraidApplication>, recording: FlowRecording) {
  const { terminal } = recording
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => {
      operation += 1
      return `operation-cost-${operation}`
    },
  })
  const done = view.start()
  const screen = (): string => terminal.getViewport().join('\n')
  const completed = (): number =>
    app.state().runs.filter((run) => run.status === 'completed').length
  const send = async (text: string, runs: number): Promise<void> => {
    terminal.sendInput(text)
    terminal.sendInput('\r')
    await waitUntil(() => completed() === runs, `run ${runs}`, screen)
    await terminal.waitForRender()
  }
  /** The status row: the one row that names the profile beside the composer. */
  const statusRow = (): string =>
    terminal
      .getViewport()
      .filter((line) => line.includes(' · '))
      .at(-1) ?? ''
  return { terminal, view, done, screen, send, statusRow }
}

test('an estimated cost reads as an estimate on the status line, in the run summary and in rpc at 80x24', async () => {
  const app = createBraidApplication({
    fixture: 'deterministic',
    execution: reportingExecution([
      { estimatedCostUsd: 0.4231, usdKnown: false },
      { estimatedCostUsd: 0.1, usdKnown: false },
    ]),
  })
  app.initialize('/workspace')
  const recording = new FlowRecording('cost-estimate', process.env.BRAID_COST_CAPTURE_ROOT, 80, 24)
  const { terminal, view, done, screen, send, statusRow } = startTerminal(app, recording)
  let stopped = false
  try {
    await terminal.waitForRender()
    await send('hello', 1)

    // The status line: the amount is marked as an estimate and says who is not billed for it.
    await waitUntil(() => /~\$0\.42 est\./u.test(statusRow()), 'the estimate', screen)
    assert.match(statusRow(), /~\$0\.42 est\. · not billed on a seat/u)
    // Nowhere on the screen does the amount stand as plain spend.
    assert.doesNotMatch(screen(), /(?<!~)\$0\.42/u)
    for (const line of terminal.getViewport()) {
      assert.ok(line.length <= 80, `no row passes 80 columns: ${line}`)
    }
    await recording.frame('estimate-on-the-status-line')

    // A second estimated turn adds to the conversation's total, still an estimate.
    await send('again', 2)
    await waitUntil(() => /~\$0\.52 est\./u.test(statusRow()), 'the total', screen)
    assert.match(statusRow(), /~\$0\.52 est\. · not billed on a seat/u)
    await recording.frame('two-turns-total')

    // The run summary: F2 opens activity, Tab the runs, Enter the focused run's details.
    terminal.sendInput('\u001bOQ')
    await terminal.waitForRender()
    terminal.sendInput('\t')
    await terminal.waitForRender()
    terminal.sendInput('\r')
    await terminal.waitForRender()
    // The details are longer than 24 rows; page down until the cost row is on screen.
    let summary = screen()
    for (let page = 0; page < 12 && !screen().includes(`cost: ${ESTIMATE_NOTE}`); page += 1) {
      terminal.sendInput('\u001b[6~')
      await terminal.waitForRender()
      summary += `\n${screen()}`
    }
    assert.ok(
      screen().includes(`cost: ${ESTIMATE_NOTE}`),
      `the run summary says what the estimate is, on one row:\n${summary}`,
    )
    assert.match(summary, /~\$0\.1000 est\./u)
    assert.doesNotMatch(summary, /cost measurement: estimated/u)
    await recording.frame('run-summary-names-the-estimate')
    terminal.sendInput('\u001b')
    terminal.sendInput('\u001b')
    await terminal.waitForRender()
    await recording.finish('Cost: an estimate on the status line and in the run summary at 80x24')

    view.stop()
    await done
    stopped = true

    // rpc: every client gets the same words beside the numbers.
    const state = await rpcState(app)
    assert.deepEqual(
      state.runs?.map((run) => ({
        status: run.costStatus,
        spend: run.costUsd,
        estimate: run.estimatedCostUsd,
        label: run.costLabel,
        note: run.costNote,
      })),
      [
        {
          status: 'estimated',
          spend: undefined,
          estimate: 0.4231,
          label: '~$0.42 est.',
          note: ESTIMATE_NOTE,
        },
        {
          status: 'estimated',
          spend: undefined,
          estimate: 0.1,
          label: '~$0.10 est.',
          note: ESTIMATE_NOTE,
        },
      ],
    )
    assert.deepEqual(state.sessionUsage?.cost, {
      label: '~$0.52 est.',
      note: ESTIMATE_NOTE,
      shortNote: 'not billed on a seat',
    })
  } finally {
    if (!stopped) {
      view.stop()
      await done
      await app.close()
    }
  }
})

test('a cost the provider reported in full reads as spend, and a turn with no cost shows none', async () => {
  const reported = createBraidApplication({
    fixture: 'deterministic',
    execution: reportingExecution([{ costUsd: 0.4231 }]),
  })
  reported.initialize('/workspace')
  const first = startTerminal(reported, new FlowRecording('cost-reported', undefined, 80, 24))
  let firstStopped = false
  try {
    await first.terminal.waitForRender()
    await first.send('hello', 1)
    await waitUntil(() => /\$0\.42/u.test(first.statusRow()), 'the reported cost', first.screen)
    assert.doesNotMatch(first.screen(), /\best\.|not billed|~\$/u)
    first.view.stop()
    await first.done
    firstStopped = true
    const state = await rpcState(reported)
    assert.equal(state.runs?.[0]?.costStatus, 'reported')
    assert.equal(state.runs?.[0]?.costLabel, '$0.42')
    assert.equal(state.runs?.[0]?.costNote, undefined)
    assert.deepEqual(state.sessionUsage?.cost, { label: '$0.42' })
  } finally {
    if (!firstStopped) {
      first.view.stop()
      await first.done
      await reported.close()
    }
  }

  const silent = createBraidApplication({
    fixture: 'deterministic',
    execution: reportingExecution([{}]),
  })
  silent.initialize('/workspace')
  const second = startTerminal(silent, new FlowRecording('cost-unknown', undefined, 80, 24))
  let secondStopped = false
  try {
    await second.terminal.waitForRender()
    await second.send('hello', 1)
    assert.doesNotMatch(second.screen(), /\$\d|\best\.|not billed/u)
    second.view.stop()
    await second.done
    secondStopped = true
    const state = await rpcState(silent)
    assert.equal(state.runs?.[0]?.costStatus, 'unknown')
    assert.equal(state.runs?.[0]?.costLabel, undefined)
    assert.equal(state.sessionUsage?.cost, undefined)
  } finally {
    if (!secondStopped) {
      second.view.stop()
      await second.done
      await silent.close()
    }
  }
})
