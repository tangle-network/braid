import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import xterm from '@xterm/headless'
import * as pty from 'node-pty'

const COLUMNS = 110
const ROWS = 30
const has = (pattern) => (screen) => pattern.test(screen)
const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString()

const PLACE = process.platform === 'darwin' ? 'mac' : hostname().toLowerCase()
const JOINED_SESSION = '33333333-3333-4333-8333-333333333333'

/** Fleet cannot tell who typed into a lane, so its rows never carry a human time. */
function lane(project, since, nativeSessionId, summary) {
  return {
    schema: 'attention/0',
    id: `proof:fleet-lane:op-proof:${project}`,
    place: PLACE,
    source: 'fleet-lane',
    harness: 'claude-code',
    nativeSessionId,
    parentId: null,
    project,
    title: `op-proof:${project}`,
    state: 'needs-you',
    reason: 'question',
    waitsOn: { kind: 'owner' },
    since,
    lastHumanAt: null,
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

const typed = (hours, text, cwd) => ({
  type: 'user',
  timestamp: hoursAgo(hours),
  cwd,
  message: { role: 'user', content: text },
})
const asked = (hours, cwd, ...questions) => ({
  type: 'assistant',
  timestamp: hoursAgo(hours),
  cwd,
  message: {
    role: 'assistant',
    model: 'claude-proof',
    stop_reason: 'tool_use',
    content: [
      {
        type: 'tool_use',
        id: `call-${hours}`,
        name: 'AskUserQuestion',
        input: {
          questions: questions.map((question) => ({
            question,
            options: [{ label: 'yes' }, { label: 'no' }],
          })),
        },
      },
    ],
  },
})

/** Real Claude Code transcripts, which Braid's bundled harness-sessions reader projects. */
async function claudeSession(home, id, project, records) {
  const directory = join(home, '.claude', 'projects', `-work-${project}`)
  await mkdir(directory, { recursive: true })
  const lines = records.map((record) => JSON.stringify(record))
  await writeFile(join(directory, `${id}.jsonl`), `${lines.join('\n')}\n`)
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

test('the owner reply shows only for native asks the owner wrote to, never on a lane a lead typed into', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'braid-owner-reply-'))
  const record = []
  try {
    // Two questions: the owner's free-text reply cannot settle both, so the ask stays pending.
    await claudeSession(directory, '11111111-1111-4111-8111-111111111111', 'native-answered', [
      typed(8, 'Start the release.', '/work/native-answered'),
      asked(6, '/work/native-answered', 'Which seat?', 'Which branch?'),
      typed(2, 'Let me check the seat first.', '/work/native-answered'),
    ])
    await claudeSession(directory, '22222222-2222-4222-8222-222222222222', 'native-ask', [
      typed(5, 'Check the gate.', '/work/native-ask'),
      asked(4, '/work/native-ask', 'Publish the fix?'),
    ])
    // A lead ran `fleet send` into this lane's session after its ask began. The owner never wrote.
    await claudeSession(directory, JOINED_SESSION, 'joined', [
      typed(6, 'Run the lane.', '/work/joined'),
      asked(4, '/work/joined', 'Use the new seat?'),
      typed(1, 'Use the release seat for this run.', '/work/joined'),
    ])
    await fleetThatReports(directory, [
      lane('joined', hoursAgo(3), JOINED_SESSION, 'Which seat should the release use?'),
    ])
    const view = openQueue(directory, record)
    try {
      await view.until(
        'all three asks',
        has(/native-answered[\s\S]*native-ask[\s\S]*op-proof:joined/u),
      )
      const frame = view.screen().split('\n')
      const rowFor = (title) => frame.find((line) => line.includes(title)) ?? ''
      assert.match(rowFor('native-answered'), /you replied 2h ago/u)
      assert.match(rowFor('native-ask'), /needs you/u)
      assert.doesNotMatch(rowFor('native-ask'), /replied/u)
      assert.match(rowFor('op-proof:joined'), /needs you 3h/u)
      assert.doesNotMatch(rowFor('op-proof:joined'), /replied/u)
      await view.until('answered details', has(/You wrote 2h ago, after this began/u))
      view.write('\u001b[B')
      await view.until('open ask details', has(/You last wrote 5h ago/u))
      assert.doesNotMatch(view.screen(), /after this began/u)
      view.write('\u001b[B')
      await view.until('lane details', has(/Which seat should the release use\?/u))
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
