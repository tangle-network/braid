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
import { contextTransferBridge } from './support/context-transfer-bridge.js'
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
 * One CLI Bridge serving several agents with provider-owned context transfer. It records exactly
 * what each turn hands its agent, and the conversation a runner switch carried across.
 */
function recordingBridge() {
  return contextTransferBridge((input) => codingExecution.streamTurn(input))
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
      // A newly selected agent receives the conversation itself, not only the finding.
      assert.equal(bridge.transfers.length, switchTo === undefined ? 0 : 1)
      if (switchTo !== undefined)
        assert.ok(
          carried?.imported?.some((message) => /Make the failing test pass\./u.test(message.text)),
        )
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
      // The run's durable effect settles just after the run goes idle; until then a repeat is
      // held for reconciliation. Once settled it replays the same run.
      await waitUntil(
        () => repeat('Add the test the review found missing') === sent.id,
        'the repeated send to replay its run',
      )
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

const LONG_CLAIM =
  'The run proved that all six existing slugify tests pass after the accent stripping edit, including the new removes accents case.'

test('the finding picker covers the review and a sent finding reads as the person sent it', async () => {
  const terminal = new VirtualTerminal(90, 24)
  const app = createBraidApplication({
    fixture: 'deterministic',
    execution: codingExecution,
    intelligence: { analyst: new ToolCitingAnalyst(LONG_CLAIM) },
  })
  app.initialize('/workspace')
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme({ color: 'truecolor' }),
    workspace: '/workspace',
    nextOperationId: () => `op-review-picker-${++operation}`,
  })
  const done = view.start()
  const rows = () => terminal.getViewport().map((line) => line.trimEnd())
  const screen = () => rows().join('\n')
  const flat = (value: string) => value.replace(/\s+/gu, ' ')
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

    terminal.sendInput('p')
    await terminal.waitForRender()
    const picker = rows()
    console.log(`finding picker at 90x24:\n${picker.join('\n')}`)
    assert.match(picker[0] ?? '', /Send a finding to this conversation/u)
    // Nothing of the review behind it shows anywhere in the picker's frame.
    assert.doesNotMatch(
      picker.join('\n'),
      /Review ·|What did this run prove|findings, all quoted|p send to chat|i receipt/u,
    )
    // Each finding reads in full; it wraps under its own text instead of being cut.
    assert.ok(flat(picker.join(' ')).includes(LONG_CLAIM), picker.join('\n'))
    const first = picker.findIndex((line) => line.includes('1. The run proved'))
    assert.ok(first >= 0, picker.join('\n'))
    const column = picker[first]?.indexOf('The run proved') ?? -1
    assert.equal(picker[first + 1]?.slice(0, column).trim(), '', picker.join('\n'))
    assert.notEqual(picker[first + 1]?.charAt(column), ' ', picker.join('\n'))
    assert.ok(picker.some((line) => line.includes('↳ Edit src/slugify.js')))
    assert.match(picker.at(-1) ?? '', /enter send · esc cancel/u)

    terminal.sendInput('\r')
    await waitUntil(() => app.state().analysisAttachments.length === 1, 'the sent finding')
    await waitUntil(() => /Sent to this conversation/u.test(screen()), 'the sent notice')
    terminal.sendInput('\u001b')
    await terminal.waitForRender()

    terminal.sendInput('Fix the gap the review found, with a test.')
    terminal.sendInput('\r')
    await waitUntil(() => app.state().runs.length === 2, 'the follow-up run')
    await app.waitForIdle()
    await waitUntil(() => /› Fix the gap the review found/u.test(screen()), 'the follow-up turn')
    const chat = rows()
    console.log(`sent finding in the transcript at 90x24:\n${chat.join('\n')}`)
    assert.doesNotMatch(chat.join('\n'), /not your own reply|sent into this conversation \(/u)
    const label = chat.findIndex((line) => /› Review finding$/u.test(line.trim()))
    assert.ok(label >= 0, chat.join('\n'))
    const quote = chat.slice(label + 1).filter((line) => line.trimStart().startsWith('│ '))
    assert.ok(quote.length >= 2, chat.join('\n'))
    for (const line of quote) assert.match(line, /^ {3}│ \S/u, chat.join('\n'))
    assert.ok(flat(quote.map((line) => line.replace(/^\s*│ /u, '')).join(' ')).includes(LONG_CLAIM))
    assert.ok(chat.some((line) => /^ › Fix the gap the review found, with a test\.$/u.test(line)))

    // The agent still received the exact recorded text: the heading, the quote, then the typed words.
    const sent = app
      .state()
      .messages.filter((message) => message.role === 'user')
      .at(-1)
    assert.match(
      sent?.text ?? '',
      /^Review finding sent into this conversation .*not your own reply\):\n> /u,
    )
    assert.ok(sent?.text.endsWith('\n\nFix the gap the review found, with a test.'))
  } finally {
    view.stop()
    await done
  }
})

/** OpenCode reports its tools in lower case. */
const lowercaseToolExecution: ExecutionPort = {
  capabilities: () => DEFAULT_RUN_CAPABILITIES,
  async *streamTurn(input) {
    const calls = [
      ['read', { filePath: '/workspace/src/slugify.js' }],
      ['read', { filePath: '/workspace/test/slugify.test.js' }],
      ['grep', { pattern: 'normalize' }],
      ['edit', { filePath: '/workspace/src/slugify.js', oldString: 'a', newString: 'b' }],
      ['edit', { filePath: '/workspace/src/slugify.js', oldString: 'b', newString: 'c' }],
      ['bash', { command: 'npm test' }],
    ] as const
    for (const [index, [toolName, args]] of calls.entries()) {
      const toolCallId = `call-${index + 1}`
      yield { type: 'tool_call', toolName, toolCallId, args }
      yield { type: 'tool_result', toolName, toolCallId, result: 'ok' }
    }
    yield {
      type: 'final',
      status: 'completed',
      reason: 'completed',
      text: 'All 9 tests pass.',
      task: { id: `task-${input.runId}`, intent: input.text },
      timestamp: '2026-12-01T00:00:00.000Z',
    }
  },
}

test("one runner's lower-case tool names read as every runner's do", async () => {
  const terminal = new VirtualTerminal(90, 24)
  const app = createBraidApplication({
    fixture: 'deterministic',
    execution: lowercaseToolExecution,
  })
  app.initialize('/workspace')
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme({ color: 'truecolor' }),
    workspace: '/workspace',
    nextOperationId: () => `op-tool-case-${++operation}`,
  })
  const done = view.start()
  const screen = () => terminal.getViewport().join('\n')
  try {
    terminal.sendInput('Add the missing tests.')
    terminal.sendInput('\r')
    await waitUntil(() => app.state().runs.length === 1, 'the coding run')
    await app.waitForIdle()
    await waitUntil(() => /All 9 tests pass/u.test(screen()), 'the answer')
    const chat = screen()
    console.log(`lower-case tools at 90x24:\n${chat}`)
    assert.match(chat, /✓ 3 earlier tools/u)
    assert.match(chat, /✓ Edit src\/slugify\.js/u)
    assert.match(chat, /✓ Bash npm test/u)
    assert.doesNotMatch(chat, /✓ (?:read|grep|edit|bash)\b/u)
    // The stored part keeps the runner's own name.
    const parts = app.state().messages.flatMap((message) => message.parts)
    assert.ok(parts.some((part) => part.toolName === 'bash'))
  } finally {
    view.stop()
    await done
  }
})
