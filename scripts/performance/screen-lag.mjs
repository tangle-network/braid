#!/usr/bin/env node
// How far Braid's screen is behind the events its provider has sent.
//
//   pnpm run measure:screen-lag -- [--rate 100] [--turns 6] [--events 6000] [--route native|chat]
//     [--busy] [--rounds 1] [--build <name>=<braid.js>]... [--profile] [--limit-seconds 600]
//     [--cast <directory>]
//
// It runs the built `braid` in a pseudo-terminal against the scripted CLI Bridge the tests use, so
// the HTTP stream, the provider adapter, the encrypted journal, every listener and the terminal
// writes are the shipped ones; no runner and no model starts. Each text event carries a numbered
// marker. An event's lag runs from the moment the Bridge writes it to the first terminal frame that
// shows its marker or a later one. A key is typed every 250 ms whether or not the last one showed,
// and its delay runs to the first frame whose composer holds it. The clock is this process's own;
// `observerDelayMs` says how late this process itself ran.
//
// Two `--build` options and `--rounds` alternate builds on one machine. `--busy` runs one spinning
// process per CPU. `--cast` keeps each terminal as an asciicast file whose markers say what was sent.
// Defaults replay 36,000 events, 30 minutes of an agent that prints 20 a second.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { availableParallelism, cpus, tmpdir, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import xterm from '@xterm/headless'
import * as pty from 'node-pty'

const repository = resolve(fileURLToPath(new URL('../../', import.meta.url)))
const COLUMNS = 120
const ROWS = 40
const KEY_INTERVAL_MS = 250
const KEYS_PER_DRAFT = 20
const MARKER = /m(\d{6})/gu
const WORDS = 'the parser reads each file and then checks its result before moving on'.split(' ')

const { values: options } = parseArgs({
  args: process.argv.slice(2).filter((argument) => argument !== '--'),
  options: {
    rate: { type: 'string', default: '100' },
    turns: { type: 'string', default: '6' },
    events: { type: 'string', default: '6000' },
    route: { type: 'string', default: 'native' },
    rounds: { type: 'string', default: '1' },
    build: { type: 'string', multiple: true },
    'limit-seconds': { type: 'string', default: '600' },
    busy: { type: 'boolean', default: false },
    profile: { type: 'boolean', default: false },
    cast: { type: 'string' },
  },
})
const count = (name) => {
  const value = Number(options[name])
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a positive number`)
  return value
}
const rate = count('rate')
const turns = count('turns')
const eventsPerTurn = count('events')
const limitMs = count('limit-seconds') * 1_000
if (!['native', 'chat'].includes(options.route)) throw new Error('--route is native or chat')
const builds = (options.build ?? [`current=${join(repository, 'dist/bin/braid.js')}`]).map(
  (entry) => {
    const at = entry.indexOf('=')
    if (at < 1) throw new Error('--build takes <name>=<path to braid.js>')
    return { name: entry.slice(0, at), binary: resolve(entry.slice(at + 1)) }
  },
)
const testDist = resolve(
  repository,
  process.env.BRAID_SCREEN_LAG_TEST_DIST ?? '.test-dist-screen-lag',
)
const { startRuntimeBridgeServer } = await import(
  pathToFileURL(join(testDist, 'test/support/runtime-bridge-server.js')).href
)

const round = (value) => Math.round(value * 10) / 10
function distribution(samples) {
  if (samples.length === 0) return { n: 0 }
  const sorted = [...samples].sort((left, right) => left - right)
  const at = (quantile) => round(sorted[Math.max(0, Math.ceil(sorted.length * quantile) - 1)])
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), worst: at(1) }
}

/**
 * One turn of an agent at work: it thinks, writes, and runs a tool, over and over, and every eighth
 * answer is a long one. A part update carries the part's whole text so far, as cli-bridge sends it.
 */
function* agentTurn(coordinates, marker, total) {
  const { runId, sessionId } = coordinates
  let sent = 0
  let step = 0
  const base = (id) => ({ id: `${runId}:${id}`, sessionID: sessionId, messageID: `${runId}:${id}` })
  while (sent < total) {
    step += 1
    for (const [type, length] of [
      ['reasoning', 40],
      ['text', step % 8 === 0 ? 600 : 80],
    ]) {
      let text = ''
      for (let index = 0; index < length && sent < total; index += 1) {
        const words = `${WORDS[index % WORDS.length]} ${WORDS[(index * 5) % WORDS.length]}`
        const shown = type === 'text' ? marker() : undefined
        const delta = `${shown === undefined ? '' : `m${shown} `}${words}${index % 12 === 11 ? '\n\n' : ' '}`
        text += delta
        sent += 1
        yield {
          shown,
          kind: type,
          event: {
            type: 'message.part.updated',
            part: { ...base(`${type}-${step}`), type, text },
            delta,
          },
        }
      }
    }
    if (sent + 2 > total) continue
    const shown = marker()
    const input = { command: `echo m${shown}` }
    const part = { ...base(`tool-${step}`), type: 'tool', callID: `call-${step}`, tool: 'Bash' }
    const output = Array.from({ length: 60 }, (_, line) => `line ${line} ${WORDS.join(' ')}`)
    sent += 2
    yield {
      shown,
      kind: 'tool',
      event: { type: 'message.part.updated', part: { ...part, state: { status: 'pending', input } } },
    }
    yield {
      kind: 'result',
      event: {
        type: 'message.part.updated',
        part: { ...part, state: { status: 'completed', input, output: output.join('\n') } },
      },
    }
  }
}

function openTerminal(binary, project, args, nodeArgs = []) {
  const emulator = new xterm.Terminal({ cols: COLUMNS, rows: ROWS, allowProposedApi: true })
  const startedAt = performance.now()
  const child = pty.spawn(process.execPath, [...nodeArgs, binary, ...project.args, ...args], {
    name: 'xterm-256color',
    cwd: project.workspace,
    env: project.environment,
    cols: COLUMNS,
    rows: ROWS,
  })
  const listeners = new Set()
  let exit
  let screen = ''
  let frames = 0
  let cast
  child.onExit((value) => {
    exit = value
  })
  child.onData((data) => {
    cast?.push([(performance.now() - cast.from) / 1_000, 'o', data])
    emulator.write(data, () => {
      const at = performance.now()
      const buffer = emulator.buffer.active
      screen = Array.from(
        { length: ROWS },
        (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '',
      ).join('\n')
      frames += 1
      for (const listener of listeners) listener(screen, at)
    })
  })
  const waitFor = async (predicate, label, timeoutMs = 60_000) => {
    const deadline = performance.now() + timeoutMs
    while (!predicate(screen)) {
      if (exit !== undefined) throw new Error(`braid exited before ${label}\n${screen}`)
      if (performance.now() > deadline) throw new Error(`no ${label} in ${timeoutMs} ms\n${screen}`)
      await sleep(5)
    }
    return performance.now() - startedAt
  }
  return {
    pid: child.pid,
    write: (data) => child.write(data),
    screen: () => screen,
    frames: () => frames,
    /** Starts a recording at now, with the screen as it is; returns its events. */
    record() {
      cast = Object.assign([[0, 'o', `\u001b[2J\u001b[H${screen.split('\n').join('\r\n')}`]], {
        from: performance.now(),
      })
      return cast
    },
    waitFor,
    onFrame(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async quit() {
      child.write('\u0015')
      await sleep(200)
      child.write('\u0003')
      await waitFor((text) => /ctrl\+c again to quit/iu.test(text), 'the exit prompt')
      child.write('\u0003')
      const deadline = performance.now() + 60_000
      while (exit === undefined && performance.now() < deadline) await sleep(10)
      if (exit?.exitCode !== 0) throw new Error(`braid exited ${JSON.stringify(exit)}\n${screen}`)
    },
    kill() {
      if (exit === undefined) child.kill('SIGKILL')
      emulator.dispose()
    },
  }
}

async function createProject(root, endpoint) {
  const home = join(root, 'home')
  const workspace = join(home, 'project')
  const config = join(root, 'config')
  for (const directory of [workspace, config])
    await mkdir(directory, { recursive: true, mode: 0o700 })
  const now = new Date().toISOString()
  const profile =
    options.route === 'native'
      ? { harness: 'pi', model: { default: 'openai/gpt-5' } }
      : { harness: 'claude-code', model: { default: 'sonnet' } }
  const connection = {
    id: 'connection-screen-lag',
    kind: 'cli-bridge',
    name: 'Scripted Bridge',
    endpoint,
    providerOptions: { transport: 'local' },
    createdAt: now,
    updatedAt: now,
    lastHealth: { status: 'healthy', checkedAt: now },
  }
  const write = (name, value) => writeFile(join(config, name), value, { mode: 0o600 })
  await write('profile.json', JSON.stringify({ name: 'Screen lag', ...profile }))
  await write('database.key', `${randomBytes(32).toString('hex')}\n`)
  await write(
    'config.json',
    JSON.stringify({
      format: 'braid-startup-config',
      schemaVersion: 2,
      profile: join(config, 'profile.json'),
      connectionId: connection.id,
      connections: [connection],
    }),
  )
  return {
    workspace,
    statePath: join(root, 'state', 'braid.sqlite'),
    args: [
      '--workspace',
      workspace,
      '--config',
      join(config, 'config.json'),
      '--database-key-file',
      join(config, 'database.key'),
    ],
    environment: {
      PATH: process.env.PATH,
      HOME: home,
      TERM: 'xterm-256color',
      LANG: 'C.UTF-8',
      NODE_NO_WARNINGS: '1',
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      XDG_CACHE_HOME: join(home, '.cache'),
      BRAID_CLI_BRIDGE_ENDPOINT: endpoint,
      BRAID_STATE_PATH: join(root, 'state', 'braid.sqlite'),
    },
  }
}

/** Resident memory and the processor seconds one process has used, on Linux. */
async function processUse(pid) {
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8')
    const fields = (await readFile(`/proc/${pid}/stat`, 'utf8')).split(') ')[1].split(' ')
    return {
      rssMiB: Number(/VmRSS:\s+(\d+)/u.exec(status)?.[1] ?? 0) / 1024,
      cpuSeconds: (Number(fields[11]) + Number(fields[12])) / 100,
    }
  } catch {
    return { rssMiB: 0, cpuSeconds: 0 }
  }
}

/** The functions that hold the most processor time, themselves and with what they call. */
async function profileSummary(directory) {
  const [file] = (await readdir(directory)).filter((name) => name.endsWith('.cpuprofile'))
  if (file === undefined) return undefined
  const profile = JSON.parse(await readFile(join(directory, file), 'utf8'))
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]))
  const parents = new Map()
  for (const node of profile.nodes)
    for (const child of node.children ?? []) parents.set(child, node.id)
  const self = new Map()
  profile.samples.forEach((id, index) => {
    self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas[index] ?? 0) / 1_000)
  })
  const own = new Map()
  const inclusive = new Map()
  const add = (map, name, value) => map.set(name, (map.get(name) ?? 0) + value)
  for (const [id, ms] of self) {
    const seen = new Set()
    for (let at = id; at !== undefined; at = parents.get(at)) {
      const name = nodes.get(at).callFrame.functionName || '(anonymous)'
      if (at === id) add(own, name, ms)
      if (!seen.has(name)) add(inclusive, name, ms)
      seen.add(name)
    }
  }
  const top = (map, size) =>
    [...map]
      .sort((left, right) => right[1] - left[1])
      .slice(0, size)
      .map(([name, ms]) => `${name} ${Math.round(ms)}`)
  return { selfMs: top(own, 30), withCalleesMs: top(inclusive, 70) }
}

/** Every marker the journal's final transcript holds, and what it says of each run. */
function checkRecord(record, sent) {
  const problems = []
  const runs = record.state.runs
  const answers = record.state.messages.filter((message) => message.role === 'assistant')
  let trimmed = false
  sent.forEach((turn, index) => {
    const run = runs[index]
    const expected = turn.sequences
    if (run?.status !== 'completed') problems.push(`turn ${index + 1} ended ${run?.status}`)
    const answer = answers.find((message) => message.runId === run?.id)
    // A long turn keeps its newest parts; what it keeps must be complete and in order.
    trimmed ||= answer?.partsTruncated === true || run?.contentTruncated === true
    const kept = (answer?.parts ?? [])
      .filter((part) => part.kind === 'text')
      .flatMap((part) => [...(part.text ?? '').matchAll(MARKER)].map((match) => Number(match[1])))
    const wanted = trimmed ? expected.slice(expected.indexOf(kept[0])) : expected
    if (kept.length === 0) problems.push(`turn ${index + 1} kept no text`)
    else if (kept.some((value, at) => value !== wanted[at]))
      problems.push(`turn ${index + 1} dropped or reordered text`)
    else if (run?.contentTruncated !== true && kept.length !== wanted.length)
      problems.push(`turn ${index + 1} kept ${kept.length} of ${wanted.length} text events`)
  })
  return { problems, trimmed }
}

/** What each side holds when the screen stops following: the Bridge, the connection and the journal. */
async function whereItStopped({ bridge, runId, sent }) {
  const held = await fetch(`${bridge.endpoint}/v1/runs/${encodeURIComponent(runId)}/events`, {
    signal: AbortSignal.timeout(3_000),
  }).then(async (response) => {
    let text = ''
    try {
      for await (const chunk of response.body) text += Buffer.from(chunk).toString('utf8')
    } catch {
      // The stream of a live run stays open; the deadline ends the read.
    }
    return text
  })
  const port = Number(new URL(bridge.endpoint).port).toString(16).toUpperCase().padStart(4, '0')
  const connections = (await readFile('/proc/net/tcp', 'utf8').catch(() => ''))
    .split('\n')
    .map((line) => line.trim().split(/\s+/u))
    .filter((fields) => fields[1]?.endsWith(`:${port}`) || fields[2]?.endsWith(`:${port}`))
    .map((fields) => ({
      side: fields[1].endsWith(`:${port}`) ? 'bridge' : 'braid',
      state: fields[3],
      unsentAndUnreadHex: fields[4],
    }))
  return {
    lastMarkerSent: sent.at(-1),
    lastMarkerAtBridge: [...held.matchAll(MARKER)].at(-1)?.[0],
    framesAtBridge: held.match(/^id: /gmu)?.length ?? 0,
    turnRequests: bridge.requests.length,
    replays: bridge.replays.map((replay) => replay.afterSequence),
    connections,
  }
}

/** The run as the journal holds it, read by a viewer that reconnects nothing. */
function journaledRun(record) {
  const run = record.state.runs.at(-1)
  const answer = record.state.messages.findLast((message) => message.role === 'assistant')
  const { status, error, terminalReason, eventCount, lastProviderSequence } = run ?? {}
  return {
    status,
    error,
    terminalReason,
    eventCount,
    lastProviderSequence,
    contentBytes: run?.contentBytes,
    contentTruncated: run?.contentTruncated,
    messageStatus: answer?.status,
    textLength: answer?.text.length,
    lastMarker: [...(answer?.text ?? '').matchAll(MARKER)].at(-1)?.[0],
    warnings: (answer?.parts ?? [])
      .filter((part) => part.kind === 'warning' || part.kind === 'error')
      .map((part) => part.text),
  }
}

async function measure(build, roundNumber) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'braid-screen-lag-')))
  const profileDirectory = join(root, 'profile')
  let startTurn
  const bridge = await startRuntimeBridgeServer(
    options.route === 'native'
      ? { nativeRunner: (turn) => startTurn(turn) }
      : { holdStreams: true, responseText: 'end' },
  )
  const hogs = []
  let terminal
  let use
  try {
    const project = await createProject(root, bridge.endpoint)
    terminal = openTerminal(
      build.binary,
      project,
      [],
      options.profile ? ['--cpu-prof', '--cpu-prof-dir', profileDirectory] : [],
    )
    const idle = (text) => /new message/iu.test(text)
    const openMs = await terminal.waitFor(idle, 'the composer')
    if (options.busy)
      for (let index = 0; index < availableParallelism(); index += 1)
        hogs.push(spawn(process.execPath, ['-e', 'for(;;){}'], { stdio: 'ignore' }))

    let next = 0
    const waiting = []
    const lag = { text: [], tool: [] }
    const problems = []
    let newest = 0
    terminal.onFrame((screen, at) => {
      const visible = [...screen.matchAll(MARKER)].map((match) => Number(match[1]))
      if (visible.length === 0) return
      const broken = visible.findIndex((value, index) => index > 0 && value <= visible[index - 1])
      if (broken !== -1) {
        const pair = visible.slice(broken - 1, broken + 1)
        const lines = screen
          .split('\n')
          .filter((line) => pair.some((value) => line.includes(`m${String(value).padStart(6, '0')}`)))
          .map((line) => line.trim())
        problems.push(`a frame showed ${pair.join(' before ')}: ${lines.join(' | ')}`.slice(0, 600))
      }
      newest = Math.max(newest, visible.at(-1))
      while (waiting.length > 0 && waiting[0].marker <= newest) {
        const event = waiting.shift()
        lag[event.kind].push(at - event.at)
      }
    })

    const keyDelays = []
    const keys = []
    let draft = ''
    let drafts = 0
    let typing = false
    terminal.onFrame((screen, at) => {
      for (let index = keys.length - 1; index >= 0; index -= 1)
        if (screen.includes(keys[index].draft)) {
          for (const key of keys.splice(0, index + 1)) keyDelays.push(at - key.at)
          return
        }
    })
    const typist = setInterval(() => {
      if (!typing) return
      if (draft.length >= KEYS_PER_DRAFT + 4) {
        // Clears the line; the cleared draft's last keys keep their own deadline.
        terminal.write('\u0015')
        draft = ''
        return
      }
      if (draft === '') {
        drafts += 1
        draft = `Q${String(drafts).padStart(3, '0')}`
        terminal.write(draft)
      } else {
        const key = String.fromCharCode(65 + ((drafts * 7 + draft.length * 5) % 26))
        draft += key
        terminal.write(key)
      }
      keys.push({ draft, at: performance.now() })
    }, KEY_INTERVAL_MS)

    let peakMiB = 0
    use = setInterval(async () => {
      peakMiB = Math.max(peakMiB, (await processUse(terminal.pid)).rssMiB)
    }, 500)
    const observer = monitorEventLoopDelay({ resolution: 5 })
    observer.enable()
    const cpuStart = (await processUse(terminal.pid)).cpuSeconds
    const measuredFrom = performance.now()
    const sent = []
    const perTurn = []
    let unfinished
    for (let turn = 1; turn <= turns && unfinished === undefined; turn += 1) {
      const started =
        options.route === 'native'
          ? new Promise((done) => {
              startTurn = done
            })
          : undefined
      const requests = bridge.requests.length
      terminal.write(`turn ${turn}`)
      await terminal.waitFor((text) => text.includes(`turn ${turn}`), 'the typed message')
      await sleep(100)
      terminal.write('\r')
      let live
      if (started === undefined) {
        await terminal.waitFor(() => bridge.requests.length > requests, 'the turn at the Bridge')
        const { runId } = bridge.requests.at(-1)
        live = {
          runId,
          sessionId: 'session',
          emit: (event) => bridge.progress(event.delta, runId),
          settle: () => bridge.complete(runId),
        }
      } else {
        void started.then((value) => {
          live = value
        })
        await terminal.waitFor(() => live !== undefined, `turn ${turn} at the runner`)
      }
      typing = true
      const sequences = []
      const marker = () => String(++next).padStart(6, '0')
      const events = agentTurn(live, marker, eventsPerTurn)
      const from = lag.text.length
      const keysFrom = keyDelays.length
      const startedAt = performance.now()
      const cast = options.cast === undefined ? undefined : terminal.record()
      let emitted = 0
      let done = false
      while (!done) {
        const due = Math.min(eventsPerTurn, ((performance.now() - startedAt) / 1_000) * rate + 1)
        while (emitted < due) {
          const step = events.next()
          if (step.done) {
            done = true
            break
          }
          emitted += 1
          const { event, kind, shown } = step.value
          // A chat route streams text alone; its tools come before the text.
          if (options.route === 'chat' && kind !== 'text') continue
          if (shown !== undefined) {
            waiting.push({ marker: Number(shown), kind, at: performance.now() })
            cast?.push([(performance.now() - cast.from) / 1_000, 'm', `m${shown}`])
            if (kind === 'text') sequences.push(Number(shown))
          }
          live.emit(event)
        }
        if (emitted >= eventsPerTurn) done = true
        else await sleep(Math.max(1, 1_000 / rate))
      }
      const emittedMs = performance.now() - startedAt
      const drainFrom = performance.now()
      while (waiting.length > 0 && performance.now() - measuredFrom < limitMs) await sleep(10)
      typing = false
      if (cast !== undefined) {
        const header = { version: 2, width: COLUMNS, height: ROWS, title: build.name }
        await writeFile(
          join(options.cast, `${build.name}-${roundNumber}-${turn}.cast`),
          [header, ...cast].map((line) => `${JSON.stringify(line)}\n`).join(''),
        )
      }
      if (waiting.length > 0) {
        unfinished = {
          turn,
          eventsNotShown: waiting.length,
          oldestWaitingMs: Math.round(performance.now() - waiting[0].at),
          keysNotShown: keys.length,
          screen: terminal.screen(),
          ...(await whereItStopped({ bridge, runId: live.runId, sent: sequences })),
        }
      }
      sent.push({ sequences })
      perTurn.push({
        turn,
        emittedSeconds: round(emittedMs / 1_000),
        drainMs: Math.round(performance.now() - drainFrom),
        text: distribution(lag.text.slice(from)),
        key: distribution(keyDelays.slice(keysFrom)),
        rssMiB: Math.round((await processUse(terminal.pid)).rssMiB),
      })
      process.stderr.write(`${build.name} ${JSON.stringify(perTurn.at(-1))}\n`)
      if (unfinished !== undefined) break
      const settle = performance.now() + 30_000
      while (keys.length > 0 && performance.now() < settle) await sleep(10)
      terminal.write('\u0015')
      draft = ''
      live.settle()
      await terminal.waitFor(idle, 'the end of the turn', 120_000)
    }
    clearInterval(typist)
    observer.disable()
    const cpuSeconds = (await processUse(terminal.pid)).cpuSeconds - cpuStart
    const wallSeconds = (performance.now() - measuredFrom) / 1_000
    const result = {
      build: build.name,
      rate,
      busy: options.busy,
      route: options.route,
      events: perTurn.length * eventsPerTurn,
      textLagMs: distribution(lag.text),
      toolLagMs: distribution(lag.tool),
      keyMs: distribution(keyDelays),
      keysNeverShown: keys.length,
      peakRssMiB: Math.round(peakMiB),
      cpuShare: round(cpuSeconds / wallSeconds),
      frames: terminal.frames(),
      observerDelayMs: {
        p99: round(observer.percentile(99) / 1e6),
        worst: round(observer.max / 1e6),
      },
      firstOpenMs: Math.round(openMs),
      ...(unfinished === undefined ? {} : { unfinished }),
      perTurn,
    }
    if (unfinished === undefined) {
      const quitFrom = performance.now()
      await terminal.quit()
      result.quitMs = Math.round(performance.now() - quitFrom)
      result.journalMiB = round((await stat(project.statePath)).size / 1024 / 1024)
      terminal.kill()
      const recordPath = join(root, 'record.json')
      terminal = openTerminal(build.binary, project, ['--record-state', recordPath])
      const last = `m${String(next).padStart(6, '0')}`
      result.reopenMs = Math.round(
        await terminal.waitFor((text) => text.includes(last), 'the reopened conversation', 300_000),
      )
      await terminal.waitFor(idle, 'the reopened composer', 300_000)
      result.reopenRssMiB = Math.round((await processUse(terminal.pid)).rssMiB)
      await terminal.quit()
      const checked = checkRecord(JSON.parse(await readFile(recordPath, 'utf8')), sent)
      problems.push(...checked.problems)
      result.oldestPartsTrimmed = checked.trimmed
    }
    if (unfinished !== undefined && !options.profile) {
      terminal.kill()
      const recordPath = join(root, 'stopped.json')
      terminal = openTerminal(build.binary, project, ['--read-only', '--record-state', recordPath])
      await terminal.waitFor((text) => text.trim().length > 0, 'the reopened screen')
      await sleep(5_000)
      unfinished.reopenedScreen = terminal.screen()
      const quit = await terminal.quit().then(
        () => undefined,
        (error) => String(error).slice(0, 500),
      )
      unfinished.journal = quit ?? journaledRun(JSON.parse(await readFile(recordPath, 'utf8')))
    }
    result.problems = [...new Set(problems)].slice(0, 10)
    if (options.profile) {
      if (unfinished !== undefined) {
        process.kill(terminal.pid, 'SIGINT')
        await sleep(15_000)
      }
      result.profile = await profileSummary(profileDirectory).catch((error) => String(error))
    }
    return result
  } catch (error) {
    if (terminal !== undefined) process.stderr.write(`${terminal.screen()}\n`)
    throw error
  } finally {
    clearInterval(use)
    for (const hog of hogs) hog.kill('SIGKILL')
    terminal?.kill()
    await bridge.close().catch(() => undefined)
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}

const [cpu] = cpus()
process.stdout.write(
  `SCREEN_LAG_MACHINE ${JSON.stringify({
    cpu: cpu?.model,
    cpus: availableParallelism(),
    memoryGiB: Math.round(totalmem() / 1024 ** 3),
    node: process.version,
    terminal: `${COLUMNS}x${ROWS}`,
  })}\n`,
)
let failed = false
for (let index = 0; index < count('rounds'); index += 1) {
  // The order turns round each time, so a machine that slows down does not favour one build.
  for (const build of index % 2 === 0 ? builds : [...builds].reverse()) {
    try {
      const result = await measure(build, index + 1)
      process.stdout.write(`SCREEN_LAG ${JSON.stringify({ round: index + 1, ...result })}\n`)
      failed ||= result.problems.length > 0
    } catch (error) {
      failed = true
      process.stdout.write(
        `SCREEN_LAG_ERROR ${JSON.stringify({ round: index + 1, build: build.name, error: String(error).slice(0, 6_000) })}\n`,
      )
    }
  }
}
process.exit(failed ? 1 : 0)
