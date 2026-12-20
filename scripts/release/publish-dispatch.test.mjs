import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// Run both workflows' commit checks against a temporary history. npm provenance names the
// publish run's dispatch commit (github.sha), so a publish dispatched at any other main head
// must stop here, before anything is built or published (braid 0.3.17, run 46846002299).
async function confirmStep(workflow, name) {
  const file = new URL(`../../.github/workflows/${workflow}`, import.meta.url)
  const lines = (await readFile(file, 'utf8')).split('\n')
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`)
  assert(start >= 0, `${workflow} has no confirm step`)
  const run = lines.findIndex((line, index) => index > start && line.trim() === 'run: |')
  const indent = lines[run + 1].search(/\S/u)
  const body = []
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== '' && line.search(/\S/u) < indent) break
    body.push(line.slice(indent))
  }
  return body.join('\n')
}

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

// Plumbing only: no commit or checkout hook of the host runs for this fixture history.
function commit(cwd, message, parent) {
  const tree = git(cwd, 'write-tree')
  return git(cwd, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message)
}

test('a publish run is refused unless it was dispatched at the commit it publishes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'braid-publish-dispatch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const origin = join(root, 'origin')
  const checkout = join(root, 'checkout')
  await mkdir(origin)
  await mkdir(checkout)
  git(origin, 'init', '-q', '-b', 'main')
  git(origin, 'config', 'user.email', 'release@test.invalid')
  git(origin, 'config', 'user.name', 'Release test')
  const a = commit(origin, 'A')
  const b = commit(origin, 'B', a)
  const blob = git(origin, 'hash-object', '-w', '--stdin')
  const driver = 'scripts/release/first-turn.mjs'
  git(origin, 'update-index', '--add', '--cacheinfo', '100644', blob, driver)
  const c = commit(origin, 'new scripted driver', b)
  git(origin, 'update-ref', 'refs/heads/main', c)
  git(checkout, 'init', '-q', '-b', 'main')
  git(checkout, 'remote', 'add', 'origin', origin)
  git(checkout, 'fetch', '-q', 'origin', 'main')
  git(checkout, 'update-ref', '--no-deref', 'HEAD', a)

  const script = await confirmStep('release.yml', 'Confirm an exact main commit')
  const protectedStep = await confirmStep(
    'release-live-evidence.yml',
    'Confirm the exact protected main commit',
  )
  const run = (env, body = script) =>
    spawnSync('bash', ['-e', '-c', body], {
      cwd: checkout,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root, REQUESTED_COMMIT: a, ...env },
    })

  const candidate = run({ PUBLISH: 'false', DISPATCH_COMMIT: b })
  assert.equal(
    candidate.status,
    0,
    `an older main commit was refused as a candidate:\n${candidate.stderr}`,
  )

  const stale = run({ PUBLISH: 'false', DISPATCH_COMMIT: c })
  assert.equal(stale.status, 1, 'an older first-turn driver was accepted as a candidate')

  const allowed = run({ DISPATCH_COMMIT: b }, protectedStep)
  assert.equal(allowed.status, 0, allowed.stderr)
  const refused = run({ DISPATCH_COMMIT: c }, protectedStep)
  assert.equal(refused.status, 1, 'the protected workflow admitted an outdated driver')

  const moved = run({ PUBLISH: 'true', DISPATCH_COMMIT: b })
  assert.notEqual(moved.status, 0, 'a publish dispatched at another main head was accepted')
  assert.match(moved.stderr, new RegExp(`publish refused: dispatched at ${b}, not ${a}`))

  const exact = run({ PUBLISH: 'true', DISPATCH_COMMIT: a })
  assert.equal(
    exact.status,
    0,
    `a publish dispatched at its own commit was refused:\n${exact.stderr}`,
  )
})
