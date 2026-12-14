import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import * as pty from 'node-pty'

// The built executable in a real pseudo-terminal at 80x24. The test reads what a terminal
// emulator and a supervisor would: the bytes Braid writes and the file beside its configuration.

// biome-ignore lint/complexity/useRegexLiterals: a literal OSC parser is rejected as containing controls
const REPORT = new RegExp(String.raw`\u001b\]7501;([^\u0007\u001b]*)(?:\u0007|\u001b\\)`, 'gu')

interface LaneState {
  readonly schema: string
  readonly at: string
  readonly conversation: string
  readonly run: {
    readonly id: string
    readonly status: string
    readonly error: string | null
    readonly reason: string | null
  } | null
  readonly attention: { readonly kind: string; readonly since: string } | null
}

async function startBraid(environment: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'braid-attention-reports-'))
  const workspace = join(root, 'workspace')
  const lane = join(root, 'lane')
  await mkdir(workspace, { recursive: true })
  await mkdir(lane, { recursive: true })
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TERM: 'xterm-256color',
    NODE_NO_WARNINGS: '1',
    BRAID_JOURNAL_PATH: join(root, 'journal'),
    // The terminal library asks a terminal whether it knows the protocol before it reports. This
    // pseudo-terminal answers nothing, so the library's own switch stands in for the answer.
    PI_PROGRAM_STATUS: '1',
  }
  // Braid keeps metadata off a terminal without color; a test that wants none says so itself.
  delete env.NO_COLOR
  delete env.FORCE_COLOR
  Object.assign(env, environment)
  const child = pty.spawn(
    process.execPath,
    [
      resolve('dist/bin/braid.js'),
      '--fixture',
      'deterministic',
      '--config',
      join(lane, 'braid.json'),
    ],
    { name: 'xterm-256color', cwd: workspace, env, cols: 80, rows: 24 },
  )
  let output = ''
  let exited = false
  child.onData((chunk) => {
    output += chunk
  })
  const exit = new Promise<void>((done) => {
    child.onExit(() => {
      exited = true
      done()
    })
  })
  const statePath = join(lane, 'braid-state.json')
  /** Every Program Status Protocol report so far, without its OSC 7501 frame. */
  const reports = (): string[] => [...output.matchAll(REPORT)].map((match) => match[1] ?? '')
  const state = async (): Promise<LaneState | undefined> => {
    try {
      return JSON.parse(await readFile(statePath, 'utf8')) as LaneState
    } catch {
      return undefined
    }
  }
  const until = async (label: string, ready: () => boolean | Promise<boolean>): Promise<void> => {
    const deadline = Date.now() + 30_000
    while (!(await ready())) {
      if (exited || Date.now() > deadline) {
        assert.fail(
          `${label}; reports ${JSON.stringify(reports())}, state ${JSON.stringify(await state())}` +
            `, last output ${JSON.stringify(output.slice(-240))}`,
        )
      }
      await new Promise((done) => setTimeout(done, 25))
    }
  }
  return {
    reports,
    state,
    statePath,
    until,
    type: (text: string) => child.write(text),
    /** The shell's own two-step Ctrl+C exit. */
    quit: async () => {
      for (let press = 0; press < 6 && !exited; press += 1) {
        child.write('\u0003')
        await Promise.race([exit, new Promise((done) => setTimeout(done, 500))])
      }
      await Promise.race([exit, new Promise((done) => setTimeout(done, 10_000))])
      assert.ok(exited, 'Braid left on Ctrl+C')
    },
    close: async () => {
      if (!exited) child.kill()
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** The decoded text of one base64 value in a report, such as `msg`. */
function decoded(report: string, key: string): string | undefined {
  const value = report.split(':').find((pair) => pair.startsWith(`${key}=`))
  return value === undefined
    ? undefined
    : Buffer.from(value.slice(key.length + 1), 'base64').toString('utf8')
}

test('Braid reports working then done to its terminal and its state file, and clears its record when it leaves', {
  timeout: 90_000,
}, async () => {
  const braid = await startBraid({ BRAID_FIXTURE_CHUNK_DELAY_MS: '400' })
  try {
    // Nothing runs yet: the terminal hears idle and the supervisor reads a state with no run.
    await braid.until('Braid never reported idle at start', () =>
      braid.reports().includes('state=idle:app=braid'),
    )
    await braid.until('the state file was never written at start', async () =>
      Boolean(await braid.state()),
    )
    const atStart = await braid.state()
    assert.deepEqual(
      { schema: atStart?.schema, run: atStart?.run, attention: atStart?.attention },
      { schema: 'braid.lane-state.v1', run: null, attention: null },
    )
    assert.equal((await stat(braid.statePath)).mode & 0o777, 0o600, 'only its owner reads it')

    braid.type('Summarize the workspace')
    braid.type('\r')
    await braid.until('Braid never reported that it works', () =>
      braid.reports().some((report) => report.startsWith('state=working:app=braid')),
    )
    await braid.until(
      'the state file never showed the run',
      async () => (await braid.state())?.run?.status === 'running',
    )
    const running = await braid.state()
    assert.equal(running?.attention, null)
    const working = braid.reports().find((report) => report.startsWith('state=working:app=braid'))
    assert.equal(decoded(working ?? '', 'msg'), 'working')

    await braid.until('Braid never reported that the run finished', () =>
      braid.reports().some((report) => report.startsWith('state=done:app=braid')),
    )
    await braid.until(
      'the state file never showed the finished run',
      async () => (await braid.state())?.run?.status === 'completed',
    )
    const finished = await braid.state()
    assert.equal(finished?.run?.id, running?.run?.id, 'the same run is reported from start to end')
    assert.equal(finished?.run?.error, null)

    await braid.quit()
    assert.equal(braid.reports().at(-1), 'state=clear', 'leaving removes the record Braid set')
    assert.equal(
      (await braid.state())?.run?.status,
      'completed',
      'the supervisor still reads how the last run ended after Braid has left',
    )
  } finally {
    await braid.close()
  }
})

test('Braid reports a failed run as an error with one line a supervisor can show', {
  timeout: 90_000,
}, async () => {
  const braid = await startBraid({ BRAID_FIXTURE_FAILURE: '1' })
  try {
    await braid.until('Braid never reported idle at start', () =>
      braid.reports().includes('state=idle:app=braid'),
    )
    braid.type('Summarize the workspace')
    braid.type('\r')
    await braid.until('Braid never reported the failure', () =>
      braid.reports().some((report) => report.startsWith('state=error:app=braid')),
    )
    await braid.until(
      'the state file never showed the failed run',
      async () => (await braid.state())?.run?.status === 'failed',
    )
    const failed = await braid.state()
    assert.ok(failed?.run?.error, 'a failed run says why')
    assert.doesNotMatch(failed.run.error, /[\r\n]/u, 'in one line')
    assert.match(
      failed.run.reason ?? '',
      /Deterministic fixture failure/u,
      `and keeps the cause beside the code: ${JSON.stringify(failed.run)}`,
    )
    assert.doesNotMatch(failed.run.reason ?? '', /[\r\n]/u, 'also in one line')
    assert.equal(failed.attention, null)
    await braid.quit()
  } finally {
    await braid.close()
  }
})

test('Braid sends a terminal without color no status record and still writes the state file', {
  timeout: 90_000,
}, async () => {
  // No color is Braid's switch for a terminal that gets no metadata: no title, no links, no record.
  const braid = await startBraid({ NO_COLOR: '1' })
  try {
    await braid.until('the state file was never written at start', async () =>
      Boolean(await braid.state()),
    )
    braid.type('Summarize the workspace')
    braid.type('\r')
    await braid.until(
      'the state file never showed the finished run',
      async () => (await braid.state())?.run?.status === 'completed',
    )
    await braid.quit()
    assert.deepEqual(braid.reports(), [], 'no Program Status report reached the terminal')
  } finally {
    await braid.close()
  }
})
