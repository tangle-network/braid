import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// The release lock on main must be taken before the candidate and be gone on every way out of
// the driver. A fake `gh` forwards `gh api` to a local rulesets API, so the real module's
// child-process calls, exit hooks and read-back all run.
// In-process MainLock + spawnSync + same-process HTTP server deadlocks the event loop; every
// case that calls take/release therefore runs in a child (async spawn), like the exit-path suite.
const lockModule = new URL('./main-lock.mjs', import.meta.url).href
const REPO = 'tangle-network/braid'
const COMMIT = 'a'.repeat(40)

// The fake has no extension. The release workflow's Node 22.19 runs it as CommonJS, where
// top-level await is a syntax error (release run 46865301090); the gate hosts' Node 24 did not.
const FAKE_GH = `#!/usr/bin/env node
;(async () => {
const args = process.argv.slice(2)
if (args[0] !== 'api') process.exit(2)
const method = args[args.indexOf('-X') + 1]
const path = args[args.indexOf('-X') + 2]
let input = ''
if (args.includes('--input')) for await (const chunk of process.stdin) input += chunk
const response = await fetch(process.env.FAKE_GITHUB_API + '/' + path, {
  method,
  headers: { 'content-type': 'application/json' },
  body: input === '' ? undefined : input,
})
const text = await response.text()
if (!response.ok) {
  process.stderr.write('gh: HTTP ' + response.status + (text ? ' ' + text : '') + '\\n')
  process.exit(1)
}
process.stdout.write(text)
})()
`

const DRIVER = `import { MainLock } from ${JSON.stringify(lockModule)}
const lock = new MainLock({
  gh: process.env.FAKE_GH,
  repo: ${JSON.stringify(REPO)},
  log: (m) => console.log(m),
  statePath: process.env.BRAID_MAIN_LOCK_STATE,
  retryDelaysMs: [0, 0, 0],
  sleep: () => {},
  pid: process.env.LOCK_PID ? Number(process.env.LOCK_PID) : process.pid,
  runId: process.env.LOCK_RUN_ID,
  isAlive: process.env.LOCK_ALIVE === '1' ? () => true : process.env.LOCK_ALIVE === '0' ? () => false : undefined,
  installHooks: process.env.LOCK_HOOKS !== '0',
})
const mode = process.argv[2]
try {
  if (mode !== 'stale-only') lock.take(${JSON.stringify(COMMIT)})
} catch (error) {
  console.log('REFUSED ' + error.message)
  process.exit(2)
}
if (mode !== 'stale-only') console.log('LOCKED')
if (mode === 'success') {
  lock.release()
  process.exit(process.exitCode || 0)
}
if (mode === 'finish') process.exit(1)
if (mode === 'throw') throw new Error('driver failed mid-release')
if (mode === 'sigint') setInterval(() => {}, 1000)
if (mode === 'drop-and-stale') {
  lock.id = undefined
  try {
    const result = lock.releaseStale()
    console.log('STALE ' + JSON.stringify(result))
    process.exit(0)
  } catch (error) {
    console.log('STALE_REFUSED ' + error.message)
    process.exit(3)
  }
}
if (mode === 'stale-only') {
  try {
    const result = lock.releaseStale()
    console.log('STALE ' + JSON.stringify(result))
    process.exit(0)
  } catch (error) {
    console.log('STALE_REFUSED ' + error.message)
    process.exit(3)
  }
}
`

async function withFakeGithub(t, { onDelete } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'braid-main-lock-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const gh = join(root, 'gh')
  await writeFile(gh, FAKE_GH)
  await chmod(gh, 0o755)
  const statePath = join(root, 'main-lock.json')
  const driver = join(root, 'driver.mjs')
  await writeFile(driver, DRIVER)
  const rulesets = new Map()
  const posted = []
  const deletes = []
  let next = 100
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const send = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(value === undefined ? '' : JSON.stringify(value))
    }
    const base = `/repos/${REPO}/rulesets`
    if (request.url === base && request.method === 'GET') return send(200, [...rulesets.values()])
    if (request.url === base && request.method === 'POST') {
      const ruleset = { id: next++, ...JSON.parse(body) }
      posted.push(ruleset)
      rulesets.set(ruleset.id, ruleset)
      return send(201, ruleset)
    }
    const id = Number(request.url.slice(base.length + 1))
    if (!rulesets.has(id) && request.method !== 'DELETE') return send(404, { message: 'Not Found' })
    if (request.method === 'GET') return send(200, rulesets.get(id))
    if (request.method === 'DELETE') {
      deletes.push(id)
      if (onDelete) {
        const verdict = onDelete(id, deletes.length)
        if (verdict?.status && verdict.status >= 400) {
          return send(verdict.status, verdict.body ?? { message: 'API rate limit exceeded' })
        }
      }
      rulesets.delete(id)
      return send(204)
    }
    send(405)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const api = `http://127.0.0.1:${server.address().port}`

  function start(mode, extraEnv = {}) {
    const child = spawn(process.execPath, [driver, mode], {
      env: {
        PATH: process.env.PATH,
        FAKE_GH: gh,
        FAKE_GITHUB_API: api,
        BRAID_MAIN_LOCK_STATE: statePath,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    const exited = new Promise((done) => child.on('close', (code) => done(code)))
    return { child, exited, output: () => output }
  }

  return { root, gh, statePath, rulesets, posted, deletes, api, start }
}

test('the main lock is taken before a release and gone on every exit path', async (t) => {
  const { rulesets, posted, start } = await withFakeGithub(t)

  for (const mode of ['success', 'finish', 'throw', 'sigint']) {
    const run = start(mode)
    if (mode === 'sigint') {
      while (!run.output().includes('LOCKED')) await new Promise((done) => setTimeout(done, 20))
      assert.equal(rulesets.size, 1, 'main was not locked while the release ran')
      run.child.kill('SIGINT')
    }
    await run.exited
    assert.match(run.output(), /main locked by ruleset \d+/, `${mode}: no lock was taken`)
    assert.equal(rulesets.size, 0, `${mode}: main stayed locked:\n${run.output()}`)
    assert.match(run.output(), /main unlocked: ruleset \d+ is gone/, `${mode}: no unlock check`)
  }
  for (const lock of posted) {
    assert.deepEqual(lock.bypass_actors, [])
    assert.deepEqual(lock.conditions.ref_name.include, ['refs/heads/main'])
    assert(lock.rules.some((rule) => rule.type === 'update'))
  }

  rulesets.set(7, { id: 7, name: 'braid-release-lock held-by-another-run' })
  const before = posted.length
  const held = start('success')
  assert.equal(await held.exited, 2)
  assert.match(held.output(), /REFUSED main is already locked by ruleset 7/)
  assert.equal(posted.length, before, 'a second lock was taken while main was held')
  assert.equal(rulesets.size, 1, 'the other release lock was removed')
})

test('GREEN: DELETE refused by quota then accepted unlocks main', async (t) => {
  let refuseFirst = true
  const { rulesets, deletes, start } = await withFakeGithub(t, {
    onDelete: () => {
      if (refuseFirst) {
        refuseFirst = false
        return { status: 403, body: { message: 'API rate limit exceeded' } }
      }
      return { status: 204 }
    },
  })
  const run = start('success', { LOCK_HOOKS: '0' })
  assert.equal(await run.exited, 0)
  assert.equal(rulesets.size, 0)
  assert.ok(
    deletes.length >= 2,
    `expected a refused DELETE then a retry, got ${deletes.length}:\n${run.output()}`,
  )
  assert.match(run.output(), /quota\/rate-limit/)
  assert.match(run.output(), /main unlocked: ruleset \d+ is gone/)
})

test('RED: DELETE refused forever leaves MAIN IS STILL LOCKED', async (t) => {
  const { rulesets, start } = await withFakeGithub(t, {
    onDelete: () => ({ status: 403, body: { message: 'API rate limit exceeded' } }),
  })
  const run = start('success', { LOCK_HOOKS: '0' })
  const code = await run.exited
  assert.equal(rulesets.size, 1, `quota forever must leave the ruleset:\n${run.output()}`)
  assert.match(run.output(), /MAIN LOCK DELETE EXHAUSTED/)
  assert.match(run.output(), /MAIN IS STILL LOCKED by ruleset/)
  assert.equal(code, 1)
})

test('GREEN: release-stale deletes when recorded pid is dead', async (t) => {
  const { rulesets, start } = await withFakeGithub(t)
  const run = start('drop-and-stale', {
    LOCK_HOOKS: '0',
    LOCK_PID: '424242',
    LOCK_RUN_ID: 'run_dead',
    LOCK_ALIVE: '0',
  })
  assert.equal(await run.exited, 0, run.output())
  assert.match(run.output(), /STALE \{"id":\d+,"deleted":true\}/)
  assert.match(run.output(), /release-stale: driver pid 424242 is dead/)
  assert.equal(rulesets.size, 0)
})

test('RED: release-stale refuses when recorded pid is still alive', async (t) => {
  const { rulesets, start } = await withFakeGithub(t)
  const run = start('drop-and-stale', {
    LOCK_HOOKS: '0',
    LOCK_PID: '999001',
    LOCK_RUN_ID: 'run_live',
    LOCK_ALIVE: '1',
  })
  assert.equal(await run.exited, 3, run.output())
  assert.match(
    run.output(),
    /STALE_REFUSED recorded driver pid 999001 is still alive \(run run_live\); refusing to delete ruleset/,
  )
  assert.equal(rulesets.size, 1, 'alive pid must not delete the lock')
})

test('isQuotaError recognizes GitHub core quota refusals', async () => {
  // Dynamic import so this suite still loads against pre-fix main-lock.mjs (true red).
  const mod = await import('./main-lock.mjs')
  assert.equal(
    typeof mod.isQuotaError,
    'function',
    'isQuotaError must be exported (pre-fix src fails this assertion)',
  )
  assert.equal(
    mod.isQuotaError('gh api DELETE … failed: gh: HTTP 403 API rate limit exceeded'),
    true,
  )
  assert.equal(mod.isQuotaError('secondary rate limit'), true)
  assert.equal(mod.isQuotaError('Not Found'), false)
})
