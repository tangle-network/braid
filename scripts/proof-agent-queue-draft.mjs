import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

test('queue drafts stay masked and credential-shaped text is withheld before sending', async () => {
  const fleet = process.env.BRAID_PROOF_FLEET ?? join(homedir(), '.local/bin/fleet')
  assert.ok(existsSync(fleet), 'install the Fleet attention producer to run this proof')
  const home = await mkdtemp(join(tmpdir(), 'braid-queue-draft-'))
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
    await writeFile(status, 'Outcome: needs owner: Choose the report format\n')
    const view = 'op-proof:console'
    tmux(
      'new-window',
      '-d',
      '-t',
      'op-proof',
      '-n',
      'console',
      process.execPath,
      resolve('dist/bin/braid.js'),
      'agents',
    )
    async function frameWhen(matches) {
      for (let i = 0; i < 150; i++) {
        const frame = tmux('capture-pane', '-p', '-t', view)
        if (matches(frame)) return frame
        await delay(100)
      }
      throw new Error('queue did not reach the expected screen')
    }
    await frameWhen((frame) => frame.includes('Choose the report format'))
    tmux('send-keys', '-t', view, 'a')
    const marker = 'ordinary-draft'
    tmux('send-keys', '-l', '-t', view, marker)
    const draft = await frameWhen((frame) => frame.includes(marker) || frame.includes('••••'))
    assert.ok(!draft.includes(marker), 'a draft must stay out of terminal frames')
    tmux('send-keys', '-t', view, 'Escape')
    tmux('send-keys', '-t', view, 'a')
    // A harmless classification sample; no credential is created or read by this proof.
    tmux('send-keys', '-l', '-t', view, 'password=ordinary-example')
    tmux('send-keys', '-t', view, 'Enter')
    await frameWhen((frame) => frame.includes('Message withheld'))
    tmux('send-keys', '-t', view, 'q')
  } finally {
    if (started) tmux('kill-server')
    await rm(home, { recursive: true, force: true })
  }
})
