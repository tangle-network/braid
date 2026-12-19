import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import xterm from '@xterm/headless'
import * as pty from 'node-pty'

const COLUMNS = 110
const ROWS = 30
const has = (pattern) => (screen) => pattern.test(screen)
const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString()

function lane(project, since, lastHumanAt, summary) {
  return {
    schema: 'attention/0',
    id: `proof:fleet-lane:op-proof:${project}`,
    place: 'proof',
    source: 'fleet-lane',
    harness: 'codex',
    nativeSessionId: null,
    parentId: null,
    project,
    title: `op-proof:${project}`,
    state: 'needs-you',
    reason: 'question',
    waitsOn: { kind: 'owner' },
    since,
    lastHumanAt,
    lastAgentAt: since,
    summary,
    actions: [],
  }
}

/** A `fleet` on PATH that prints the given attention rows, as the real producer does. */
async function fleetThatReports(directory, rows) {
  const path = join(directory, 'fleet')
  const json = JSON.stringify(rows).replaceAll("'", "'\\''")
  await writeFile(path, `#!/bin/sh\nprintf '%s' '${json}'\n`)
  await chmod(path, 0o755)
}

function openQueue(directory, record) {
  const terminal = new xterm.Terminal({ cols: COLUMNS, rows: ROWS, allowProposedApi: true })
  const startedAt = performance.now()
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
  child.onData((chunk) => {
    record.push([Number(((performance.now() - startedAt) / 1000).toFixed(6)), 'o', chunk])
    terminal.write(chunk)
  })
  const screen = () => {
    const buffer = terminal.buffer.active
    return Array.from(
      { length: ROWS },
      (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '',
    ).join('\n')
  }
  return {
    screen,
    write: (keys) => child.write(keys),
    async until(label, predicate) {
      const deadline = Date.now() + 20_000
      while (!predicate(screen())) {
        if (Date.now() > deadline) throw new Error(`${label} never appeared; screen:\n${screen()}`)
        await delay(25)
      }
    },
    close() {
      child.kill()
    },
  }
}

test('an ask the owner wrote after is marked replied, and the reply time shows beside the question', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'braid-owner-reply-'))
  const record = []
  try {
    await mkdir(directory, { recursive: true })
    await fleetThatReports(directory, [
      lane('answered', hoursAgo(3), hoursAgo(2), 'Which seat should the release use?'),
      lane('waiting', hoursAgo(1), hoursAgo(5), 'May I publish the fix?'),
      lane('silent', hoursAgo(0.5), null, 'Which branch is current?'),
      lane('garbled', hoursAgo(0.4), 'yesterday', 'Is the gate green?'),
    ])
    const view = openQueue(directory, record)
    try {
      await view.until('both questions', has(/answered[\s\S]*waiting/u))
      const frame = view.screen().split('\n')
      const rowFor = (project) => frame.find((line) => line.includes(`op-proof:${project}`)) ?? ''
      assert.match(rowFor('answered'), /you replied 2h ago/u)
      assert.match(rowFor('waiting'), /needs you 1h/u)
      assert.doesNotMatch(rowFor('waiting'), /replied/u)
      assert.match(rowFor('silent'), /needs you/u)
      assert.match(rowFor('garbled'), /needs you/u)
      await view.until('answered details', has(/You wrote 2h ago, after this began/u))
      view.write('\u001b[B')
      await view.until('open ask details', has(/You last wrote 5h ago/u))
      assert.doesNotMatch(view.screen(), /after this began/u)
      view.write('\u001b[B')
      await view.until('unreplied details', has(/Which branch is current\?/u))
      assert.doesNotMatch(view.screen(), /You (last )?wrote/u)
      await writeCapture(record, view.screen())
    } finally {
      view.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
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
    title: 'braid agents: the owner reply beside each ask',
    env: { TERM: 'xterm-256color' },
  }
  const lines = [header, ...record].map((entry) => JSON.stringify(entry))
  await writeFile(join(root, 'owner-reply.cast'), `${lines.join('\n')}\n`)
  await writeFile(join(root, 'owner-reply.txt'), `${frame.replace(/[ \t]+$/gmu, '')}\n`)
}
