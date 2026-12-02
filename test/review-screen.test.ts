import assert from 'node:assert/strict'
import test from 'node:test'
import { TuiMainScreen } from '@earendil-works/pi-tui'
import type {
  AnalystFinding,
  ExactAnalystRunEvent,
  ExactAnalystRunResult,
} from '@tangle-network/agent-eval'
import type { EvalAnalystRequest } from '../src/adapters/analysis/eval-analyst.js'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import type { AnalysisAnalyst } from '../src/app/analysis-execution-session.js'
import { createBraidApplication } from '../src/app/composition.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId, createOperationId } from '../src/domain/ids.js'
import { DEFAULT_RUN_CAPABILITIES, type ExecutionPort } from '../src/ports/execution.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { VirtualTerminal } from './support/virtual-terminal.js'

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const TOOL_CALLS = [
  ['Bash', { command: 'npm test' }],
  ['Read', { file_path: '/workspace/src/slugify.js' }],
  ['Edit', { file_path: '/workspace/src/slugify.js', old_string: 'a', new_string: 'b' }],
  ['Bash', { command: 'npm test' }],
] as const

/** A coding turn that runs the hero's four tools and answers. */
const codingExecution: ExecutionPort = {
  capabilities: () => DEFAULT_RUN_CAPABILITIES,
  async *streamTurn(input) {
    for (const [index, [toolName, args]] of TOOL_CALLS.entries()) {
      const toolCallId = `call-${index + 1}`
      yield { type: 'tool_call', toolName, toolCallId, args }
      yield { type: 'tool_result', toolName, toolCallId, result: 'ok' }
    }
    yield {
      type: 'final',
      status: 'completed',
      reason: 'completed',
      text: 'All 6 tests pass.',
      task: { id: `task-${input.runId}`, intent: input.text },
      timestamp: '2026-12-01T00:00:00.000Z',
    }
  },
}

/** Cites the frozen run's own tool spans, found through the trace store as a real analyst does. */
class ToolCitingAnalyst implements AnalysisAnalyst {
  constructor(private readonly editClaim = 'The fix normalizes accents in src/slugify.js.') {}

  list() {
    return [
      {
        id: 'tool-citer',
        description: 'Cites the Edit and the last test run',
        version: 'test',
        cost: { kind: 'deterministic' as const },
      },
    ]
  }
  resolveAnalystIds() {
    return ['tool-citer']
  }
  async *stream(request: EvalAnalystRequest) {
    const page = await request.trace.store.queryTraces({ limit: 10 })
    const traceId = page.traces[0]?.trace_id ?? ''
    const view = await request.trace.store.viewTrace({ trace_id: traceId })
    const spans = spanRecords(view)
    const spanFor = (tool: string) =>
      spans.findLast((span) => span.name === tool || span.tool_name === tool)?.span_id ?? ''
    const finding = (id: string, claim: string, tool: string, excerpt: string): AnalystFinding =>
      ({
        schema_version: '1.0.0',
        finding_id: id,
        analyst_id: 'tool-citer',
        produced_at: '2026-12-01T00:00:00Z',
        severity: 'info',
        area: 'tool-use',
        claim,
        confidence: 0.9,
        evidence_refs: [
          {
            kind: 'span',
            uri: `trace://${traceId}/span/${spanFor(tool)}`,
            excerpt,
          },
        ],
      }) as AnalystFinding
    const result = {
      run_id: request.runId,
      correlation_id: 'review-screen',
      started_at: '2026-12-01T00:00:00Z',
      ended_at: '2026-12-01T00:00:01Z',
      findings: [
        finding('finding-edit', this.editClaim, 'Edit', 'slugify.js'),
        finding(
          'finding-untested',
          'Letters with no accent to strip have no test.',
          'Bash',
          'npm test',
        ),
      ],
      per_analyst: [],
      total_cost_usd: 0,
      execution_plan: {},
      completion: { status: 'complete' },
    } as unknown as ExactAnalystRunResult
    yield { event: { type: 'run-completed', result } as unknown as ExactAnalystRunEvent, result }
  }
}

function spanRecords(
  value: unknown,
  found: { span_id: string; name?: unknown; tool_name?: unknown }[] = [],
): { span_id: string; name?: unknown; tool_name?: unknown }[] {
  if (Array.isArray(value)) for (const item of value) spanRecords(item, found)
  else if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (typeof record.span_id === 'string')
      found.push({ span_id: record.span_id, name: record.name, tool_name: record.tool_name })
    for (const item of Object.values(record)) spanRecords(item, found)
  }
  return found
}

const FORBIDDEN_ON_REVIEW =
  /\b(?:run|event|branch|analysis)-[0-9a-f]{6,}|confidence|frozen|digest|recipe|route|analyst|\d+ms\b|promote/iu

test('the review screen leads with cited findings, sends one, and shows it in the conversation', async () => {
  const terminal = new VirtualTerminal(90, 24)
  const app = createBraidApplication({
    fixture: 'deterministic',
    execution: codingExecution,
    intelligence: { analyst: new ToolCitingAnalyst() },
  })
  app.initialize('/workspace')
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme({ color: 'truecolor' }),
    workspace: '/workspace',
    nextOperationId: () => `op-review-${++operation}`,
  })
  const done = view.start()
  const screen = () => terminal.getViewport().join('\n')
  try {
    terminal.sendInput('Make the failing test pass.')
    terminal.sendInput('\r')
    await waitUntil(() => app.state().runs.length === 1, 'the coding run')
    await app.waitForIdle()

    terminal.sendInput('/ask What did this run prove?')
    terminal.sendInput('\r')
    await waitUntil(() => app.state().analyses.some((a) => a.status === 'completed'), 'the review')
    await terminal.waitForRender()
    await waitUntil(() => /2 findings, all quoted/u.test(screen()), 'the review summary')

    const review = screen()
    assert.match(review, /Review · What did this run prove\?/u)
    assert.match(review, /1\. The fix normalizes accents in src\/slugify\.js\./u)
    assert.match(review, /↳ Edit src\/slugify\.js/u)
    assert.match(review, /↳ Bash npm test/u)
    assert.match(review, /p send to chat · i receipt · esc close/u)
    assert.doesNotMatch(review, FORBIDDEN_ON_REVIEW)

    terminal.sendInput('i')
    await terminal.waitForRender()
    assert.match(screen(), /source complete/u)
    terminal.sendInput('i')
    await terminal.waitForRender()
    assert.doesNotMatch(screen(), FORBIDDEN_ON_REVIEW)

    terminal.sendInput('p')
    await terminal.waitForRender()
    assert.match(screen(), /Send a finding to this conversation/u)
    assert.match(screen(), /Edit src\/slugify\.js/u)
    terminal.sendInput('\u001b[B')
    terminal.sendInput('\r')
    await waitUntil(() => app.state().analysisAttachments.length === 1, 'the sent finding')
    await waitUntil(() => /Sent to this conversation/u.test(screen()), 'the sent notice')
    assert.match(screen(), /no test\.\s*· sent/u)

    terminal.sendInput('\u001b')
    await terminal.waitForRender()
    assert.match(screen(), /↳ Review finding: Letters with no accent to strip have no test\./u)
  } finally {
    view.stop()
    await done
  }
})

const AT = '2026-12-01T00:00:00.000Z'
const BRIDGE: ConnectionRecord = {
  id: createConnectionId('connection-review-bridge'),
  kind: 'cli-bridge',
  name: 'CLI Bridge',
  providerOptions: { transport: 'local' },
  createdAt: AT,
  updatedAt: AT,
  lastHealth: { status: 'unknown' },
}

/**
 * One CLI Bridge serving several agents, each of which imports history into a fresh session, as
 * the Bridge at drewstone/cli-bridge 4d91429d reports for Claude Code, Codex and OpenCode. It
 * records exactly what each turn hands its agent.
 */
function recordingBridge() {
  const turns: { runner: string; text: string }[] = []
  const execution: ExecutionPort = {
    capabilities: () => DEFAULT_RUN_CAPABILITIES,
    admit: (input) => {
      const runner = input.profile.harness ?? 'none'
      return {
        capabilities: DEFAULT_RUN_CAPABILITIES,
        providerSessionId: `session-${runner}`,
        materializationReceipt: {
          provider: 'cli-bridge',
          runner,
          model: input.profile.model?.default ?? 'none',
          portableContext: 'provider-owned',
        },
      }
    },
    async *streamTurn(input) {
      turns.push({ runner: input.profile.harness ?? 'none', text: input.text })
      yield* codingExecution.streamTurn(input)
    },
  }
  return { execution, turns }
}

for (const [label, switchTo] of [
  ['the same agent', undefined],
  ['a newly selected agent', { runner: 'opencode', model: 'zai-coding-plan/glm-5.4' }],
] as const) {
  test(`a sent finding reaches ${label} with the next turn, once`, async () => {
    const bridge = recordingBridge()
    const app = createBraidApplication({
      fixture: 'deterministic',
      execution: bridge.execution,
      intelligence: { analyst: new ToolCitingAnalyst() },
    })
    app.initialize('/workspace')
    await app.configuration.selectConnection({
      connection: BRIDGE,
      operation: {
        id: createOperationId('operation-select-review-bridge'),
        kind: 'connection-change',
        requestDigest: canonicalDigest({ command: 'select_connection', connectionId: BRIDGE.id }),
        status: 'acknowledged',
        target: { kind: 'connection', id: BRIDGE.id },
        result: { connectionId: BRIDGE.id },
        createdAt: AT,
        updatedAt: AT,
        acknowledgedAt: AT,
      },
    })
    await app.conversations.branches.setRunOverrides({
      operationId: 'operation-runner-claude',
      runner: 'claude-code',
      model: 'sonnet',
    })
    const terminal = new VirtualTerminal(90, 24)
    let operation = 0
    const view = new BraidTerminalApp({
      controller: createApplicationUiController(app),
      tui: new TuiMainScreen(terminal),
      theme: createBraidTheme({ color: 'truecolor' }),
      workspace: '/workspace',
      nextOperationId: () => `op-sent-finding-${++operation}`,
    })
    const done = view.start()
    const screen = () => terminal.getViewport().join('\n')
    const turn = async (text: string, count: number) => {
      terminal.sendInput(text)
      terminal.sendInput('\r')
      await waitUntil(() => bridge.turns.length === count, `turn ${count}`)
      await app.waitForIdle()
    }
    try {
      await turn('Make the failing test pass.', 1)
      terminal.sendInput('/ask What did this run prove?')
      terminal.sendInput('\r')
      await waitUntil(() => app.state().analyses.some((a) => a.status === 'completed'), 'review')
      await terminal.waitForRender()
      await waitUntil(() => /2 findings, all quoted/u.test(screen()), 'the review summary')
      terminal.sendInput('p')
      await terminal.waitForRender()
      terminal.sendInput('\u001b[B')
      terminal.sendInput('\r')
      await waitUntil(() => app.state().analysisAttachments.length === 1, 'the sent finding')
      terminal.sendInput('\u001b')
      await terminal.waitForRender()

      if (switchTo !== undefined)
        await app.conversations.branches.setRunOverrides({
          operationId: 'operation-runner-switch',
          ...switchTo,
        })
      await turn('Add the test the review found missing', 2)
      const carried = bridge.turns[1]
      assert.equal(carried?.runner, switchTo?.runner ?? 'claude-code')
      assert.match(carried?.text ?? '', /> Letters with no accent to strip have no test\./u)
      assert.doesNotMatch(carried?.text ?? '', /normalizes accents/u)
      assert.match(carried?.text ?? '', /not your own reply/u)
      assert.ok(carried?.text.endsWith('\n\nAdd the test the review found missing'))

      // Repeating that send operation with what the user typed is the same request, not a conflict.
      const sent = app.state().runs[1]
      assert.ok(sent !== undefined)
      const repeat = (text: string) => {
        try {
          return app.send({ operationId: sent.operationId, text }).runId
        } catch (error) {
          return (error as { readonly code?: string }).code
        }
      }
      assert.notEqual(repeat('Add the test the review found missing'), 'OPERATION_CONFLICT')
      assert.equal(repeat('Something else'), 'OPERATION_CONFLICT')
      assert.equal(app.state().runs.length, 2)

      await turn('Run the tests again.', 3)
      assert.equal(bridge.turns[2]?.text, 'Run the tests again.')
    } finally {
      view.stop()
      await done
      await app.close()
    }
  })
}

test('a long review finding wraps under its own text, never at the panel edge', async () => {
  // Two-letter words fill each wrapped row to within two columns of the edge, so a row that
  // gains its three-column indent after wrapping would spill a word back to the panel edge.
  const claim = `The fix normalizes accents ${'so we go up to an ox in a pen as it is '.repeat(6)}ok.`
  const terminal = new VirtualTerminal(90, 24)
  const app = createBraidApplication({
    fixture: 'deterministic',
    execution: codingExecution,
    intelligence: { analyst: new ToolCitingAnalyst(claim) },
  })
  app.initialize('/workspace')
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme({ color: 'truecolor' }),
    workspace: '/workspace',
    nextOperationId: () => `op-review-wrap-${++operation}`,
  })
  const done = view.start()
  const rows = () => terminal.getViewport().map((line) => line.trimEnd())
  try {
    terminal.sendInput('Make the failing test pass.')
    terminal.sendInput('\r')
    await waitUntil(() => app.state().runs.length === 1, 'the coding run')
    await app.waitForIdle()
    terminal.sendInput('/ask What did this run prove?')
    terminal.sendInput('\r')
    await waitUntil(() => app.state().analyses.some((a) => a.status === 'completed'), 'the review')
    await terminal.waitForRender()
    await waitUntil(() => /2 findings, all quoted/u.test(rows().join('\n')), 'the review summary')

    const screen = rows()
    const first = screen.findIndex((line) => line.includes('1. The fix normalizes'))
    const citation = screen.findIndex((line, index) => index > first && line.includes('↳ '))
    assert.ok(first >= 0 && citation > first + 1, screen.join('\n'))
    const column = screen[first]?.indexOf('1. ') ?? -1
    const continuation = screen.slice(first + 1, citation)
    assert.ok(continuation.length >= 2, screen.join('\n'))
    for (const row of continuation) {
      assert.equal(row.slice(column, column + 3), '   ', `${row}\n---\n${screen.join('\n')}`)
      assert.notEqual(row.charAt(column + 3), ' ', `${row}\n---\n${screen.join('\n')}`)
    }
    assert.equal(screen[citation]?.indexOf('↳ '), column + 3, screen.join('\n'))
  } finally {
    view.stop()
    await done
  }
})
