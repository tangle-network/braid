import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

// A release mints its own proof keys and leaves none behind. The real driver runs as its own
// process here, from the first argument to its exit hooks. What it reaches outside itself is
// replaced by four programs on its PATH that keep the state a real one would: `tangle-ops` is a
// key store that mints, lists and revokes, `ssh` runs the remote command under a second home
// directory, `beelink-gate` reads the Sandbox key the way the account observation does, and `gh`
// keeps rulesets, workflow runs and the release-live secret. Nothing in the driver is replaced.
const driver = fileURLToPath(new URL('./live-release.mjs', import.meta.url))
const REPO = 'tangle-network/braid'
const COMMIT = 'c0ffee'.padEnd(40, '0')
const ACCOUNT = 'user_0123456789abcdef'

// The stubs have no extension, so every supported Node runs them as CommonJS.
const SHARED = `
const fs = require('node:fs')
const root = process.env.FAKE_ROOT
const args = process.argv.slice(2)
const read = (name) => JSON.parse(fs.readFileSync(root + '/' + name, 'utf8'))
const write = (name, value) => {
  fs.writeFileSync(root + '/' + name + '.tmp' + process.pid, JSON.stringify(value))
  fs.renameSync(root + '/' + name + '.tmp' + process.pid, root + '/' + name)
}
const call = (tool, what) =>
  fs.appendFileSync(root + '/calls.jsonl', JSON.stringify({ tool, ...what }) + '\\n')
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
`

const TANGLE_OPS = `#!/usr/bin/env node
${SHARED}
const crypto = require('node:crypto')
const state = read('platform.json')
const command = args[0]
call('tangle-ops', { command, key: command === 'create-key' ? undefined : args[1] })
if (command === 'create-key') {
  const file = flag('--key-file')
  if (fs.existsSync(file)) process.exit(1)
  const row = {
    id: 'key_' + crypto.randomBytes(8).toString('hex'),
    name: args[1],
    value: 'sk-tan-' + crypto.randomBytes(24).toString('hex'),
    user: flag('--user-id'),
    product: flag('--product'),
    budget_usd: flag('--cap-usd'),
    rpm_limit: flag('--rpm') === undefined ? null : Number(flag('--rpm')),
    allowed_models: state.dropModels
      ? null
      : args.flatMap((arg, index) => (arg === '--model' ? [args[index + 1]] : [])),
    expires_at: flag('--expires-at'),
    revoked_at: null,
  }
  state.keys.push(row)
  write('platform.json', state)
  fs.writeFileSync(file, row.value, { mode: 0o600 })
  console.log(JSON.stringify({ ok: true, keyFile: file, id: row.id, userId: row.user }))
} else if (command === 'list-keys') {
  const keys = state.keys
    .filter((row) => row.user === flag('--user-id') && !row.revoked_at)
    .map(({ value, user, ...row }) => row)
  console.log(JSON.stringify({ userId: flag('--user-id'), keys }))
} else if (command === 'revoke-key') {
  const row = state.keys.find((key) => key.id === args[1] && key.user === flag('--user-id'))
  if (!row || !args.includes('--yes')) {
    console.log(JSON.stringify({ ok: false, outcome: 'refused' }))
    process.exit(1)
  }
  row.revoked_at ??= new Date().toISOString()
  write('platform.json', state)
  console.log(JSON.stringify({ ok: true, outcome: 'revoked', keyId: row.id }))
} else if (command === 'key-lineage') {
  const row = state.keys.find((key) => key.id === args[1])
  if (!row) process.exit(1)
  const lifecycle = { state: row.revoked_at ? 'revoked' : 'active', keyRevokedAt: row.revoked_at }
  console.log(JSON.stringify({ key: { id: row.id, lifecycle } }))
} else process.exit(2)
`

const SSH = `#!/usr/bin/env node
${SHARED}
const { spawnSync } = require('node:child_process')
const home = root + '/beelink'
const command = args.at(-1)
call('ssh', { host: args.at(-2), command })
const listed = /^stat -c '%a %n' (.+)$/.exec(command)
if (listed) {
  // GNU stat's format, answered here so the check also runs where stat is BSD's.
  for (const file of listed[1].split(' ')) {
    const local = file.replace(/^~/, home)
    if (!fs.existsSync(local)) {
      console.error('stat: cannot statx ' + file)
      process.exit(1)
    }
    console.log((fs.statSync(local).mode & 0o777).toString(8) + ' ' + file)
  }
  process.exit(0)
}
const result = spawnSync('bash', ['-c', command], {
  stdio: 'inherit',
  env: { PATH: process.env.PATH, HOME: home },
})
process.exit(result.status ?? 1)
`

const BEELINK_GATE = `#!/usr/bin/env node
${SHARED}
const command = args.slice(args.indexOf('--') + 1)
call('gate-admission', {
  dev: args.includes('--dev'),
  lane: process.env.BEELINK_GATE_LANE ?? null,
  observe: command.includes('observe'),
})
if (!command.includes('observe')) process.exit(0)
const directory = command[command.indexOf('--key-dir') + 1].replace(/^~/, root + '/beelink')
let value = ''
try {
  value = fs.readFileSync(directory + '/sandbox.key', 'utf8').trim()
} catch {}
const row = read('platform.json').keys.find((key) => key.value === value)
const active = Boolean(row) && row.product === 'sandbox' && !row.revoked_at
call('beelink-gate', { observedKey: row?.id ?? null, active })
if (!active) {
  console.log('OBSERVATION_FAILED status=401 AuthError: the key was refused')
  process.exit(2)
}
console.log('SETTLED ids=e3b0c44298fc active=0 live=0 accountLive=0 newestAgeMin=Infinity at=now')
`

const GH = `#!/usr/bin/env node
${SHARED}
;(async () => {
const state = read('github.json')
const save = () => write('github.json', state)
const repo = 'repos/${REPO}'
if (args[0] === 'api' && args[1] === '-X') {
  const [method, path] = [args[2], args[3]]
  call('gh', { api: method + ' ' + path.replace(repo, '') })
  let input = ''
  if (args.includes('--input')) for await (const chunk of process.stdin) input += chunk
  if (path === repo + '/rulesets' && method === 'GET') console.log(JSON.stringify(state.rulesets))
  else if (path === repo + '/rulesets' && method === 'POST') {
    const ruleset = { id: 7000 + state.rulesets.length + state.deleted.length, ...JSON.parse(input) }
    state.rulesets.push(ruleset)
    save()
    console.log(JSON.stringify(ruleset))
  } else {
    const id = Number(path.split('/').at(-1))
    const found = state.rulesets.find((ruleset) => ruleset.id === id)
    if (!found) {
      console.error('gh: HTTP 404')
      process.exit(1)
    }
    if (method === 'GET') console.log(JSON.stringify(found))
    else {
      state.rulesets = state.rulesets.filter((ruleset) => ruleset.id !== id)
      state.deleted.push(id)
      save()
    }
  }
} else if (args[0] === 'api') {
  call('gh', { api: 'GET ' + args[1].replace(repo, '') })
  if (args[1] === repo + '/commits/main') console.log(state.main)
  else if (args[1].startsWith(repo + '/contents/scripts/')) {
    const file = args[1].slice((repo + '/contents/').length).split('?')[0]
    if (!args[1].endsWith('?ref=' + state.main)) process.exit(1)
    console.log(fs.readFileSync(file).toString('base64'))
  } else if (args[1].startsWith(repo + '/compare/')) console.log('identical')
  else if (args[1] === repo) console.log('true')
  else if (args[1].startsWith(repo + '/contents/package.json')) console.log('9.9.9')
  else process.exit(1)
} else if (args[0] === 'secret' && args[1] === 'set') {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  const values = JSON.parse(input)
  const keys = read('platform.json').keys
  const live = (value) => keys.find((key) => key.value === value && !key.revoked_at)?.id ?? null
  // Ids alone, read while the keys are live: what the protected workflow would run on.
  state.secret = {
    name: args[2],
    environment: flag('--env'),
    fields: Object.keys(values).sort(),
    router: live(values.BRAID_TANGLE_API_KEY),
    sandbox: live(values.TANGLE_API_KEY),
  }
  save()
  call('gh', { secret: args[2] })
} else if (args[0] === 'workflow' && args[1] === 'run') {
  const fields = Object.fromEntries(
    args.flatMap((arg, index) => (arg === '-f' ? [args[index + 1].split(/=(.*)/s).slice(0, 2)] : [])),
  )
  const run = { id: 49000000 + state.runs.length, workflow: args[2], fields, createdAt: new Date().toISOString() }
  state.runs.push(run)
  save()
  call('gh', { dispatch: args[2], publish: fields.publish ?? null })
} else if (args[0] === 'run' && args[1] === 'list') {
  const after = /createdAt>"([^"]+)"/.exec(flag('--jq'))[1]
  const run = state.runs.filter((item) => item.workflow === flag('--workflow') && item.createdAt > after).at(-1)
  if (run) console.log(run.id)
} else if (args[0] === 'run' && args[1] === 'view') {
  const run = state.runs.find((item) => String(item.id) === args[2])
  const conclusion = state.conclusions[run.workflow + ' publish=' + (run.fields.publish ?? '')]
  console.log(conclusion === undefined ? 'in_progress ' : 'completed ' + conclusion)
} else process.exit(2)
})()
`

async function world({ conclusions = {}, platform = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'braid-proof-keys-'))
  for (const directory of ['bin', 'operator', 'beelink']) await mkdir(join(root, directory))
  for (const [name, source] of Object.entries({
    'tangle-ops': TANGLE_OPS,
    ssh: SSH,
    'beelink-gate': BEELINK_GATE,
    gh: GH,
  })) {
    await writeFile(join(root, 'bin', name), source)
    await chmod(join(root, 'bin', name), 0o755)
  }
  await writeFile(join(root, 'calls.jsonl'), '')
  await writeFile(join(root, 'platform.json'), JSON.stringify({ keys: [], ...platform }))
  await writeFile(
    join(root, 'github.json'),
    JSON.stringify({
      main: COMMIT,
      rulesets: [],
      deleted: [],
      runs: [],
      secret: null,
      conclusions,
    }),
  )
  const env = {
    HOME: join(root, 'operator'),
    PATH: [join(root, 'bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    FAKE_ROOT: root,
    ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
  }
  const json = async (name) => JSON.parse(await readFile(join(root, name), 'utf8'))
  return {
    root,
    env,
    args: [
      '--commit',
      COMMIT,
      '--host',
      'beelink1',
      '--gh',
      join(root, 'bin', 'gh'),
      '--hours',
      '1',
    ],
    keys: async () => (await json('platform.json')).keys,
    github: () => json('github.json'),
    calls: async () =>
      (await readFile(join(root, 'calls.jsonl'), 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    hostKeyFiles: async () => {
      const top = join(root, 'beelink', '.braid-live-run')
      if (!existsSync(top)) return []
      return (await readdir(top, { recursive: true })).filter((name) => name.endsWith('.key'))
    },
    remove: () => rm(root, { recursive: true, force: true }),
  }
}

/** Starts the driver; `until` resolves once its output matches, so a signal lands mid-run. */
function start(w, args) {
  const child = spawn(process.execPath, [driver, ...args], {
    env: w.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const watchers = new Set()
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output += chunk
      for (const watcher of watchers) watcher()
    })
  const exited = new Promise((resolve) =>
    child.once('close', (code, signal) => resolve({ code, signal, output })),
  )
  const until = (pattern) =>
    new Promise((resolve, reject) => {
      const check = () => {
        if (!pattern.test(output)) return
        watchers.delete(check)
        resolve()
      }
      watchers.add(check)
      check()
      exited.then(() => reject(new Error(`the driver ended before ${pattern}:\n${output}`)))
    })
  return { child, exited, until, output: () => output }
}

/** Every file the operator's machine keeps, and all the driver printed. */
async function everythingKept(w, output) {
  const home = join(w.root, 'operator')
  const names = await readdir(home, { recursive: true, withFileTypes: true })
  const texts = await Promise.all(
    names
      .filter((entry) => entry.isFile())
      .map((entry) => readFile(join(entry.parentPath, entry.name), 'utf8')),
  )
  return [output, ...texts].join('\n')
}

const ALL_PASS = {
  'release.yml publish=false': 'success',
  'release-live-evidence.yml publish=': 'success',
  'release.yml publish=true': 'success',
}

describe('a release driver that is given no keys', { concurrency: true }, () => {
  test('mints its own pair within the limits, runs on it, and revokes both after publishing', {
    timeout: 5 * 60_000,
  }, async (t) => {
    const w = await world({ conclusions: ALL_PASS })
    t.after(w.remove)
    const beforeDriver = Date.now()
    const run = await start(w, [...w.args, '--mint-account', ACCOUNT]).exited
    assert.equal(run.code, 0, run.output)
    assert.match(run.output, /RESULT published /u)

    const keys = await w.keys()
    assert.equal(keys.length, 2, 'the run minted something other than one pair')
    const router = keys.find((key) => key.product === 'router')
    const sandbox = keys.find((key) => key.product === 'sandbox')
    // The driver sets its deadline after spawn and before this first whole-second log timestamp.
    // Use those observations to bound the rounded expiry even when process startup is delayed.
    const firstDriverLog = Date.parse(/^([\dT:.Z-]+) live release for /mu.exec(run.output)?.[1])
    assert.ok(Number.isFinite(firstDriverLog), 'the driver reported its start')
    for (const key of keys) {
      assert.equal(key.user, ACCOUNT, 'a key was minted on another account')
      assert.equal(key.budget_usd, '2')
      // One hour past the one-hour deadline: the backstop for a revoke that never happens.
      const expiry = Date.parse(key.expires_at)
      const lifetime = 2 * 60 * 60_000
      assert.ok(expiry >= beforeDriver + lifetime, 'key expires before the deadline plus one hour')
      assert.ok(expiry <= firstDriverLog + lifetime + 1_000, 'key outlives the requested lifetime')
      assert.ok(key.revoked_at, `${key.name} was left active`)
    }
    assert.equal(router.rpm_limit, 60)
    assert.deepEqual(router.allowed_models, ['tangle/canary-echo'])
    assert.deepEqual(sandbox.allowed_models, ['tangle/canary-echo'])

    // The protected workflow and the account observation both ran on this run's pair.
    const github = await w.github()
    assert.deepEqual(github.secret, {
      name: 'BRAID_SCRIPTED_TANGLE_ENV_JSON',
      environment: 'release-live',
      fields: ['BRAID_TANGLE_API_KEY', 'TANGLE_API_KEY'],
      router: router.id,
      sandbox: sandbox.id,
    })
    const calls = await w.calls()
    // Every release gate this run makes is a release check the gate admits first: never --dev, a
    // :deploy-check lane. A --commit run reaches only the account observation's gates; the candidate
    // and live-run gates (Driver.gate) run in the PR flow and take the same lane from RELEASE_GATE_LANE.
    const admissions = calls.filter((entry) => entry.tool === 'gate-admission')
    assert.ok(
      admissions.some((entry) => entry.observe),
      JSON.stringify(admissions),
    )
    for (const entry of admissions) {
      assert.equal(entry.dev, false, JSON.stringify(entry))
      assert.match(String(entry.lane), /:deploy-check$/u, JSON.stringify(entry))
    }
    const observed = calls.filter((entry) => entry.tool === 'beelink-gate')
    assert.ok(observed.length >= 2, 'the account was not observed')
    for (const entry of observed)
      assert.deepEqual(entry, { ...entry, observedKey: sandbox.id, active: true })

    // Minted before anything is dispatched; revoked only after the publish run ended.
    const index = (match) => calls.findIndex(match)
    const firstDispatch = index((entry) => entry.dispatch)
    const lastDispatch = calls.findLastIndex((entry) => entry.dispatch)
    assert.equal(calls[lastDispatch].publish, 'true')
    assert.ok(
      index((entry) => entry.secret) < firstDispatch,
      'a workflow ran before the secret was set',
    )
    assert.ok(index((entry) => entry.command === 'revoke-key') > lastDispatch)

    assert.deepEqual(await w.hostKeyFiles(), [], 'key files stayed on the host')
    const kept = await everythingKept(w, run.output)
    for (const key of keys) {
      assert.ok(!kept.includes(key.value), `the ${key.product} key value was printed or stored`)
      assert.ok(kept.includes(key.id), `the ${key.product} key id is in no record`)
    }
    assert.equal(github.rulesets.length, 0, 'main stayed locked')
  })

  test('revokes both keys when the candidate fails', { timeout: 3 * 60_000 }, async (t) => {
    const w = await world({ conclusions: { 'release.yml publish=false': 'failure' } })
    t.after(w.remove)
    const run = await start(w, [...w.args, '--mint-account', ACCOUNT]).exited
    assert.equal(run.code, 1, run.output)
    assert.match(run.output, /candidate \d+ for c0ffee0+ ended failure; not published/u)
    const keys = await w.keys()
    assert.equal(keys.length, 2)
    for (const key of keys) assert.ok(key.revoked_at, `${key.name} was left active`)
    assert.deepEqual(await w.hostKeyFiles(), [])
  })

  test('revokes both keys when it is stopped mid-run, and main stayed open meanwhile', {
    timeout: 3 * 60_000,
  }, async (t) => {
    const w = await world()
    t.after(w.remove)
    const run = start(w, [...w.args, '--mint-account', ACCOUNT])
    // The candidate is dispatched and never finishes: the driver is waiting on it.
    await run.until(/actions\/runs\/\d+/u)
    assert.equal((await w.keys()).filter((key) => !key.revoked_at).length, 2)
    run.child.kill('SIGTERM')
    const ended = await run.exited
    assert.equal(ended.code, 130, ended.output)
    const keys = await w.keys()
    assert.equal(keys.length, 2)
    for (const key of keys) assert.ok(key.revoked_at, `${key.name} was left active`)
    assert.deepEqual(await w.hostKeyFiles(), [])
    // Main stays open while the candidate runs; only the publish dispatch locks it (board #11593).
    const calls = await w.calls()
    assert.equal(
      calls.findIndex((entry) => entry.api === 'POST /rulesets'),
      -1,
      'main was locked during the candidate',
    )
    assert.equal((await w.github()).rulesets.length, 0)
  })

  test('a killed driver leaves a ledger, and revoke-stale revokes what it names', {
    timeout: 3 * 60_000,
  }, async (t) => {
    const w = await world()
    t.after(w.remove)
    const run = start(w, [...w.args, '--mint-account', ACCOUNT])
    await run.until(/actions\/runs\/\d+/u)
    run.child.kill('SIGKILL')
    await run.exited
    assert.equal((await w.keys()).filter((key) => !key.revoked_at).length, 2, 'nothing to recover')
    assert.equal((await w.hostKeyFiles()).length, 2)

    const sweep = spawnSync(process.execPath, [driver, 'revoke-stale'], {
      env: w.env,
      encoding: 'utf8',
    })
    assert.equal(sweep.status, 0, `${sweep.stdout}${sweep.stderr}`)
    assert.match(sweep.stdout, /no release run holds an unrevoked proof key/u)
    for (const key of await w.keys()) assert.ok(key.revoked_at, `${key.name} was left active`)
    assert.deepEqual(await w.hostKeyFiles(), [])
  })

  test('refuses a key the Platform minted without its limits, before anything runs', {
    timeout: 60_000,
  }, async (t) => {
    const w = await world({ platform: { dropModels: true } })
    t.after(w.remove)
    const run = await start(w, [...w.args, '--mint-account', ACCOUNT]).exited
    assert.equal(run.code, 1, run.output)
    assert.match(run.output, /does not carry its limits \(models null/u)
    const keys = await w.keys()
    for (const key of keys) assert.ok(key.revoked_at, `${key.name} was left active`)
    const calls = await w.calls()
    assert.equal(calls.filter((entry) => entry.dispatch || entry.secret).length, 0)
    assert.deepEqual(await w.hostKeyFiles(), [])
  })

  test('mints nothing without the release-proof account, and nothing in a dry run', {
    timeout: 60_000,
  }, async (t) => {
    const w = await world()
    t.after(w.remove)
    const inCI = { ...w, env: { ...w.env, CI: '' } }
    const ci = await start(inCI, [...w.args, '--mint-account', ACCOUNT]).exited
    assert.notEqual(ci.code, 0)
    assert.match(ci.output, /CI cannot use connected clients/u)
    assert.deepEqual(await w.calls(), [], 'CI must stop before any account or GitHub access')
    const unnamed = await start(w, w.args).exited
    assert.equal(unnamed.code, 2, unnamed.output)
    assert.match(unnamed.output, /--mint-account/u)
    const dry = await start(w, [...w.args, '--mint-account', ACCOUNT, '--dry-run']).exited
    assert.equal(dry.code, 0, dry.output)
    assert.match(dry.output, /mint this run's Router key and Sandbox key/u)
    assert.deepEqual(await w.keys(), [])
    assert.equal((await w.calls()).filter((entry) => entry.dispatch || entry.secret).length, 0)
  })
})
