import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import xterm from '@xterm/headless'
import * as pty from 'node-pty'

// The built console in its own terminal, killed and opened again, against a separate producer
// process that keeps its journal on disk. The producer stands in for Fleet's command contract
// (revision check, operation ID, receipt lookup); Fleet's own tests cover the real one.

const COLUMNS = 110
const ROWS = 30
const PLACE = process.platform === 'darwin' ? 'mac' : hostname().toLowerCase()
/** An ordinary word. Only the asker's mark tells it apart, so no sanitizer can catch it. */
const SECRET_WORD = 'umbrella'

const PRODUCER = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const file = (name) => join(__dirname, name)
const [command, ...args] = process.argv.slice(2)
const option = (name) => args[args.indexOf(name) + 1]
const effects = () =>
  existsSync(file('effects.jsonl'))
    ? readFileSync(file('effects.jsonl'), 'utf8').trim().split('\\n').map((line) => JSON.parse(line))
    : []
const hang = () => {
  writeFileSync(file('reached'), 'yes')
  setTimeout(() => {}, 20_000)
}
const keep = (effect) => appendFileSync(file('effects.jsonl'), JSON.stringify(effect) + '\\n')
const print = (value, code = 0) => {
  process.stdout.write(JSON.stringify(value))
  process.exitCode = code
}
const lanes = JSON.parse(readFileSync(file('lanes.json'), 'utf8'))
/** What a send or stop names: Fleet takes the run of a lane, not its row. */
const target = (lane) => lane.actions.at(-1).argv[2]
const mode = existsSync(file('mode')) ? readFileSync(file('mode'), 'utf8') : ''
const act = (kind, body) => {
  const id = option('--id')
  if (mode === 'lost-before') {
    writeFileSync(file('late.json'), JSON.stringify({ id, kind, lane: args[0], body }))
    return hang()
  }
  // Fleet declines, and from then on nobody can ask it what it received.
  if (mode === 'silent') {
    writeFileSync(file('silent'), '')
    return print({ id, accepted: false, state: 'DECLINED' }, 76)
  }
  const known = effects().find((effect) => effect.id === id)
  // As Fleet: an ID it knows never takes another text.
  if (known && known.body !== body) return process.exit(78)
  if (!known) {
    // Fleet ends with an error of its own before it stores anything.
    const failed = { busy: 75, unrouted: 69, unfound: 1 }[mode]
    if (failed) return process.exit(failed)
    // The first attempt lands while Fleet still compares the revision of its repeat.
    if (mode === 'raced') {
      keep(JSON.parse(readFileSync(file('late.json'), 'utf8')))
      return print({ id, accepted: false, state: 'DECLINED' }, 76)
    }
    const { revision } = lanes.find((lane) => target(lane) === args[0])
    if (revision && option('--if-revision') !== (mode === 'moved' ? revision + '-moved' : revision))
      return print({ id, accepted: false, state: 'DECLINED' }, 76)
    keep({ id, kind, lane: args[0], body })
  }
  if (mode === 'lost-after') return hang()
  // What ssh reports when the connection ends under a command that already ran.
  if (mode === 'cut-after') return process.exit(255)
  // Fleet asked for the stop and could not see whether the lane ended.
  if (mode === 'unseen') return process.exit(75)
  print(kind === 'send' ? { id, accepted: true, state: 'READ' } : { stopped: true })
}
// A stopped lane leaves the list, unless Fleet only believes that it stopped.
const stopped = (lane) =>
  effects().some((effect) => effect.kind === 'stop' && effect.lane === target(lane))
const listed = (lane) => existsSync(file('lives-on')) || !stopped(lane)
if (command === 'attention') {
  if (existsSync(file('unreadable')) && lanes.some(stopped)) process.exit(1)
  print(lanes.filter(listed))
} else if (command === 'send') act('send', readFileSync(0, 'utf8'))
else if (command === 'stop') act('stop')
else if (command === 'messages') {
  if (existsSync(file('silent'))) process.exit(70)
  const found = effects().filter((effect) => effect.id === option('--id'))
  const receipt =
    mode === 'accepted'
      ? { state: 'accepted' }
      : mode === 'withdrawn'
        ? { state: 'accepted', withdrawn_ns: 1 }
        : { state: 'confirmed', confirmed_ns: 1, read_ns: 1 }
  print(found.map(({ id }) => ({ id, ...receipt })), found.length ? 0 : 4)
  // The first attempt arrives right after the console heard that it had not.
  if (mode === 'late' && !found.length) keep(JSON.parse(readFileSync(file('late.json'), 'utf8')))
} else if (command === 'operation') {
  const found = effects().find((effect) => effect.id === args[0])
  const state = mode === 'unseen' ? 'unknown' : 'stopped'
  if (found) print({ id: found.id, kind: 'stop', target: found.lane, state })
  else process.exitCode = 4
}
`

function lane(project, revision, { run = project, ...extra } = {}) {
  return {
    schema: 'attention/0',
    revision,
    id: `proof:fleet-lane:${project}`,
    place: PLACE,
    source: 'fleet-lane',
    project,
    title: project,
    state: 'needs-you',
    reason: 'question',
    waitsOn: { kind: 'owner' },
    since: '2026-12-14T06:00:00Z',
    summary: 'Which fix?',
    // The producer still offers an answer on every lane, so the mark alone must withhold it.
    actions: [
      { kind: 'answer', via: 'fleet-send', argv: ['fleet', 'send', run], effect: 'steer' },
      { kind: 'cancel', via: 'fleet-stop', argv: ['fleet', 'stop', run] },
    ],
    ...extra,
  }
}

function openQueue(directory, record) {
  const terminal = new xterm.Terminal({ cols: COLUMNS, rows: ROWS, allowProposedApi: true })
  const child = pty.spawn(process.execPath, [resolve('dist/bin/braid.js'), 'agents'], {
    cwd: directory,
    env: {
      HOME: directory,
      PATH: [directory, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      TERM: 'xterm-256color',
      XDG_RUNTIME_DIR: directory,
    },
    name: 'xterm-256color',
    cols: COLUMNS,
    rows: ROWS,
  })
  const exited = new Promise((done) => child.onExit(done))
  child.onData((chunk) => {
    record.push([Number(((performance.now() - record.startedAt) / 1000).toFixed(6)), 'o', chunk])
    terminal.write(chunk)
  })
  const screen = () => {
    const buffer = terminal.buffer.active
    return Array.from(
      { length: ROWS },
      (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '',
    ).join('\n')
  }
  const until = async (label, pattern) => {
    const deadline = Date.now() + 20_000
    while (!pattern.test(screen())) {
      if (Date.now() > deadline) throw new Error(`${label} never appeared; screen:\n${screen()}`)
      await delay(25)
    }
  }
  const compose = async (text) => {
    child.write('a')
    await until('composer', /Enter steers/u)
    child.write(text)
    await delay(100)
  }
  return {
    screen,
    until,
    write: (keys) => child.write(keys),
    async find(project) {
      child.write('\u001b')
      await delay(100)
      child.write('/')
      await until('search', /Find agent/u)
      child.write(project)
      await delay(100)
      child.write('\r')
      await until(`the ${project} row`, new RegExp(`· /${project}`, 'u'))
    },
    compose,
    async answer(text) {
      await compose(text)
      child.write('\r')
    },
    async stop(project) {
      child.write('x')
      await until('the confirmation', new RegExp(`Cancel ${project}\\?`, 'u'))
      child.write('y')
    },
    /** The terminal closed under the console: no handler gets to tidy up. */
    async kill() {
      child.kill('SIGKILL')
      await exited
    },
  }
}

async function filesUnder(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  return Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name)
        return [path, await readFile(path, 'utf8')]
      }),
  )
}

/** One operator's home, the producer on its PATH, and every console opened in it. */
async function workspace() {
  const directory = await mkdtemp(join(tmpdir(), 'braid-receipts-'))
  const store = join(directory, '.local', 'state', 'braid', 'agent-operations')
  const record = Object.assign([], { startedAt: performance.now() })
  const consoles = []
  const open = () => {
    const view = openQueue(directory, record)
    consoles.push(view)
    return view
  }
  const mode = (value) => writeFile(join(directory, 'mode'), value)
  const lanes = (...rows) => writeFile(join(directory, 'lanes.json'), JSON.stringify(rows))
  const effects = async () =>
    (await readFile(join(directory, 'effects.jsonl'), 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  const saved = async () =>
    Promise.all(
      (await readdir(store).catch(() => []))
        .filter((name) => name.endsWith('.json'))
        .map(async (name) => JSON.parse(await readFile(join(store, name), 'utf8'))),
    )
  const eventually = async (label, met) => {
    const deadline = Date.now() + 20_000
    while (!(await met())) {
      assert.ok(Date.now() < deadline, label)
      await delay(25)
    }
  }
  const nothingSaved = () =>
    eventually('a settled record stayed', async () => (await saved()).length === 0)
  const effectCount = (count) =>
    eventually(`effect ${count} never came`, async () => (await effects()).length === count)
  const reached = async () => {
    const path = join(directory, 'reached')
    await eventually('the producer was never asked', () => stat(path).catch(() => undefined))
    await rm(path)
  }
  const close = async () => {
    for (const view of consoles) await view.kill().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
  await writeFile(join(directory, 'package.json'), '{"type":"commonjs"}')
  await writeFile(join(directory, 'fleet'), PRODUCER)
  await chmod(join(directory, 'fleet'), 0o755)
  return {
    directory,
    store,
    record,
    open,
    mode,
    lanes,
    effects,
    saved,
    nothingSaved,
    effectCount,
    reached,
    close,
  }
}

test('an action happens once across a killed console, and a secret answer never leaves the prompt', {
  timeout: 180_000,
}, async () => {
  const at = await workspace()
  const { directory, store, record, open, mode, lanes, effects, saved } = at
  const { nothingSaved, effectCount, reached } = at
  try {
    const secret = lane('vault', 'v1', { answerSecret: true, summary: 'Which passphrase?' })
    await lanes(lane('alpha', 'a1'), lane('beta', 'b1'), secret)

    // 1. The producer took the message, but the console died before it heard so.
    await mode('lost-after')
    let view = open()
    await view.until('the lanes', /alpha[\s\S]*beta/u)
    await view.find('alpha')
    await view.answer('Take the smaller fix.')
    await reached()
    const [first] = await saved()
    assert.equal(first?.kind, 'answer')
    assert.equal((await stat(join(store, `${first.id}.json`))).mode & 0o777, 0o600)
    assert.ok(!JSON.stringify(first).includes('smaller'), 'the record holds no message')
    await view.kill()
    await mode('')
    view = open()
    await view.until('the receipt after reopening', /alpha · earlier answer: Fleet receipt READ/u)
    assert.deepEqual(
      (await effects()).map(({ id, body }) => [id, body]),
      [[first.id, 'Take the smaller fix.']],
    )
    await nothingSaved()

    // 2. The console died before the producer took anything: a repeat keeps the first ID.
    await mode('lost-before')
    await view.find('beta')
    await view.answer('Rebase first.')
    await reached()
    const [second] = await saved()
    await view.kill()
    await mode('')
    view = open()
    await view.until('the missing message', /beta · earlier answer: it never arrived/u)
    assert.equal((await effects()).length, 1, 'reopening sends nothing')
    await view.find('beta')
    await view.answer('Rebase first.')
    await view.until('the repeated send', /Fleet receipt READ/u)
    assert.equal((await effects())[1]?.id, second.id)
    assert.deepEqual(await saved(), [])

    // 3. An answer lost its receipt and the lane went on to another question. The next answer is not
    //    taken for a repeat: the console names the earlier receipt and keeps the new text.
    await mode('cut-after')
    await view.find('alpha')
    await view.answer('Take the larger fix.')
    await view.until('the lost receipt', /Delivery unknown/u)
    await view.find('beta')
    await view.answer('Now squash.')
    await effectCount(4)
    await view.until('the second lost receipt', /Delivery unknown/u)
    await mode('')
    await lanes(lane('alpha', 'a2', { summary: 'Release today?' }), lane('beta', 'b1'), secret)
    view.write('\u001b')
    await view.find('alpha')
    view.write('r')
    await view.until('the next question', /Release today\?/u)
    await view.answer('Wait for Monday.')
    await view.until('the earlier receipt', /Your earlier answer: Fleet receipt READ\. This one/u)
    await view.until('the kept draft', /Enter steers/u)
    assert.equal((await effects()).length, 4)
    view.write('\r')
    await view.until('the new answer', /Fleet receipt READ · braid-/u)
    assert.deepEqual((await effects()).at(-1)?.body, 'Wait for Monday.')

    // 4. Two receipts are still open when the console dies. The next one shows both outcomes.
    await mode('cut-after')
    await view.find('alpha')
    await view.answer('On second thought, release.')
    await effectCount(6)
    await view.until('the lost receipt', /Delivery unknown/u)
    assert.equal((await saved()).length, 2)
    await view.kill()
    await mode('')
    view = open()
    await view.until(
      'both receipts',
      /(?:(?:alpha|beta) · earlier answer: Fleet receipt READ[^\n]*\n){2}/u,
    )
    assert.equal((await effects()).length, 6)
    await nothingSaved()

    // 5. The lane changes at the producer between the console's last read and the stop.
    await mode('moved')
    await view.find('beta')
    view.write('x')
    await view.until('the confirmation', /Cancel beta\?/u)
    view.write('y')
    await view.until('the decline', /The agent changed after you looked/u)
    assert.equal((await effects()).length, 6, 'the stale stop had no effect')
    assert.deepEqual(await saved(), [])
    await mode('')
    view.write('x')
    await view.until('the confirmation', /Cancel beta\?/u)
    view.write('y')
    await view.until('the stop', /Fleet confirmed the stop/u)
    assert.equal((await effects()).at(-1)?.kind, 'stop')

    // 6. The asker marked this answer secret. The console opens no composer for it.
    await view.find('vault')
    await view.until(
      'the secret row',
      /Secret answer[\s\S]*This answer is secret\. Open the agent/u,
    )
    assert.doesNotMatch(view.screen(), /a steer/u)
    view.write('a')
    await delay(200)
    assert.doesNotMatch(view.screen(), /Enter steers/u)
    view.write(SECRET_WORD)
    await delay(500)
    assert.equal((await effects()).length, 7)
    for (const [path, content] of await filesUnder(directory))
      assert.ok(!content.includes(SECRET_WORD), `${path} holds the secret`)
    assert.ok(!record.some(([, , chunk]) => chunk.includes(SECRET_WORD)))
    assert.ok(!view.screen().includes(SECRET_WORD))
    await writeCapture(record, view.screen())
  } finally {
    await at.close()
  }
})

test('a changed answer never takes the ID of a late one', { timeout: 120_000 }, async () => {
  const at = await workspace()
  const { store, open, mode, lanes, effects, saved, reached } = at
  const sent = async () => (await effects()).map(({ id, body }) => [id, body])
  try {
    await lanes(lane('beta', 'b1'), lane('gamma', 'g1'))
    await mode('lost-before')
    let view = open()
    await view.until('the lanes', /beta[\s\S]*gamma/u)
    await view.find('beta')
    await view.answer('Rebase first.')
    await reached()
    const [first] = await saved()
    assert.ok(!JSON.stringify(first).includes('Rebase'), 'the record holds no message')
    await view.kill()
    await mode('')
    view = open()
    await view.until('the missing message', /beta · earlier answer: it never arrived/u)

    // The first text arrives between the console's lookup and its next send.
    await mode('late')
    await view.find('beta')
    await view.answer('Squash first.')
    await view.until('the receipt', /Fleet receipt READ · braid-/u)
    const arrived = await sent()
    assert.deepEqual(
      arrived.map(([, body]) => body),
      ['Rebase first.', 'Squash first.'],
      'the console reported a text that was never sent',
    )
    assert.equal(arrived[0][0], first.id)
    assert.notEqual(arrived[1][0], first.id)
    await view.kill()
    await mode('')
    view = open()
    await view.until('the late arrival', /beta · earlier answer: Fleet receipt READ/u)
    await at.nothingSaved()
    await view.kill()

    // A record written before digests were kept is still looked up, and lends its ID to nothing.
    const { digest: _, ...plain } = first
    const old = { ...plain, id: 'braid-no-digest', row: 'proof:fleet-lane:gamma', title: 'gamma' }
    await writeFile(join(store, `${old.id}.json`), JSON.stringify(old))
    view = open()
    await view.until('the older record', /gamma · earlier answer: it never arrived/u)
    await view.find('gamma')
    await view.answer('Ship it.')
    await view.until('the receipt', /Fleet receipt READ · braid-/u)
    const [id, body] = (await sent()).at(-1)
    assert.equal(body, 'Ship it.')
    assert.notEqual(id, old.id)
    assert.deepEqual(await saved(), [{ ...old, replaced: true }])
  } finally {
    await at.close()
  }
})

test('an accepted answer is kept until it is delivered', { timeout: 120_000 }, async () => {
  const at = await workspace()
  const { open, mode, lanes, effects, saved } = at
  try {
    await lanes(lane('alpha', 'a1'))
    await mode('cut-after')
    let view = open()
    await view.until('the lane', /alpha/u)
    await view.find('alpha')
    await view.answer('Take the smaller fix.')
    await view.until('the lost receipt', /Delivery unknown/u)
    const [first] = await saved()
    await mode('accepted')
    await view.find('alpha')
    await view.answer('Take the smaller fix.')
    await view.until('the open delivery', /Your earlier answer: Fleet accepted it; delivery is/u)
    assert.deepEqual(
      await saved(),
      [{ ...first, accepted: true }],
      'the accepted answer was forgotten before its delivery was known',
    )
    await view.kill()

    // The message is withdrawn while no console is open. The next one says so, once.
    await mode('withdrawn')
    view = open()
    await view.until('the outcome', /alpha · earlier answer: Fleet withdrew the answer/u)
    await at.nothingSaved()
    assert.equal((await effects()).length, 1)
  } finally {
    await at.close()
  }
})

/** The first console died before its action arrived, and a new one is about to repeat it. */
async function lostAction(at, act) {
  await at.lanes(lane('beta', 'b1'))
  await at.mode('lost-before')
  let view = at.open()
  await view.until('the lane', /beta/u)
  await view.find('beta')
  await act(view)
  await at.reached()
  const [first] = await at.saved()
  await view.kill()
  await at.mode('')
  view = at.open()
  await view.until('the missing action', /beta · earlier (?:answer|cancel): it never arrived/u)
  await view.find('beta')
  return { first, view }
}

const lostAnswer = (at, text) => lostAction(at, (view) => view.answer(text))

test('a declined repeat keeps the record of the first attempt', { timeout: 120_000 }, async () => {
  const at = await workspace()
  try {
    const { first, view } = await lostAnswer(at, 'Rebase first.')
    await at.mode('busy')
    await view.answer('Rebase first.')
    await view.until('the decline', /Fleet did not accept the message/u)
    assert.deepEqual(
      (await at.saved()).map(({ id }) => id),
      [first.id],
      'the first attempt was forgotten while it could still arrive',
    )

    // It arrives now, and the operator sends the draft again.
    const late = await readFile(join(at.directory, 'late.json'), 'utf8')
    await writeFile(join(at.directory, 'effects.jsonl'), `${late}\n`)
    await at.mode('')
    view.write('\r')
    await view.until('the first receipt', /Your earlier answer: Fleet receipt READ\. This one/u)
    assert.equal((await at.effects()).length, 1, 'the agent got the answer twice')
    await at.nothingSaved()
  } finally {
    await at.close()
  }
})

test('a first attempt that lands while its repeat is declined is reported', {
  timeout: 120_000,
}, async () => {
  const at = await workspace()
  try {
    const { first, view } = await lostAnswer(at, 'Rebase first.')
    await at.mode('raced')
    await view.answer('Rebase first.')
    await view.until('the outcome', /This one was not sent|Nothing was sent|agent changed/u)
    assert.match(
      view.screen(),
      /Your earlier answer: Fleet receipt READ\. This one/u,
      'the console denied an answer that the agent has',
    )
    assert.deepEqual(
      (await at.effects()).map(({ id }) => id),
      [first.id],
    )
    await at.nothingSaved()
  } finally {
    await at.close()
  }
})

test('a declined repeat says unknown when nobody can look up the first attempt', {
  timeout: 120_000,
}, async () => {
  const at = await workspace()
  try {
    const { first, view } = await lostAnswer(at, 'Rebase first.')
    await at.mode('silent')
    await view.answer('Rebase first.')
    await view.until('the outcome', /This one was not sent|Nothing was sent|agent changed/u)
    assert.match(
      view.screen(),
      /Unknown whether your earlier answer arrived/u,
      'the console ruled out an answer that it could not look up',
    )
    assert.deepEqual(
      (await at.saved()).map(({ id }) => id),
      [first.id],
    )
    await view.until('the kept draft', /Enter steers/u)

    // It did arrive. Once the lookup works again, the same draft finds it.
    const late = await readFile(join(at.directory, 'late.json'), 'utf8')
    await writeFile(join(at.directory, 'effects.jsonl'), `${late}\n`)
    await rm(join(at.directory, 'silent'))
    await at.mode('')
    view.write('\r')
    await view.until('the first receipt', /Your earlier answer: Fleet receipt READ\. This one/u)
    assert.equal((await at.effects()).length, 1, 'the agent got the answer twice')
    await at.nothingSaved()
  } finally {
    await at.close()
  }
})

const rebase = (view) => view.answer('Rebase first.')
const stopBeta = (view) => view.stop('beta')
for (const { when, mode, act, says, done } of [
  {
    when: 'because the lane changed',
    mode: 'moved',
    act: rebase,
    says: /The agent changed after you looked/u,
    done: /Fleet receipt READ · braid-/u,
  },
  {
    when: 'because no route led to the lane',
    mode: 'unrouted',
    act: rebase,
    says: /Fleet did not accept the message/u,
    done: /Fleet receipt READ · braid-/u,
  },
  {
    when: 'because it found no lane to stop',
    mode: 'unfound',
    act: stopBeta,
    says: /Fleet did not take the stop/u,
    done: /Fleet confirmed the stop/u,
  },
]) {
  test(`an ID that Fleet declined ${when} is never used again`, { timeout: 120_000 }, async () => {
    const at = await workspace()
    try {
      const { first, view } = await lostAction(at, act)
      await at.mode(mode)
      await act(view)
      await view.until('the decline', says)
      assert.deepEqual(await at.effects(), [])

      // Fleet takes it now. The operator tries again: a kept draft, or a new stop.
      await at.mode('')
      if (act === rebase) view.write('\r')
      else await act(view)
      await view.until('the receipt', done)
      const [sent, ...more] = await at.effects()
      assert.deepEqual(more, [])
      assert.notEqual(sent.id, first.id, 'the console used a declined ID again')
    } finally {
      await at.close()
    }
  })
}

test('an answer typed for a lane that changed meanwhile stays in the composer', {
  timeout: 120_000,
}, async () => {
  const at = await workspace()
  try {
    await at.lanes(lane('alpha', 'a1'))
    const view = at.open()
    await view.until('the lane', /alpha/u)
    await view.find('alpha')
    // The next question comes while the operator types.
    await view.compose('Wait for Monday.')
    await at.lanes(lane('alpha', 'a2', { summary: 'Release today?' }))
    view.write('\r')
    await view.until('the refusal', /This action is no longer available/u)
    await delay(500)
    assert.match(view.screen(), /Enter steers/u, 'the console dropped the typed answer')
    assert.match(view.screen(), /Release today\?/u)
    assert.deepEqual(await at.effects(), [])
    view.write('\r')
    await view.until('the receipt', /Fleet receipt READ · braid-/u)
    assert.deepEqual(
      (await at.effects()).map(({ body }) => body),
      ['Wait for Monday.'],
    )
  } finally {
    await at.close()
  }
})

test('a lane that Fleet cannot tell from its next prompt can only be opened', {
  timeout: 120_000,
}, async () => {
  const at = await workspace()
  try {
    // An empty revision is no older Fleet: that one has no such field.
    await at.lanes(lane('alpha', null), lane('beta', undefined))
    const view = at.open()
    await view.until('the lanes', /alpha[\s\S]*beta/u)
    await view.find('alpha')
    for (const [key, offered] of [
      ['a', /Enter steers/u],
      ['x', /Cancel alpha\?/u],
    ]) {
      view.write(key)
      await delay(500)
      assert.doesNotMatch(view.screen(), offered, 'the console acts on a prompt it cannot name')
    }
    await view.until('the reason', /This source offers no cancel action/u)
    await view.find('beta')
    await view.answer('Take the smaller fix.')
    await view.until('the receipt', /Fleet receipt READ · braid-/u)
    assert.deepEqual(
      (await at.effects()).map((effect) => effect.lane),
      ['beta'],
    )
  } finally {
    await at.close()
  }
})

/** Stops a lane while nobody can say that it ended. */
async function openStop(at, view, project) {
  await view.find(project)
  await view.stop(project)
  await at.effectCount(1)
  await view.until('the outcome', /Fleet cannot tell|Fleet confirmed the stop|The lane is gone/u)
  assert.doesNotMatch(
    view.screen(),
    /Fleet confirmed the stop|The lane is gone/u,
    `the console called ${project} stopped`,
  )
  await view.until('the open outcome', /Fleet cannot tell yet whether the stop finished/u)
}

const FIRST_RUN = `run_${'a'.repeat(32)}`
const NEXT_RUN = `run_${'c'.repeat(32)}`

test('a stop is confirmed only when Fleet saw it and the lane has left the list', {
  timeout: 120_000,
}, async () => {
  const at = await workspace()
  try {
    // Fleet recorded "stopped" although it could not see whether the lane ended.
    await at.lanes(lane('alpha', 'a1', { run: FIRST_RUN }))
    await writeFile(join(at.directory, 'lives-on'), '')
    const view = at.open()
    await view.until('the lane', /alpha/u)
    await openStop(at, view, 'alpha')

    // It ends, and another agent starts under its name before the console asks again.
    await at.lanes(lane('alpha', 'a2', { run: NEXT_RUN }))
    await view.until('the end of the first alpha', /alpha · Fleet confirmed the stop/u)
    await at.nothingSaved()
    assert.equal((await at.effects()).length, 1)
  } finally {
    await at.close()
  }
})

test('a lane that is gone settles a stop whose end Fleet never recorded', {
  timeout: 120_000,
}, async () => {
  const at = await workspace()
  const unreadable = join(at.directory, 'unreadable')
  try {
    await at.lanes(lane('alpha', 'a1', { run: FIRST_RUN }))
    // While nobody can read the list, the lane can still be there.
    await at.mode('unseen')
    await writeFile(unreadable, '')
    let view = at.open()
    await view.until('the lane', /alpha/u)
    await openStop(at, view, 'alpha')
    await view.kill()

    await rm(unreadable)
    view = at.open()
    await view.until(
      'the end without a record',
      /alpha · earlier cancel: The lane is gone; Fleet did not record the end/u,
    )
    await at.nothingSaved()
    assert.equal((await at.effects()).length, 1)
  } finally {
    await at.close()
  }
})

/** Writes the recording and its last frame when a capture run asks for evidence. */
async function writeCapture(record, frame) {
  const root = process.env.BRAID_AGENT_QUEUE_CAPTURE_ROOT
  if (!root) return
  await mkdir(root, { recursive: true })
  const header = {
    version: 2,
    width: COLUMNS,
    height: ROWS,
    timestamp: Math.floor(Date.now() / 1000),
    title: 'braid agents: one effect per action, and a secret answer stays in its prompt',
    env: { TERM: 'xterm-256color' },
  }
  const lines = [header, ...record].map((entry) => JSON.stringify(entry))
  await writeFile(join(root, 'receipts.cast'), `${lines.join('\n')}\n`)
  await writeFile(join(root, 'receipts.txt'), `${frame.replace(/[ \t]+$/gmu, '')}\n`)
}
