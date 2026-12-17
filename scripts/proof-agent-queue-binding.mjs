import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

test('a replacement Fleet decision invalidates the open answer in Braid', async () => {
  const fleet = process.env.BRAID_PROOF_FLEET ?? join(homedir(), '.local/bin/fleet')
  assert.ok(existsSync(fleet), 'install the Fleet attention producer to run this proof')
  const home = await mkdtemp(join(tmpdir(), 'braid-fleet-binding-'))
  const bin = join(home, 'bin')
  const state = join(home, 'fleet')
  const env = {
    HOME: home,
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    FLEET_STATE: state,
    TMUX_TMPDIR: home,
    XDG_RUNTIME_DIR: home,
  }
  const tmux = (...args) =>
    execFileSync('tmux', args, {
      env,
      cwd: home,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  const target = 'op-proof:decision'
  const run = 'run_' + randomUUID().replaceAll('-', '')
  const status = join(state, 'status', 'op-proof--decision.md')
  let started = false
  try {
    await Promise.all(
      [bin, join(state, 'runs'), dirname(status)].map((p) => mkdir(p, { recursive: true })),
    )
    await symlink(fleet, join(bin, 'fleet'))
    const pane = tmux(
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-P',
      '-F',
      '#{pane_id}',
      '-s',
      'op-proof',
      '-n',
      'decision',
      '/bin/sh',
    )
    started = true
    tmux('set-option', '-w', '-t', target, '@fleet_run', run)
    tmux('set-option', '-w', '-t', target, '@fleet_harness', 'claude')
    await writeFile(
      join(state, 'runs', run + '.json'),
      JSON.stringify({
        run,
        project: 'decision',
        pane,
        session: 'op-proof',
        window: 'decision',
        dir: home,
        started: '2026-01-01T00:00:00Z',
        harness: 'claude',
        status_file: status,
      }),
    )
    const cli = resolve('dist/bin/braid.js')
    async function snapshot(question) {
      await writeFile(status, 'Outcome: needs owner: ' + question + '\n')
      const result = execFileSync(process.execPath, [cli, 'agents', '--json'], {
        env,
        cwd: home,
        encoding: 'utf8',
        timeout: 30_000,
      })
      const queue = JSON.parse(result)
      const row = queue.rows.find((r) => r.source === 'fleet-lane' && r.title === target)
      assert.ok(row?.summary.includes(question), 'Fleet fixture must expose the current question')
      return row
    }
    const first = await snapshot('Choose the report format')
    const second = await snapshot('Choose the report date')
    assert.equal(first.id, second.id)
    assert.notEqual(first.binding, second.binding, 'the replacement decision needs a new binding')
    const consolePane = tmux(
      'new-window',
      '-d',
      '-P',
      '-F',
      '#{pane_id}',
      '-t',
      'op-proof',
      '-n',
      'console',
      process.execPath,
      cli,
      'agents',
    )
    const waitForScreen = async (text) => {
      const until = Date.now() + 20_000
      while (Date.now() < until) {
        if (tmux('capture-pane', '-p', '-t', consolePane).includes(text)) return
        await delay(50)
      }
      assert.fail('Braid did not show ' + text)
    }
    await waitForScreen('Choose the report date')
    tmux('send-keys', '-t', consolePane, 'a')
    await waitForScreen('Plain message only')
    tmux('send-keys', '-t', consolePane, '-l', 'Use the documented date')
    await writeFile(status, 'Outcome: needs owner: Choose the report audience\n')
    tmux('send-keys', '-t', consolePane, 'Enter')
    await waitForScreen('This action is no longer available')
  } finally {
    if (started) tmux('kill-server')
    await rm(home, { recursive: true, force: true })
  }
})
