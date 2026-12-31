import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { BraidEventEnvelope } from '../src/domain/events.js'
import { runOutcomeDetail } from '../src/domain/provider-values.js'
import type { BraidState } from '../src/domain/state.js'
import { interactiveProviderServer } from './support/interactive-provider-network.js'

interface Reply {
  readonly id?: number
  readonly ready?: boolean
  readonly frameReady?: boolean
  readonly error?: string
  readonly result?: {
    readonly acknowledgement?: { readonly outcome: string }
    /** What the process's own screen showed at each wait of a `screen` request. */
    readonly frames?: readonly (readonly string[])[]
    /** The Program Status Protocol records the process handed to that screen's terminal. */
    readonly reports?: readonly {
      readonly state: string
      readonly app?: string
      readonly kind?: string
      readonly message?: string
    }[]
    /** What the process's rpc session answered a `rpc` request. */
    readonly responses?: readonly {
      readonly type: string
      readonly requestId?: string
      readonly state?: {
        readonly attention?: {
          readonly waiting: number
          readonly working: number
          readonly detached: number
          readonly runs: readonly {
            readonly state: string
            readonly need?: string
            readonly terminal: boolean
            readonly runId: string
          }[]
        }
      }
    }[]
  }
  readonly state: BraidState
  readonly events?: readonly BraidEventEnvelope[]
}

/** One real Braid process over durable storage, reaching the provider across HTTP. */
async function braid(root: string, endpoint: string, env: Record<string, string> = {}) {
  const process = fork(new URL('./support/interactive-steer-child.js', import.meta.url), [], {
    env: {
      ...globalThis.process.env,
      STEER_TEST_ROOT: root,
      STEER_TEST_ENDPOINT: endpoint,
      ...env,
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let stderr = ''
  process.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  const pending = new Map<
    number,
    { resolve: (reply: Reply) => void; reject: (error: Error) => void; onFrame?: () => void }
  >()
  let nextId = 0
  let started!: (reply: Reply) => void
  let refused!: (error: Error) => void
  const ready = new Promise<Reply>((resolve, reject) => {
    started = resolve
    refused = reject
  })
  process.on('message', (reply: Reply) => {
    if (reply.ready) {
      started(reply)
      return
    }
    const waiter = pending.get(reply.id ?? -1)
    if (waiter === undefined) return
    if (reply.frameReady) {
      waiter.onFrame?.()
      return
    }
    pending.delete(reply.id ?? -1)
    if (reply.error) waiter.reject(new Error(`${reply.error}\n${stderr}`))
    else waiter.resolve(reply)
  })
  const exit = once(process, 'exit')
  process.on('exit', () => {
    const error = new Error(`Braid child exited: ${stderr}`)
    refused(error)
    for (const waiter of pending.values()) waiter.reject(error)
    pending.clear()
  })
  await ready
  const request = (command: string, params: Record<string, unknown> = {}, onFrame?: () => void) =>
    new Promise<Reply>((resolve, reject) => {
      const id = ++nextId
      pending.set(id, { resolve, reject, ...(onFrame ? { onFrame } : {}) })
      process.send({ id, command, operationId: `op-${command}-${id}`, ...params })
    })
  return {
    pid: String(process.pid),
    request,
    /** Reads the journal until it satisfies `ready`, and fails with what it holds otherwise. */
    journal: async (label: string, ready: (reply: Reply) => boolean): Promise<Reply> => {
      const deadline = Date.now() + 30_000
      for (;;) {
        const reply = await request('state')
        if (ready(reply)) return reply
        if (Date.now() > deadline) {
          assert.fail(
            `${label}; run ${JSON.stringify(reply.state.runs[0]?.status)}, journal kinds ` +
              JSON.stringify((reply.events ?? []).map((entry) => entry.event.kind)),
          )
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    },
    kill: async () => {
      if (process.exitCode === null && process.signalCode === null) process.kill('SIGKILL')
      await exit
    },
  }
}

function parts(reply: Reply) {
  return (reply.events ?? []).flatMap((entry) =>
    entry.event.kind === 'run.part.updated' ? [entry.event.part] : [],
  )
}

/** The run status changes Braid journaled from the provider's reports beside the terminal. */
function attention(reply: Reply): string[] {
  return (reply.events ?? []).flatMap((entry) =>
    entry.event.kind === 'run.status.changed' && entry.event.detail?.startsWith('TERMINAL_')
      ? [`${entry.event.status}:${entry.event.detail}`]
      : [],
  )
}

/** Every text the journal holds for the run, in the order it was journaled. */
function texts(reply: Reply): string[] {
  return parts(reply).flatMap((part) =>
    part.kind === 'text' && part.text !== undefined ? [part.text] : [],
  )
}

/** Waits until `ready` holds, and fails with `label` when it never does. */
async function settled(ready: () => boolean, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!ready()) {
    if (Date.now() > deadline) assert.fail(label)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function textPart(sessionId: string, id: string, messageId: string, text: string) {
  return { part: { id, sessionID: sessionId, messageID: messageId, type: 'text', text } }
}

function toolPart(sessionId: string, state: Record<string, unknown>) {
  return {
    part: {
      id: 'part-tool-1',
      sessionID: sessionId,
      messageID: 'message-2',
      type: 'tool',
      tool: 'bash',
      callID: 'call-1',
      state,
    },
  }
}

test('a native terminal run journals what its provider observed, shows when the runner waits, and reports usage at exit', {
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-observer-'))
  const server = await interactiveProviderServer()
  const owner = await braid(root, server.endpoint)
  try {
    const started = await owner.request('send', { text: 'Inspect the workspace.' })
    const run = started.state.runs[0]
    assert.ok(run?.providerSessionId)
    const sessionId = run.providerSessionId
    const { fixture } = server

    // The runner works inside its own terminal; the provider reports the turn beside the bytes.
    fixture.observe('status', { status: 'processing' })
    fixture.observe(
      'message.part.updated',
      textPart(sessionId, 'part-user-1', 'message-1', 'Inspect the workspace.'),
    )
    fixture.observe(
      'message.part.updated',
      toolPart(sessionId, { status: 'running', input: { command: 'ls' } }),
    )
    fixture.observe(
      'message.part.updated',
      toolPart(sessionId, {
        status: 'completed',
        input: { command: 'ls' },
        output: 'README.md',
        title: 'ls',
        metadata: {},
        time: { start: 1, end: 2 },
      }),
    )
    fixture.observe(
      'message.part.updated',
      textPart(sessionId, 'part-answer-1', 'message-2', 'The workspace holds one README.'),
    )
    fixture.observe('status', { status: 'completed', detail: 'waiting-for-input' })

    const waiting = await owner.journal(
      'the run never showed that its runner waits for the user',
      (reply) => reply.state.runs[0]?.status === 'waiting',
    )
    const journaled = parts(waiting)
    assert.deepEqual(
      journaled.flatMap((part) => (part.kind === 'text' ? [part.text] : [])),
      ['Inspect the workspace.', 'The workspace holds one README.'],
      'the transcript the provider observed is journaled in order',
    )
    assert.deepEqual(
      journaled.flatMap((part) =>
        part.kind === 'tool-call' || part.kind === 'tool-result'
          ? [`${part.toolName}:${part.status}`]
          : [],
      ),
      ['bash:running', 'bash:complete'],
      'the tool call the provider observed is journaled from start to result',
    )

    // A prompt inside a turn waits for the user too; answering it resumes the turn.
    fixture.observe('status', { status: 'processing' })
    await owner.journal(
      'the run stayed waiting after the runner resumed',
      (reply) => reply.state.runs[0]?.status === 'streaming',
    )
    fixture.observe('status', { status: 'processing', detail: 'waiting-for-input' })
    await owner.journal(
      'a prompt shown inside a turn did not mark the run waiting',
      (reply) => reply.state.runs[0]?.status === 'waiting',
    )

    fixture.observedUsage = { inputTokens: 1_200, outputTokens: 340, cost: 0.0425 }
    const cancelled = await owner.request('cancel', { runId: run.id })
    assert.equal(cancelled.result?.acknowledgement?.outcome, 'accepted')
    assert.equal(cancelled.state.runs[0]?.status, 'cancelled')
    assert.deepEqual(
      attention(cancelled),
      [
        'streaming:TERMINAL_TURN_STARTED',
        'waiting:TERMINAL_TURN_COMPLETED',
        'streaming:TERMINAL_TURN_STARTED',
        'waiting:TERMINAL_PROMPT_SHOWN',
      ],
      'each change the provider reported is journaled once, in order',
    )
    const journal = cancelled.events ?? []
    const finished = journal.flatMap((entry) =>
      entry.event.kind === 'run.finished' ? [entry.event] : [],
    )
    assert.equal(finished.length, 1)
    assert.equal(finished[0]?.usage.input, 1_200)
    assert.equal(finished[0]?.usage.output, 340)
    assert.equal(finished[0]?.usage.costUsd, 0.0425)
    assert.ok(
      journal.findIndex((entry) => entry.event.kind === 'run.finished') >
        journal.findLastIndex((entry) => entry.event.kind === 'run.part.updated'),
      'the final event follows every observed part',
    )
    assert.deepEqual(
      fixture.destroyedIds,
      [cancelled.state.runs[0]?.controlRef?.environmentId],
      'the environment is released once, after the reader settled',
    )
    await owner.request('shutdown')
  } finally {
    await owner.kill()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a detached native terminal run resumes its journal after the last observed event in a new process', {
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-observer-resume-'))
  const server = await interactiveProviderServer()
  const children: Awaited<ReturnType<typeof braid>>[] = []
  const open = async () => {
    const value = await braid(root, server.endpoint)
    children.push(value)
    return value
  }
  try {
    const { fixture } = server
    const owner = await open()
    const started = await owner.request('send', { text: 'Inspect the workspace.' })
    const run = started.state.runs[0]
    assert.ok(run?.providerSessionId)
    const sessionId = run.providerSessionId

    fixture.observe('status', { status: 'processing' })
    const seen = fixture.observe(
      'message.part.updated',
      textPart(sessionId, 'part-answer-1', 'message-1', 'First answer.'),
    )
    await owner.journal('the first answer was never journaled', (reply) =>
      parts(reply).some((part) => part.kind === 'text' && part.text === 'First answer.'),
    )

    // The user leaves the terminal and quits Braid; the runner keeps working without a reader.
    const detached = await owner.request('detach', { runId: run.id })
    assert.equal(detached.state.runs[0]?.status, 'detached')
    await owner.kill()
    fixture.observe(
      'message.part.updated',
      textPart(sessionId, 'part-answer-2', 'message-2', 'Second answer, written while away.'),
    )
    fixture.observe('status', { status: 'completed', detail: 'waiting-for-input' })

    const recovered = await open()
    const readsBefore = fixture.observedReads.length
    await recovered.request('reconnect', { runId: run.id })
    const resumed = await recovered.journal(
      'the reconnected run never caught up with what happened while away',
      (reply) => reply.state.runs[0]?.status === 'waiting',
    )
    assert.deepEqual(
      parts(resumed).flatMap((part) => (part.kind === 'text' ? [part.text] : [])),
      ['First answer.', 'Second answer, written while away.'],
      'nothing is journaled twice and nothing written while away is lost',
    )
    assert.equal(
      fixture.observedReads[readsBefore],
      seen,
      'the new process resumes the stream after the last event it had journaled',
    )

    const cancelled = await recovered.request('cancel', { runId: run.id })
    assert.equal(cancelled.state.runs[0]?.status, 'cancelled')
    assert.equal(fixture.creates, 1, 'reconnecting creates no second environment')
    await recovered.request('shutdown')
  } finally {
    await Promise.all(children.map((value) => value.kill()))
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a native terminal session stopped by a Braid process that does not follow it keeps the usage its provider reports', {
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-stop-usage-'))
  const server = await interactiveProviderServer()
  const children: Awaited<ReturnType<typeof braid>>[] = []
  const open = async () => {
    const value = await braid(root, server.endpoint)
    children.push(value)
    return value
  }
  try {
    const { fixture } = server
    const owner = await open()
    const started = await owner.request('send', { text: 'Inspect the workspace.' })
    const run = started.state.runs[0]
    assert.ok(run?.providerSessionId)

    // The user leaves the terminal and quits Braid; the runner works on and spends tokens.
    const detached = await owner.request('detach', { runId: run.id })
    assert.equal(detached.state.runs[0]?.status, 'detached')
    await owner.request('shutdown')
    fixture.observedUsage = { inputTokens: 1_200, outputTokens: 340, cost: 0.0425 }

    // Another Braid process stops the session without attaching to it: nothing in that process
    // follows the run, so the stop itself reads what the session used before it is released.
    const other = await open()
    const cancelled = await other.request('cancel', { runId: run.id })
    assert.equal(cancelled.result?.acknowledgement?.outcome, 'accepted')
    const stopped = cancelled.state.runs[0]
    assert.equal(stopped?.status, 'cancelled')
    assert.equal(
      stopped?.inputTokens,
      1_200,
      'the stopped run carries the tokens its provider reported',
    )
    assert.equal(stopped?.outputTokens, 340)
    assert.equal(stopped?.costUsd, 0.0425)
    assert.notEqual(stopped?.tokensKnown, false, 'the tokens are known, not a floor')
    assert.notEqual(stopped?.usdKnown, false, 'the cost is known')
    const finished = (cancelled.events ?? []).flatMap((entry) =>
      entry.event.kind === 'run.finished' ? [entry.event] : [],
    )
    assert.equal(finished.length, 1)
    assert.equal(finished[0]?.usage.input, 1_200)
    assert.deepEqual(
      fixture.destroyedIds,
      [stopped?.controlRef?.environmentId],
      'the environment is released once',
    )
    assert.equal(fixture.creates, 1, 'stopping creates no second environment')
    await other.request('shutdown')
  } finally {
    await Promise.all(children.map((value) => value.kill()))
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a tool call whose arguments are named like secrets is journaled without those fields, and the session is followed on', {
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-tool-names-'))
  const server = await interactiveProviderServer()
  const owner = await braid(root, server.endpoint)
  try {
    const started = await owner.request('send', { text: 'Inspect the workspace.' })
    const run = started.state.runs[0]
    assert.ok(run?.providerSessionId)
    const sessionId = run.providerSessionId
    const { fixture } = server

    // A runner's shell tool takes a token limit on every call, and other tools take arguments
    // named token, api_key or private. The names are the tool's; none of them is Braid's field.
    fixture.observe('status', { status: 'processing' })
    fixture.observe(
      'message.part.updated',
      toolPart(sessionId, {
        status: 'running',
        input: {
          cmd: 'ls',
          max_output_tokens: 2_000,
          token: 'CANARY_TOOL_ARGUMENT',
          api_key: null,
          private: true,
          options: { password: 'CANARY_NESTED_ARGUMENT', depth: 2 },
        },
      }),
    )
    fixture.observe(
      'message.part.updated',
      textPart(sessionId, 'part-answer-1', 'message-3', 'The workspace holds one README.'),
    )
    const followed = await owner.journal(
      'the journal stopped at a tool call whose arguments are named like secrets',
      (reply) => texts(reply).includes('The workspace holds one README.'),
    )
    const call = parts(followed).find((part) => part.kind === 'tool-call')
    assert.deepEqual(
      call?.input,
      {
        cmd: 'ls',
        max_output_tokens: 2_000,
        options: { depth: 2, __braidWithheldFields: 1 },
        __braidWithheldFields: 3,
      },
      'the token limit is kept; fields the journal refuses by name are withheld and counted',
    )
    assert.doesNotMatch(JSON.stringify(followed.events ?? []), /CANARY_/u)
    assert.equal(followed.state.runs[0]?.status, 'streaming', 'the run is still followed')
    const cancelled = await owner.request('cancel', { runId: run.id })
    assert.equal(cancelled.state.runs[0]?.status, 'cancelled', 'and it still takes a stop')
    await owner.request('shutdown')
  } finally {
    await owner.kill()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a native terminal session whose runner exits on its own releases the environment Braid created for it, after its usage is read', {
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-exit-release-'))
  const server = await interactiveProviderServer()
  const owner = await braid(root, server.endpoint)
  try {
    const { fixture } = server
    const started = await owner.request('send', { text: 'Inspect the workspace.' })
    const run = started.state.runs[0]
    assert.ok(run?.providerSessionId)

    // The runner ends by itself, as when its user types the runner's own exit command. Nobody
    // sends a stop, so only the run's own end can release what Braid created for it.
    fixture.observedUsage = { inputTokens: 1_200, outputTokens: 340, cost: 0.0425 }
    fixture.exit(0)
    const ended = await owner.journal(
      'the run never ended after its runner exited',
      (reply) => reply.state.runs[0]?.status === 'completed',
    )
    const finished = (ended.events ?? []).flatMap((entry) =>
      entry.event.kind === 'run.finished' ? [entry.event] : [],
    )
    assert.equal(finished.length, 1)
    assert.equal(finished[0]?.usage.input, 1_200, 'the usage is read before the release')
    assert.equal(finished[0]?.usage.costUsd, 0.0425)
    assert.deepEqual(
      fixture.destroyedIds,
      [ended.state.runs[0]?.controlRef?.environmentId],
      'the environment Braid created is released by the time the run reads as ended',
    )
    assert.ok(!server.calls.includes('stop'), 'the session was sent no stop')
    await owner.request('shutdown')
  } finally {
    await owner.kill()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a native terminal session whose runner ended while no Braid ran is settled with its usage when Braid starts, and its environment is released', {
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-ended-at-start-'))
  const server = await interactiveProviderServer()
  const children: Awaited<ReturnType<typeof braid>>[] = []
  const start = async () => {
    const value = await braid(root, server.endpoint)
    children.push(value)
    return value
  }
  try {
    const { fixture } = server
    const owner = await start()
    const started = await owner.request('send', { text: 'Inspect the workspace.' })
    const run = started.state.runs[0]
    assert.ok(run?.providerSessionId)

    // Braid dies while it follows the session, as a closed terminal window takes it, so its
    // journal still reads the run as live. The runner then ends by itself with nobody watching.
    await owner.kill()
    fixture.observedUsage = { inputTokens: 1_200, outputTokens: 340, cost: 0.0425 }
    fixture.exit(0)

    const next = await start()
    const ended = await next.journal(
      'the run found ended at start was never settled',
      (reply) => reply.state.runs[0]?.status === 'completed',
    )
    const finished = (ended.events ?? []).flatMap((entry) =>
      entry.event.kind === 'run.finished' ? [entry.event] : [],
    )
    assert.equal(finished.length, 1)
    assert.equal(
      finished[0]?.usage.input,
      1_200,
      'a run found ended at start carries the tokens its provider reported',
    )
    assert.equal(finished[0]?.usage.costUsd, 0.0425)
    // The release follows the settled run and holds nothing else up.
    const deadline = Date.now() + 30_000
    while (fixture.destroyedIds.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.deepEqual(
      fixture.destroyedIds,
      [ended.state.runs[0]?.controlRef?.environmentId],
      'the environment of a run found ended at start is released',
    )
    assert.ok(!server.calls.includes('stop'), 'the session was sent no stop')
    assert.equal(fixture.creates, 1, 'no step created a second environment')
    await next.request('shutdown')
  } finally {
    await Promise.all(children.map((value) => value.kill()))
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a native terminal session is left and attached again twice in one Braid process', {
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-attach-twice-'))
  const server = await interactiveProviderServer()
  const owner = await braid(root, server.endpoint)
  try {
    const { fixture } = server
    const started = await owner.request('send', { text: 'Inspect the workspace.' })
    const run = started.state.runs[0]
    assert.ok(run?.providerSessionId)
    const sessionId = run.providerSessionId

    // Ctrl+], /attach, Ctrl+], /attach: each attach follows the run as the one before it did.
    for (const round of [1, 2]) {
      let detached: Awaited<ReturnType<typeof owner.request>>
      if (round === 1) {
        // The first Ctrl+] lands at the instant the runner says something: that event is
        // journaled while the detach is in flight, and the attach must resume after it.
        await owner.request('arm-detach', { runId: run.id })
        fixture.observe('status', { status: 'processing' })
        detached = await owner.request('armed-detach', { runId: run.id })
        assert.equal(
          detached.state.runs[0]?.lastProviderSequence,
          2,
          'the event that arrived with the detach is journaled',
        )
      } else detached = await owner.request('detach', { runId: run.id })
      assert.equal(detached.state.runs[0]?.status, 'detached', `detach ${round} leaves the run`)
      await owner.request('reconnect', { runId: run.id })
      const answer = `Answer after attach ${round}.`
      fixture.observe(
        'message.part.updated',
        textPart(sessionId, `part-answer-${round}`, `message-${round}`, answer),
      )
      const followed = await owner.journal(`attach ${round} did not follow the run`, (reply) =>
        parts(reply).some((part) => part.kind === 'text' && part.text === answer),
      )
      assert.ok(
        !['unknown', 'failed', 'detached'].includes(followed.state.runs[0]?.status ?? ''),
        `attach ${round} leaves the run live, not ${followed.state.runs[0]?.status}`,
      )
    }

    const cancelled = await owner.request('cancel', { runId: run.id })
    assert.equal(cancelled.state.runs[0]?.status, 'cancelled')
    assert.equal(fixture.creates, 1, 'attaching again creates no second environment')
    await owner.request('shutdown')
  } finally {
    await owner.kill()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a native terminal run that stays quiet past the stream idle bound stays live and journals what follows', {
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-quiet-'))
  const server = await interactiveProviderServer()
  // A runner at its prompt sends nothing until its user types: silence is its normal state.
  const idleMs = 900
  const owner = await braid(root, server.endpoint, { STEER_TEST_STREAM_IDLE: String(idleMs) })
  const statusReads = () => server.calls.filter((call) => call === 'status').length
  const waitForQuiet = (readsBefore: number, idleBounds: number, minimumReads: number) => {
    const intervalMs = idleMs * idleBounds
    const until = performance.now() + intervalMs
    return settled(
      () => performance.now() >= until && statusReads() - readsBefore >= minimumReads,
      `the quiet follow did not make ${minimumReads} status reads over ${idleBounds} idle bounds`,
      intervalMs + 5_000,
    )
  }
  try {
    const started = await owner.request('send', { text: 'Wait for me.' })
    const run = started.state.runs[0]
    assert.ok(run?.providerSessionId)
    const sessionId = run.providerSessionId
    const { fixture } = server

    fixture.observe('status', { status: 'processing' })
    fixture.observe(
      'message.part.updated',
      textPart(sessionId, 'part-answer-1', 'message-1', 'Ready when you are.'),
    )
    fixture.observe('status', { status: 'completed', detail: 'waiting-for-input' })
    const before = await owner.journal(
      'the run never showed that its runner waits for the user',
      (reply) =>
        reply.state.runs[0]?.status === 'waiting' && texts(reply).includes('Ready when you are.'),
    )

    // The user thinks for five idle bounds. The process is alive the whole time.
    const readsBefore = statusReads()
    await waitForQuiet(readsBefore, 5, 3)
    const quiet = await owner.request('state')
    assert.equal(
      quiet.state.runs[0]?.status,
      'waiting',
      `a quiet live terminal must stay waiting; journal kinds ${JSON.stringify(
        (quiet.events ?? []).map((entry) => entry.event.kind),
      )}, error ${JSON.stringify(quiet.state.runs[0]?.error)}`,
    )
    assert.equal(
      quiet.events?.length,
      before.events?.length,
      'proving the process alive journals nothing',
    )
    assert.ok(
      statusReads() - readsBefore >= 3,
      `the quiet follow read the process status ${statusReads() - readsBefore} times in five idle bounds`,
    )

    fixture.observe('status', { status: 'processing' })
    fixture.observe(
      'message.part.updated',
      textPart(sessionId, 'part-answer-2', 'message-2', 'Back to work.'),
    )
    fixture.observe('status', { status: 'completed', detail: 'waiting-for-input' })
    const resumed = await owner.journal(
      'what the runner wrote after the quiet was lost',
      (reply) =>
        reply.state.runs[0]?.status === 'waiting' && texts(reply).includes('Back to work.'),
    )
    assert.deepEqual(
      parts(resumed).flatMap((part) => (part.kind === 'text' ? [part.text] : [])),
      ['Ready when you are.', 'Back to work.'],
      'nothing is repeated and nothing is lost across the quiet',
    )

    await waitForQuiet(statusReads(), 3, 1)
    const settled = await owner.request('state')
    assert.equal(settled.state.runs[0]?.status, 'waiting')
    assert.deepEqual(
      (settled.events ?? [])
        .map((entry) => entry.event.kind)
        .filter((kind) => kind === 'run.unknown' || kind === 'run.reconnecting'),
      [],
      'a live quiet terminal is never recorded as lost or reconnecting',
    )
    // The stop below takes longer than this test's shortened idle bound, so what the journal
    // says about the stream while Braid stops the run is not part of this claim.
    fixture.observedUsage = { inputTokens: 10, outputTokens: 4, cost: 0.001 }
    const cancelled = await owner.request('cancel', { runId: run.id })
    assert.equal(cancelled.state.runs[0]?.status, 'cancelled')
    const kinds = (cancelled.events ?? []).map((entry) => entry.event.kind)
    assert.equal(kinds.filter((kind) => kind === 'run.finished').length, 1)
    assert.deepEqual(
      kinds.filter((kind) => kind === 'run.unknown'),
      [],
      'the run is never recorded as lost',
    )
    assert.equal(fixture.creates, 1, 'the quiet never starts a second process')
    await owner.request('shutdown')
  } finally {
    await owner.kill()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a native terminal run whose provider answers too slowly for a while is followed again and keeps its journal', {
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-slow-'))
  const server = await interactiveProviderServer()
  const idleMs = 900
  const owner = await braid(root, server.endpoint, { STEER_TEST_STREAM_IDLE: String(idleMs) })
  try {
    const started = await owner.request('send', { text: 'Wait for me.' })
    const run = started.state.runs[0]
    assert.ok(run?.providerSessionId)
    const sessionId = run.providerSessionId
    const { fixture } = server

    fixture.observe('status', { status: 'processing' })
    fixture.observe(
      'message.part.updated',
      textPart(sessionId, 'part-answer-1', 'message-1', 'Ready when you are.'),
    )
    const waitingCursor = fixture.observe('status', {
      status: 'completed',
      detail: 'waiting-for-input',
    })
    const before = await owner.journal(
      'the run never showed that its runner waits for the user',
      (reply) =>
        reply.state.runs[0]?.status === 'waiting' && texts(reply).includes('Ready when you are.'),
    )

    // Every status read now outlasts the follow's bound on it, so the follow cannot say that its
    // process lives. The application's own, longer status read still gets an answer, and it
    // follows the run again while the first follow is open.
    const callsBefore = server.callsFrom(owner.pid).length
    const readsBefore = fixture.observedReads.length
    const eventsBefore = before.events?.length ?? 0
    server.delay('status', 500)
    await owner.journal(
      'a follow that could not prove its process alive was not noticed',
      (reply) =>
        (reply.events ?? [])
          .slice(eventsBefore)
          .some(({ event }) => event.kind === 'run.reconnecting' && event.runId === run.id),
    )
    // Recovery gets the terminal handle, then its observer gets the environment to resume reads.
    // Replay the fixture's request history so a cursor read between two polls still counts.
    await settled(
      () => {
        let gets = 0
        let read = readsBefore
        for (const call of server.callsFrom(owner.pid).slice(callsBefore)) {
          if (call === 'get') gets += 1
          if (call === 'observedAfter') {
            if (gets >= 2 && fixture.observedReads[read] === waitingCursor) return true
            read += 1
          }
        }
        return false
      },
      'the application never resumed the provider event stream after the waiting cursor',
      10_000,
    )
    server.delay('status', 0)

    fixture.observe('status', { status: 'processing' })
    fixture.observe(
      'message.part.updated',
      textPart(sessionId, 'part-answer-2', 'message-2', 'Back to work.'),
    )
    fixture.observe('status', { status: 'completed', detail: 'waiting-for-input' })
    const resumed = await owner.journal(
      'what the runner wrote after the slow provider was lost',
      (reply) =>
        reply.state.runs[0]?.status === 'waiting' &&
        parts(reply).some((part) => part.kind === 'text' && part.text === 'Back to work.'),
    )
    assert.deepEqual(
      parts(resumed).flatMap((part) => (part.kind === 'text' ? [part.text] : [])),
      ['Ready when you are.', 'Back to work.'],
      'the journal resumes after its last event, with nothing repeated',
    )

    const cancelled = await owner.request('cancel', { runId: run.id })
    assert.equal(cancelled.state.runs[0]?.status, 'cancelled')
    const kinds = (cancelled.events ?? []).map((entry) => entry.event.kind)
    assert.equal(kinds.filter((kind) => kind === 'run.finished').length, 1)
    assert.deepEqual(
      kinds.filter((kind) => kind === 'run.unknown'),
      [],
      'a run that was followed again is never recorded as lost',
    )
    assert.equal(fixture.creates, 1, 'following again starts no second process')
    await owner.request('shutdown')
  } finally {
    await owner.kill()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a native terminal session left at its prompt is marked waiting for its user on the status line, in the conversation list and in rpc, and after a restart', {
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-attention-'))
  const server = await interactiveProviderServer()
  const children: Awaited<ReturnType<typeof braid>>[] = []
  const open = async () => {
    const value = await braid(root, server.endpoint)
    children.push(value)
    return value
  }
  try {
    const { fixture } = server
    const owner = await open()
    const started = await owner.request('send', { text: 'Inspect the workspace.' })
    const run = started.state.runs[0]
    assert.ok(run?.providerSessionId)
    const sessionId = run.providerSessionId
    fixture.observe('status', { status: 'processing' })
    fixture.observe(
      'message.part.updated',
      textPart(sessionId, 'part-answer-1', 'message-1', 'Ready when you are.'),
    )
    fixture.observe('status', { status: 'completed', detail: 'waiting-for-input' })
    await owner.journal(
      'the run never showed that its runner waits for the user',
      (reply) => reply.state.runs[0]?.status === 'waiting',
    )

    // The user presses Ctrl+] and goes on in another conversation; the runner stays at its prompt.
    const detached = await owner.request('detach', { runId: run.id })
    assert.equal(detached.state.runs[0]?.status, 'detached')
    const seen = await owner.request('screen', {
      steps: [
        { until: 'waiting for you · /attach', capture: '80x24-terminal-left-at-its-prompt' },
        {
          keys: [...'/new Second conversation', '\r'],
          until: '1 waiting for you',
          capture: '80x24-terminal-waits-in-another-conversation',
        },
        {
          keys: [...'/open', '\r'],
          until: 'waiting for you · /attach · ',
          capture: '80x24-terminal-waits-in-the-conversation-list',
        },
        { keys: ['\u001b'] },
      ],
    })
    const [own, elsewhere, list] = seen.result?.frames ?? []
    assert.ok(
      own?.some((line) => /waiting for you · \/attach/u.test(line)),
      `its own conversation says the session waits and how to reach it:\n${own?.join('\n')}`,
    )
    assert.ok(
      elsewhere?.some((line) => /1 waiting for you/u.test(line)),
      `another conversation's status line counts it:\n${elsewhere?.join('\n')}`,
    )
    assert.ok(
      list?.every((line) => line.length <= 80),
      'the conversation list fits 80 columns',
    )

    // The terminal Braid runs in and a supervisor hear the same thing, without the screen.
    const reported = seen.result?.reports ?? []
    const blocked = reported.find((report) => report.state === 'blocked')
    assert.ok(
      blocked?.app === 'braid' && blocked.message?.startsWith('waiting for you: ') === true,
      `the terminal is told that Braid waits for its user: ${JSON.stringify(reported)}`,
    )
    assert.equal(
      blocked.kind,
      undefined,
      'a runner at its own prompt names no kind of answer: the terminal cannot give one',
    )
    assert.deepEqual(reported.at(-1), { state: 'clear' }, 'leaving the screen removes the record')
    const lane = JSON.parse(await readFile(join(root, 'braid-state.json'), 'utf8')) as {
      conversation: string
      run: { id: string; status: string; error: string | null; reason: string | null } | null
      attention: { kind: string; since: string } | null
    }
    assert.deepEqual(
      { run: lane.run, kind: lane.attention?.kind, conversation: lane.conversation },
      {
        run: { id: String(run.id), status: 'running', error: null, reason: null },
        kind: 'input',
        conversation: String(run.conversationId),
      },
      'the state file names the session that waits, from whichever conversation is open',
    )
    assert.ok(!Number.isNaN(Date.parse(lane.attention?.since ?? '')), 'and since when')

    // A program that cannot see the screen asks rpc; the session ends when its input does.
    const asked = await owner.request('rpc')
    const expected = {
      waiting: 1,
      working: 0,
      detached: 0,
      runs: [{ state: 'waiting', need: 'input', terminal: true, runId: String(run.id) }],
    }
    const answered = (reply: Reply, requestId: string) => {
      const attention = (reply.result?.responses ?? []).find(
        (response) => response.type === 'state' && response.requestId === requestId,
      )?.state?.attention
      return attention === undefined
        ? undefined
        : {
            waiting: attention.waiting,
            working: attention.working,
            detached: attention.detached,
            runs: attention.runs.map(({ state, need, terminal, runId }) => ({
              state,
              need,
              terminal,
              runId,
            })),
          }
    }
    assert.deepEqual(answered(asked, 'req-summary'), expected, 'the rpc summary names the session')
    assert.deepEqual(answered(asked, 'req-full'), expected, 'the full rpc state names it too')
    await owner.kill()

    // Braid starts again. Nothing follows the session, and the journal still says it waits.
    const restarted = await open()
    const again = await restarted.request('screen', {
      steps: [{ until: '1 waiting for you', capture: '80x24-terminal-waits-after-restart' }],
    })
    assert.equal(again.state.runs[0]?.status, 'detached', 'leaving rpc stops no detached session')
    assert.deepEqual(
      answered(await restarted.request('rpc'), 'req-summary'),
      expected,
      'a new process reads the same state from the journal',
    )
    assert.equal(fixture.creates, 1, 'reading the state starts no second process')
  } finally {
    await Promise.all(children.map((value) => value.kill()))
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a native terminal session left while its runner works is journaled on, reads waiting once its turn ends, and a killed Braid leaves no reader and loses no event', {
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-detached-read-'))
  const server = await interactiveProviderServer()
  const children: Awaited<ReturnType<typeof braid>>[] = []
  const open = async () => {
    const value = await braid(root, server.endpoint)
    children.push(value)
    return value
  }
  /** No read of the session opens for longer than an open read is held. */
  const nobodyReads = async (label: string): Promise<void> => {
    await settled(() => server.fixture.observedOpen === 0, `${label}: a read stayed open`)
    const reads = server.fixture.observedReads.length
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(server.fixture.observedReads.length, reads, `${label}: the session was read again`)
    assert.equal(server.fixture.observedOpen, 0, `${label}: a read is open`)
  }
  try {
    const { fixture } = server
    const owner = await open()
    const started = await owner.request('send', { text: 'Refactor the parser.' })
    const run = started.state.runs[0]
    assert.ok(run?.providerSessionId)
    const sessionId = run.providerSessionId
    const say = (id: string, text: string): string =>
      fixture.observe(
        'message.part.updated',
        textPart(sessionId, `part-answer-${id}`, `message-${id}`, text),
      )
    fixture.observe('status', { status: 'processing' })
    say('1', 'Reading the parser.')
    await owner.journal('the first answer was never journaled', (reply) =>
      texts(reply).includes('Reading the parser.'),
    )

    // The user presses Ctrl+] while the runner works, and stays in Braid.
    const detached = await owner.request('detach', { runId: run.id })
    assert.equal(detached.state.runs[0]?.status, 'detached')
    const left = await owner.request('screen', {
      steps: [{ until: 'running remotely', capture: '80x24-terminal-left-while-it-works' }],
    })
    assert.ok(
      left.result?.frames?.[0]?.every((line) => !/waiting for you/u.test(line)),
      `a session whose runner works does not wait:\n${left.result?.frames?.[0]?.join('\n')}`,
    )

    // The runner goes on. Nothing follows the run, and Braid still journals what it does.
    say('2', 'Rewrote the tokenizer while you were away.')
    const away = await owner.journal(
      'what the runner did after the user left was never journaled',
      (reply) => texts(reply).includes('Rewrote the tokenizer while you were away.'),
    )
    assert.equal(away.state.runs[0]?.status, 'detached', 'reading a session does not attach it')

    // Its turn ends while a screen is up: the screen turns to "waiting for you" by itself.
    const waits = await owner.request(
      'screen',
      {
        steps: [
          { until: 'running remotely', notify: true },
          { until: 'waiting for you · /attach', capture: '80x24-terminal-left-working-now-waits' },
        ],
      },
      () => fixture.observe('status', { status: 'completed', detail: 'waiting-for-input' }),
    )
    assert.ok(
      waits.result?.frames?.at(-1)?.some((line) => /waiting for you · \/attach/u.test(line)),
      `the session waits for its user once its turn ended:\n${waits.result?.frames?.at(-1)?.join('\n')}`,
    )
    assert.equal(waits.state.runs[0]?.status, 'detached', 'the run is still detached')
    assert.equal(attention(waits).at(-1), 'detached:TERMINAL_TURN_COMPLETED')
    assert.ok(
      waits.result?.reports?.some((report) => report.state === 'blocked'),
      'the terminal hears that the session waits',
    )

    // Braid is killed with a read open and an event on its way to the journal.
    fixture.observe('status', { status: 'processing' })
    say('3', 'Started on the tests.')
    assert.equal(fixture.observedOpenMost, 1, 'one reader at a time reads the session')
    await owner.kill()
    await nobodyReads('after Braid was killed')
    say('4', 'Wrote the tests while nobody ran Braid.')
    fixture.observe('status', { status: 'completed', detail: 'waiting-for-input' })

    // A new process reads no session it never held. Attaching resumes after its journal's end.
    const recovered = await open()
    await nobodyReads('before the user attaches in the new process')
    const before = await recovered.request('state')
    assert.equal(before.state.runs[0]?.status, 'detached')
    const journaledBefore = (before.events ?? []).flatMap((entry) =>
      'provider' in entry.event && entry.event.provider?.cursor !== undefined
        ? [entry.event.provider.cursor]
        : [],
    )
    const readsBefore = fixture.observedReads.length
    await recovered.request('reconnect', { runId: run.id })
    const resumed = await recovered.journal(
      'the attached run never caught up with what happened while no Braid ran',
      (reply) => reply.state.runs[0]?.status === 'waiting',
    )
    assert.equal(
      fixture.observedReads[readsBefore],
      journaledBefore.at(-1),
      'attaching resumes the stream after the last event the killed process journaled',
    )
    assert.deepEqual(
      texts(resumed),
      [
        'Reading the parser.',
        'Rewrote the tokenizer while you were away.',
        'Started on the tests.',
        'Wrote the tests while nobody ran Braid.',
      ],
      'nothing is journaled twice and nothing is lost across the kill',
    )
    const keys = (resumed.events ?? []).flatMap((entry) =>
      'provider' in entry.event && entry.event.provider !== undefined
        ? [entry.event.provider.eventId]
        : [],
    )
    assert.equal(new Set(keys).size, keys.length, 'each provider event is journaled once')

    // Left again in this process and attached again: the read ends before the follow starts.
    const again = await recovered.request('detach', { runId: run.id })
    assert.equal(again.state.runs[0]?.status, 'detached')
    fixture.observe('status', { status: 'processing' })
    say('5', 'Ran the tests.')
    fixture.observe('status', { status: 'completed', detail: 'waiting-for-input' })
    await recovered.journal(
      'the session left a second time was not read',
      (reply) =>
        texts(reply).includes('Ran the tests.') &&
        attention(reply).at(-1) === 'detached:TERMINAL_TURN_COMPLETED',
    )
    await recovered.request('reconnect', { runId: run.id })
    const attached = await recovered.request('screen', {
      steps: [
        { keys: [...'/open', '\r'], until: 'waiting for you · /attach · ' },
        { keys: ['\u001b'] },
      ],
    })
    assert.notEqual(attached.state.runs[0]?.status, 'detached', 'attaching ends the detached state')
    assert.deepEqual(
      texts(attached).slice(-2),
      ['Wrote the tests while nobody ran Braid.', 'Ran the tests.'],
      'what was read while detached is not journaled again by the follow',
    )
    say('6', 'All green.')
    await recovered.journal('the follow that attached journaled nothing', (reply) =>
      texts(reply).includes('All green.'),
    )
    assert.equal(fixture.observedOpenMost, 1, 'the read and the follow never read at once')

    // Left a third time and stopped: the read ends with the run.
    await recovered.request('detach', { runId: run.id })
    await settled(() => fixture.observedOpen === 1, 'the detached session was not read')
    const cancelled = await recovered.request('cancel', { runId: run.id })
    assert.equal(cancelled.state.runs[0]?.status, 'cancelled')
    await nobodyReads('after the session was stopped')
    const final = await recovered.request('state')
    assert.equal(final.state.runs[0]?.status, 'cancelled', 'no late read changes a stopped run')
    assert.equal(fixture.creates, 1, 'no step created a second environment')
    await recovered.request('shutdown')
  } finally {
    await Promise.all(children.map((value) => value.kill()))
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('quitting Braid ends its read of a detached native terminal session and leaves the session running', {
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-detached-quit-'))
  const server = await interactiveProviderServer()
  const children: Awaited<ReturnType<typeof braid>>[] = []
  const open = async () => {
    const value = await braid(root, server.endpoint)
    children.push(value)
    return value
  }
  try {
    const { fixture } = server
    const owner = await open()
    const started = await owner.request('send', { text: 'Refactor the parser.' })
    const run = started.state.runs[0]
    assert.ok(run?.providerSessionId)
    fixture.observe('status', { status: 'processing' })
    await owner.request('detach', { runId: run.id })
    await settled(() => fixture.observedOpen === 1, 'the detached session was not read')

    // The reply arrives once every read has let go, from a process that still runs.
    const quit = await owner.request('shutdown')
    assert.equal(quit.state.runs[0]?.status, 'detached', 'quitting stops no detached session')
    await settled(() => fixture.observedOpen === 0, 'a read stayed open after Braid quit')
    assert.ok(!server.calls.includes('stop'), 'quitting sends the session no stop')
    assert.equal(fixture.observedOpenMost, 1)

    const next = await open()
    const later = await next.request('state')
    assert.equal(later.state.runs[0]?.status, 'detached')
    await next.request('shutdown')
  } finally {
    await Promise.all(children.map((value) => value.kill()))
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a review of a native terminal session that ended quotes what Braid journaled beside the terminal', {
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-review-'))
  const server = await interactiveProviderServer()
  const claims = [
    { claim: 'The session ran the test suite.', quote: 'npm test' },
    { claim: 'It said that all 14 tests pass.', quote: 'All 14 tests pass.' },
  ]
  const owner = await braid(root, server.endpoint, { STEER_TEST_CLAIMS: JSON.stringify(claims) })
  try {
    const { fixture } = server
    const started = await owner.request('send', { text: 'Run the tests.' })
    const run = started.state.runs[0]
    assert.ok(run?.providerSessionId)
    const sessionId = run.providerSessionId
    // Everything the review can quote happens inside the runner's own terminal.
    fixture.observe('status', { status: 'processing' })
    fixture.observe(
      'message.part.updated',
      toolPart(sessionId, { status: 'running', input: { command: 'npm test' } }),
    )
    fixture.observe(
      'message.part.updated',
      toolPart(sessionId, {
        status: 'completed',
        input: { command: 'npm test' },
        output: '14 passing',
        title: 'npm test',
        metadata: {},
        time: { start: 1, end: 2 },
      }),
    )
    fixture.observe(
      'message.part.updated',
      textPart(sessionId, 'part-answer-1', 'message-3', 'All 14 tests pass.'),
    )
    fixture.observe('status', { status: 'completed', detail: 'waiting-for-input' })
    await owner.journal(
      'the run never showed that its runner waits for the user',
      (reply) => reply.state.runs[0]?.status === 'waiting',
    )

    // The user quits the runner inside its terminal; the session ends by itself.
    fixture.exit(0)
    const ended = await owner.journal(
      'the session that ended by itself was never journaled as completed',
      (reply) => reply.state.runs[0]?.status === 'completed' && reply.state.runs[0]?.complete,
    )
    const observedParts = new Map(
      (ended.events ?? []).flatMap((entry) =>
        entry.event.kind === 'run.part.updated' &&
        entry.event.runId === run.id &&
        entry.event.provider?.eventId.startsWith('observed-') === true
          ? [[String(entry.eventId), entry.event.part] as const]
          : [],
      ),
    )
    assert.equal(observedParts.size, 3, 'the journal holds each part the provider observed')

    const asked = await owner.request('screen', {
      steps: [
        {
          keys: ['/ask What did the terminal session do?', '\r'],
          until: '2 findings, all quoted',
          capture: '80x24-review-quotes-a-terminal-session',
        },
        { keys: ['\u001b'] },
      ],
    })
    const review = asked.result?.frames?.[0] ?? []
    assert.ok(
      review.some((line) => /Review · What did the terminal session do\?/u.test(line)),
      `the review answers the question:\n${review.join('\n')}`,
    )
    for (const { claim } of claims)
      assert.ok(
        review.some((line) => line.includes(claim)),
        `the review shows "${claim}":\n${review.join('\n')}`,
      )
    const analysis = asked.state.analyses.at(-1)
    assert.equal(analysis?.status, 'completed')
    const cited = (analysis?.findings ?? []).map((finding) => ({
      text: finding.text,
      quoted: finding.quoted,
      parts: finding.citations.map((citation) => {
        const part = observedParts.get(String(citation.eventId))
        return part === undefined ? 'not an observed part' : `${part.kind}: ${citation.quote}`
      }),
    }))
    assert.deepEqual(
      cited,
      [
        { text: claims[0]?.claim, quoted: true, parts: ['tool-result: npm test'] },
        { text: claims[1]?.claim, quoted: true, parts: ['text: All 14 tests pass.'] },
      ],
      'each finding quotes a part Braid journaled from the provider beside the terminal',
    )
    await owner.request('shutdown')
  } finally {
    await owner.kill()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

/** The journal masks what follows `key:`, and the runner must get it as the person wrote it. */
const PROMPT_WITH_KEY = 'Inspect the workspace. Answer with key: word'

/** What a person reads on the run when Braid gave up on it. */
function givenUp(reply: Reply): string | undefined {
  const run = reply.state.runs[0]
  return run?.status === 'unknown' || run?.status === 'failed' ? runOutcomeDetail(run) : undefined
}

for (const lost of ['create', 'startInteractive'] as const)
  for (const text of ['Inspect the workspace.', PROMPT_WITH_KEY])
    test(`a native terminal start whose ${lost} reply is lost recovers with the keys of the first start: ${text}`, {
      timeout: 60_000,
    }, async () => {
      const root = await mkdtemp(join(tmpdir(), 'braid-terminal-lost-reply-'))
      const server = await interactiveProviderServer()
      const owner = await braid(root, server.endpoint)
      try {
        const { fixture } = server
        server.loseReply(lost)
        void owner.request('send', { text }).catch(() => undefined)
        const settledStart = await owner.journal(
          'the start whose reply was lost was neither recovered nor given up',
          (reply) =>
            (reply.state.runs[0]?.lastProviderSequence ?? 0) > 0 || givenUp(reply) !== undefined,
        )
        const reason = givenUp(settledStart)
        assert.equal(reason, undefined, `Braid gave up on the terminal: ${reason}`)
        const run = settledStart.state.runs[0]
        assert.equal(run?.retainedAdmission?.phase, 'interactive_started')
        // Recovery read this admission: the journal had already masked both keys.
        assert.equal(run?.retainedAdmission?.idempotencyKey, '[redacted]')

        // One environment and one runner, each asked for in the words of the first request.
        assert.equal(fixture.creates, lost === 'create' ? 2 : 1)
        assert.equal(fixture.starts.length, lost === 'create' ? 1 : 2)
        assert.equal(new Set(fixture.createKeys).size, 1, fixture.createKeys.join(', '))
        assert.notEqual(fixture.createKeys[0], '[redacted]')
        assert.equal(new Set(fixture.starts.map((start) => start.run.requestDigest)).size, 1)
        assert.deepEqual([...new Set(fixture.starts.map((start) => start.initialPrompt))], [text])
        assert.deepEqual(fixture.destroyedIds, [])
        await owner.request('cancel', { runId: run?.id })
        await owner.request('shutdown')
      } finally {
        await owner.kill()
        await server.close()
        await rm(root, { recursive: true, force: true })
      }
    })

/** A native terminal start with a short limit for each answer of its provider. */
async function startWithin(
  limitMs: number,
  run: (start: {
    readonly server: Awaited<ReturnType<typeof interactiveProviderServer>>
    readonly owner: Awaited<ReturnType<typeof braid>>
    /** Sends the message and waits until its runner is followed or Braid gave up on it. */
    readonly settle: () => Promise<Reply>
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-start-limit-'))
  const server = await interactiveProviderServer()
  const owner = await braid(root, server.endpoint, { STEER_TEST_DISPATCH_LIMIT: String(limitMs) })
  try {
    await run({
      server,
      owner,
      settle: () => {
        void owner.request('send', { text: 'Inspect the workspace.' }).catch(() => undefined)
        return owner.journal(
          'the start was neither followed nor given up',
          (reply) =>
            (reply.state.runs[0]?.lastProviderSequence ?? 0) > 0 || givenUp(reply) !== undefined,
        )
      },
    })
    await owner.request('shutdown')
  } finally {
    await owner.kill()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
}

for (const step of ['create', 'startInteractive'] as const) {
  test(
    `a native terminal start whose ${step} is not answered is asked for once more, and leaving it keeps its runner`,
    {
      timeout: 60_000,
    },
    () =>
      startWithin(2_000, async ({ server, owner, settle }) => {
        const { fixture } = server
        server.loseRequest(step)
        const started = await settle()
        assert.equal(givenUp(started), undefined)
        assert.equal(server.calls.filter((call) => call === step).length, 2)
        assert.equal(fixture.creates, 1)
        assert.equal(fixture.starts.length, 1)

        // The first request is still open. Leaving the run must not end what the second one started.
        const run = started.state.runs[0]
        const detached = await owner.request('detach', { runId: run?.id })
        assert.equal(detached.state.runs[0]?.status, 'detached')
        await new Promise((resolve) => setTimeout(resolve, 500))
        assert.deepEqual(fixture.destroyedIds, [])
        await owner.request('reconnect', { runId: run?.id })
        await owner.request('cancel', { runId: run?.id })
      }),
  )

  test(
    `a native terminal start whose ${step} is never answered ends, and its run says why`,
    {
      timeout: 60_000,
    },
    () =>
      startWithin(2_000, async ({ server, settle }) => {
        server.neverAnswer(step)
        const ended = await settle()
        assert.match(givenUp(ended) ?? '', /did not answer this message in 2 seconds/u)
        assert.equal(server.fixture.starts.length, 0)
      }),
  )
}

test(
  'a native terminal start that answers late, but within the limit for each step, is not asked for again',
  {
    timeout: 60_000,
  },
  () =>
    startWithin(6_000, async ({ server, owner, settle }) => {
      // Together the two steps take longer than one limit.
      server.delay('create', 3_500)
      server.delay('startInteractive', 3_500)
      const started = await settle()
      assert.equal(givenUp(started), undefined)
      assert.equal(server.calls.filter((call) => call === 'create').length, 1)
      assert.equal(server.calls.filter((call) => call === 'startInteractive').length, 1)
      await owner.request('cancel', { runId: started.state.runs[0]?.id })
    }),
)

test(
  'an environment that answers after Braid asked again starts no second runner and is kept',
  {
    timeout: 60_000,
  },
  () =>
    startWithin(2_000, async ({ server, owner, settle }) => {
      const { fixture } = server
      server.delay('create', 4_000)
      const settling = settle()
      await settled(() => server.calls.includes('create'), 'Braid never asked for an environment')
      server.delay('create', 0)
      const started = await settling
      assert.equal(givenUp(started), undefined)
      await settled(() => fixture.creates === 2, 'the first request was never answered')
      await new Promise((resolve) => setTimeout(resolve, 500))
      assert.equal(fixture.starts.length, 1)
      assert.deepEqual(fixture.destroyedIds, [])
      const { state } = await owner.request('state')
      const status = String(state.runs[0]?.status)
      assert.ok(!['undefined', 'unknown', 'failed'].includes(status), status)
      await owner.request('cancel', { runId: state.runs[0]?.id })
    }),
)

test('after a restart, a native terminal start that Braid keeps only masked is not repeated, and its run says so', {
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-terminal-masked-start-'))
  const server = await interactiveProviderServer()
  const children: Awaited<ReturnType<typeof braid>>[] = []
  const start = async () => {
    const value = await braid(root, server.endpoint)
    children.push(value)
    return value
  }
  try {
    const { fixture } = server
    const owner = await start()
    server.loseRequest('create')
    void owner.request('send', { text: PROMPT_WITH_KEY }).catch(() => undefined)
    await settled(() => server.calls.includes('create'), 'Braid never asked for an environment')
    await owner.kill()

    // Braid attaches again by itself to a run its journal holds as live.
    const next = await start()
    const refused = await next.journal(
      'the start that Braid keeps only masked was never given up',
      (reply) => givenUp(reply) !== undefined,
    )
    assert.match(givenUp(refused) ?? '', /never reached the runner\. .+ Send it again yourself\./u)
    assert.equal(refused.state.runs[0]?.status, 'failed')
    assert.equal(fixture.creates, 0, 'no environment is created')
    assert.equal(fixture.starts.length, 0, 'no runner is started')
    await next.request('shutdown')
  } finally {
    await Promise.all(children.map((value) => value.kill()))
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})
