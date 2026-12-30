#!/usr/bin/env node
// One-command Braid live release, run from the operator machine:
//
//   node scripts/release/live-release.mjs --pr <n> [--runs 1] [--merge-only] [--host beelink1] [--gh gh-drew] [--dry-run]
//   node scripts/release/live-release.mjs --commit <main-sha> [--candidate-run <id> | --evidence-run <id>] [--host beelink1] [--gh gh-drew] [--dry-run]
//   node scripts/release/live-release.mjs revoke-stale [--tangle-ops tangle-ops]
//
// A run that names no keys mints its own: one Router key and one Sandbox key on the release-proof
// account (--mint-account <user id>, or BRAID_RELEASE_PROOF_ACCOUNT), with the limits in
// live-config.mjs and an expiry one hour past the run's deadline. It installs them in a folder of
// their own on the Beelink and as the release-live secret, and revokes both when the run ends,
// whether it passes, fails or is stopped (proof-keys.mjs). --keys-from <dir> installs a pair
// minted by hand instead, and --key-dir <dir> alone uses the pair already on the Beelink.
//
// With --pr: full code gate at the PR head on the pinned Beelink; it blocks the merge, and so does the
// fresh-workspace first-run check on the packed tarball, which GitHub runs (first-run.yml). Then --runs
// LIVE-07 runs (default 1), each started only once the shared Sandbox account has settled. They are
// advisory: their result goes to the PR as a comment and never stops the merge (owner, 2026-12-14; the
// post-merge protected evidence is unchanged). With an unchanged head and no unread human review, the PR
// is merged with --match-head-commit. Then, for the merge
// commit (or --commit): Release candidate (publish=false), Release Live Evidence (retried once), then
// lock main (a no-bypass ruleset, released at the publish dispatch and on any exit) and Release
// publish=true at its head. Main stays open until then; a head that moved only outside the package
// publishes on the commit's evidence, and any other move stops the release for a rerun there.
// --evidence-run <id> publishes on live evidence that already passed for --commit: no keys, no live run.
// --merge-only runs only the package gate. It needs no release account or credentials.
// --dry-run prints the plan and the read-only preflight (credential files, account state, lock) only.
//
// Two subcommands run on the Beelink and are started by the driver, not by hand:
//   observe          one account observation using the installed Sandbox SDK; exit 0 when settled
//   live-run <n>     one live-tangle run in a beelink-gate checkout; exit 0 only when the LIVE-07 row passed
// Credential values are read from owner-only files in --key-dir on the Beelink and never printed.
// With --keys-from, the operator's own router.key and sandbox.key replace those files and the
// release-live secret first. revoke-stale revokes the keys of a run whose driver was killed
// before it could; every minting run does the same before it mints.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyScriptedKey } from '../live-required/model-defaults.mjs'
import { refuseConnectedCI } from './connected-usage.mjs'
import {
  RELEASE_CREDENTIALS,
  RELEASE_LIVE_CONFIG,
  releaseCredentialsJson,
  releaseEnvironment,
} from './live-config.mjs'
import { MainLock } from './main-lock.mjs'
import { ProofKeys } from './proof-keys.mjs'

const REPO = 'tangle-network/braid'
const REPO_URL = `git@github.com:${REPO}.git`
const CODE_GATE = [
  'set -e',
  'pnpm run format:check',
  'pnpm run lint',
  'pnpm run typecheck',
  'pnpm run boundaries',
  'for f in scripts/live-required/*.mjs; do F="$PWD/$f" node --input-type=module -e "await import(process.env.F)" >/dev/null; done',
  'echo live-required-imports-OK',
  'pnpm test',
  'pnpm run test:property',
].join('; ')
// Release routes come only from the checked-in configuration.
function refuseProviderOverride(environment) {
  for (const [name, value] of Object.entries(RELEASE_LIVE_CONFIG)) {
    if (environment[name] !== undefined && environment[name] !== value)
      throw new Error(`${name} cannot override a scripted release`)
  }
  if (environment.BRAID_TANGLE_SANDBOX_MODEL_CREDENTIALS !== undefined)
    throw new Error('Release proofs do not accept stored model credentials')
}

const KEY_FILES = { router: 'router.key', sandbox: 'sandbox.key' }
const MINUTE = 60_000
const SETTLED_AGE_MINUTES = 10
const FOREIGN_RECENT_MINUTES = 60
const KEY_EXPIRY_WARN_HOURS = 48
/** Braid live proofs stamp `metadata.owner === 'braid'` on boxes they create. */
const BRAID_RELEASE_OWNER = 'braid'
const REPORT_LINE =
  /^(live-run |live-tangle rc=|ROW |RESULT |SOAK |WAIT |EVIDENCE |PROOF_EVIDENCE |ATTEMPT |PERMISSION |LIVE-07 |build failed)|beelink-gate receipt|beelink-gate: .*(TEMPFAIL|unavailable|hold limit)/

/** EVIDENCE measurements are kept whole, ahead of the sliced REPORT_LINE excerpt. */
export function linesForReport(text) {
  const lines = String(text).split('\n')
  const evidence = lines.filter((line) => line.startsWith('EVIDENCE '))
  const reported = lines.filter((line) => REPORT_LINE.test(line) && !line.startsWith('EVIDENCE '))
  return [...evidence, ...reported]
}

/** Creating API-key id when the list payload (typed or raw) exposes one. */
export function creatingKeyId(box) {
  if (!box || typeof box !== 'object') return undefined
  for (const key of ['apiKeyId', 'api_key_id', 'createdByApiKeyId', 'created_by_api_key_id']) {
    const value = box[key]
    if (typeof value === 'string' && value) return value
  }
  const metadata = box.metadata
  if (metadata && typeof metadata === 'object') {
    for (const key of [
      'apiKeyId',
      'api_key_id',
      'createdByApiKeyId',
      'created_by_api_key_id',
      'tangle.fleet.key_id',
    ]) {
      const value = metadata[key]
      if (typeof value === 'string' && value) return value
    }
  }
  return undefined
}

/** True when the box carries Braid's release/proof ownership label. */
export function isBraidReleaseBox(box) {
  const owner = box?.metadata?.owner
  return owner === BRAID_RELEASE_OWNER
}

/**
 * Boxes that count toward settle for this release key.
 * Prefer creating-key attribution when any live box exposes it; otherwise keep only
 * Braid-labeled boxes so Deploy Platform / hosted-seat noise does not block settle.
 */
export function selectSettleBoxes(boxes, { apiKeyId } = {}) {
  const list = Array.isArray(boxes) ? boxes : []
  if (apiKeyId && list.some((box) => creatingKeyId(box) !== undefined))
    return list.filter((box) => creatingKeyId(box) === apiKeyId)
  return list.filter(isBraidReleaseBox)
}

/**
 * Boxes another holder created on the release-proof account within the last hour. LIVE-07
 * counts the whole account's active Sandboxes, so any of them starting or stopping during live
 * evidence fails the release (0.3.30, 2026-12-15: a lane's Terminal-Bench boxes on the same
 * account). Older foreign boxes are standing ones that do not move the count. A box with no
 * readable creation time counts as recent.
 */
export function recentForeignBoxes(
  boxes,
  ownIds,
  { now = Date.now(), withinMinutes = FOREIGN_RECENT_MINUTES } = {},
) {
  // new Date(null) is the epoch, so a missing time must not reach it: NaN keeps the box recent.
  const created = (box) => (box.createdAt ? new Date(box.createdAt).getTime() : Number.NaN)
  return (Array.isArray(boxes) ? boxes : []).filter(
    (box) => !ownIds.has(box.id) && !(now - created(box) >= withinMinutes * MINUTE),
  )
}

/**
 * The account observation's verdict: this release's own boxes have settled and no other holder
 * has started a box in the last hour.
 */
export function accountSettle(boxes, { apiKeyId, now = Date.now() } = {}) {
  const live = selectSettleBoxes(boxes, { apiKeyId })
  const own = settleFromBoxes(live, { now })
  const foreign = recentForeignBoxes(boxes, new Set(live.map((box) => box.id)), { now })
  const foreignKeys =
    [...new Set(foreign.map((box) => creatingKeyId(box) ?? 'unattributed'))].sort().join(',') ||
    'none'
  return {
    settled: own.settled && foreign.length === 0,
    live,
    foreign,
    foreignKeys,
    newestAgeMin: own.newestAgeMin,
  }
}

/** Settle decision used by observe(); exported for red/green unit tests. */
export function settleFromBoxes(
  boxes,
  { now = Date.now(), settledAgeMinutes = SETTLED_AGE_MINUTES } = {},
) {
  const live = Array.isArray(boxes) ? boxes : []
  const created = (box) => new Date(box.createdAt).getTime()
  const newest = Math.max(0, ...live.map(created))
  const ageMin = newest === 0 ? Number.POSITIVE_INFINITY : (now - newest) / MINUTE
  return {
    settled: ageMin >= settledAgeMinutes,
    live: live.length,
    newestAgeMin: ageMin,
  }
}

/** Warn when a key's expiresAt is missing soon or already past. */
export function keyExpiryWarning(
  expiresAt,
  { now = Date.now(), withinHours = KEY_EXPIRY_WARN_HOURS } = {},
) {
  if (expiresAt === undefined || expiresAt === null || expiresAt === '') return undefined
  const exp = new Date(expiresAt).getTime()
  if (!Number.isFinite(exp)) return undefined
  const hours = (exp - now) / 3_600_000
  const when = new Date(exp).toISOString().replace(/\.\d{3}Z$/, 'Z')
  if (hours < 0) return `key expired ${(-hours).toFixed(1)} h ago (${when})`
  if (hours <= withinHours) return `key expires in ${hours.toFixed(1)} h (${when})`
  return undefined
}

// Merges a release lets through while it runs. release.yml still refuses the publish unless the
// package is the evidenced one byte for byte; this only spares a publish run that cannot pass.
const OUTSIDE_PACKAGE = /^(?:test|docs|scripts)\//u
const BUILD_INPUTS = /^scripts\/(?:build-|bundle-inputs\.mjs$|clean\.mjs$)/u
// GitHub's compare API lists at most 300 files.
const COMPARE_FILE_LIMIT = 300

/**
 * Whether main, merged past the released commit during the release, can publish on that
 * commit's live evidence: { files } when every change is a test, doc or script, else { stop }.
 */
export function movedMainPublish({ status, files }) {
  if (status !== 'ahead') return { stop: `and does not descend from it (compare ${status})` }
  if (files.length >= COMPARE_FILE_LIMIT) return { stop: `by ${files.length} or more files` }
  const inside = files.filter((file) => !OUTSIDE_PACKAGE.test(file) || BUILD_INPUTS.test(file))
  if (inside.length > 0) return { stop: `with package changes (${inside.slice(0, 5).join(', ')})` }
  return { files: files.length }
}

/** Optional mint sidecars: router.expiresAt / sandbox.expiresAt / expiresAt.json. */
export function readKeyExpirySidecars(dir) {
  const root = home(dir)
  const out = {}
  for (const role of Object.keys(KEY_FILES)) {
    for (const name of [`${role}.expiresAt`, `${KEY_FILES[role]}.expiresAt`]) {
      const file = path.join(root, name)
      if (!fs.existsSync(file)) continue
      const text = fs.readFileSync(file, 'utf8').trim()
      if (text) out[role] = text
      break
    }
  }
  const shared = path.join(root, 'expiresAt.json')
  if (fs.existsSync(shared)) {
    try {
      const json = JSON.parse(fs.readFileSync(shared, 'utf8'))
      for (const role of Object.keys(KEY_FILES)) {
        if (out[role] === undefined && json?.[role]) out[role] = String(json[role])
      }
    } catch {
      // ignore malformed sidecar
    }
  }
  return out
}

const redact = (text) => String(text).replace(/(sk|tan|tg)[-_][A-Za-z0-9_-]{12,}/g, '<redacted>')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z')
const home = (p) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p)
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function parseArgs(argv) {
  const o = {
    // Advisory pre-merge LIVE-07 runs; GitHub's first-run check is the blocking pre-merge user check.
    runs: 1,
    host: 'beelink1',
    gh: 'gh',
    keyDir: '~/.braid-live',
    hours: 10,
    dryRun: false,
    mergeOnly: false,
    tangleOps: 'tangle-ops',
    mintAccount: process.env.BRAID_RELEASE_PROOF_ACCOUNT,
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const value = () => argv[++i] ?? fail(`${flag} needs a value`)
    if (flag === '--pr') o.pr = Number(value())
    else if (flag === '--commit') o.commit = value()
    else if (flag === '--candidate-run') o.candidateRun = value()
    else if (flag === '--evidence-run') o.evidenceRun = value()
    else if (flag === '--runs') o.runs = Number(value())
    else if (flag === '--host') o.host = value()
    else if (flag === '--ssh') o.ssh = value()
    else if (flag === '--gh') o.gh = value()
    else if (flag === '--key-dir') {
      o.keyDir = value()
      o.keyDirGiven = true
    } else if (flag === '--keys-from') o.keysFrom = value()
    else if (flag === '--mint-account') o.mintAccount = value()
    else if (flag === '--tangle-ops') o.tangleOps = value()
    else if (flag === '--hours') o.hours = Number(value())
    else if (flag === '--dry-run') o.dryRun = true
    else if (flag === '--merge-only') o.mergeOnly = true
    else fail(`unknown option ${flag}`)
  }
  if (o.pr !== undefined && o.commit !== undefined) fail('pass --pr or --commit, not both')
  if (o.mergeOnly && o.pr === undefined) fail('--merge-only needs --pr')
  if (o.candidateRun !== undefined && (o.commit === undefined || !/^\d+$/.test(o.candidateRun)))
    fail('--candidate-run needs a run ID, with --commit')
  if (o.evidenceRun !== undefined && (o.commit === undefined || !/^\d+$/.test(o.evidenceRun)))
    fail('--evidence-run needs a run ID, with --commit')
  if (o.commit !== undefined && !/^[0-9a-f]{40}$/.test(o.commit)) fail('--commit needs a full SHA')
  o.ssh ??= `${o.host}-wsl`
  // Keys handed over or already placed are used as they are; any other run mints its own. A publish on passed
  // live evidence runs nothing live and needs none.
  o.mint = o.keysFrom === undefined && !o.keyDirGiven && o.evidenceRun === undefined
  return o
}

function fail(message) {
  console.error(`live-release: ${message}`)
  process.exit(2)
}

// Runs a command; streams redacted output to `log` (and stdout when `echo`), returns { code, out }.
/**
 * The release's gates run as release checks, which beelink-gate admits before development gates
 * (`check_first_gate`: a lane ending in `:deploy-check`, never a `--dev` gate). As `--dev` gates,
 * the 0.3.29 release's account observation waited 90 min behind development gates on a loaded
 * beelink1 (2026-12-15) and never started. Two lanes, so neither supersedes the other.
 */
const RELEASE_GATE_LANE = 'braid-release:deploy-check'
const RELEASE_OBSERVE_LANE = 'braid-release-observe:deploy-check'

function run(cmd, args, { input, log, echo = false, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
    })
    let out = ''
    let stdout = ''
    const take = (chunk) => {
      const text = redact(chunk)
      out += text
      if (log) fs.appendFileSync(log, text)
      if (echo) process.stdout.write(text)
    }
    child.stdout.on('data', (chunk) => {
      stdout += redact(chunk)
      take(chunk)
    })
    child.stderr.on('data', take)
    child.on('error', (error) => take(`${cmd}: ${error.message}\n`))
    child.on('close', (code) => resolve({ code: code ?? 1, out, stdout }))
    if (input !== undefined) {
      // A child that exits before reading its input closes the pipe (EPIPE); its exit code reports
      // the outcome, so the write error must not crash the driver.
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    }
  })
}

// ---------------------------------------------------------------------------------------------------------
// Beelink side.

async function readSandboxKeyExpiresAt(client, apiKeyId) {
  if (!apiKeyId || typeof client.platformFetch !== 'function') return undefined
  try {
    const response = await client.platformFetch(`/v1/keys/${encodeURIComponent(apiKeyId)}`)
    const body = await response.text()
    if (!response.ok) return undefined
    const data = JSON.parse(body)?.data ?? JSON.parse(body)
    return data?.expiresAt ?? data?.expires_at
  } catch {
    return undefined
  }
}

async function observe(keyDir) {
  const { createHash } = await import('node:crypto')
  const { Sandbox } = await import('@tangle-network/sandbox')
  const dir = home(keyDir)
  const apiKey = fs.readFileSync(path.join(dir, KEY_FILES.sandbox), 'utf8').trim()
  const client = new Sandbox({ baseUrl: RELEASE_LIVE_CONFIG.BRAID_TANGLE_SANDBOX_ENDPOINT, apiKey })
  let listed
  let apiKeyId
  try {
    const identity = await client.getIdentity().catch(() => undefined)
    apiKeyId = identity?.apiKeyId ?? undefined
    listed = await client.list({ status: ['pending', 'provisioning', 'running'] })
  } catch (error) {
    // One line the driver can read: an expired or revoked key is status 401.
    const status = error?.status ?? error?.statusCode ?? error?.code ?? 'unknown'
    console.log(
      `OBSERVATION_FAILED status=${status} ${error?.name ?? 'Error'}: ${redact(error?.message)}`,
    )
    process.exit(2)
  }
  const accountLive = listed.length
  const {
    settled,
    live,
    foreign,
    foreignKeys,
    newestAgeMin: ageMin,
  } = accountSettle(
    listed.map((box) => (typeof box?.toJSON === 'function' ? box.toJSON() : box)),
    { apiKeyId },
  )
  const ids = createHash('sha256')
    .update(
      live
        .map((box) => box.id)
        .sort()
        .join(','),
    )
    .digest('hex')
    .slice(0, 12)
  const usage = await client.usage()
  const sidecars = readKeyExpirySidecars(dir)
  const sandboxExpiresAt = sidecars.sandbox ?? (await readSandboxKeyExpiresAt(client, apiKeyId))
  for (const [role, expiresAt] of [
    ['sandbox', sandboxExpiresAt],
    ['router', sidecars.router],
  ]) {
    const warning = keyExpiryWarning(expiresAt)
    if (warning) console.log(`KEY_WARN ${role}: ${warning}`)
  }
  console.log(
    `${settled ? 'SETTLED' : 'BUSY'} ids=${ids} active=${usage.activeSandboxes} live=${live.length} accountLive=${accountLive} foreign=${foreign.length} foreignKeys=${foreignKeys} newestAgeMin=${ageMin.toFixed(1)} at=${now()}`,
  )
  process.exit(settled ? 0 : 1)
}

function summarize(logFile, receiptsFile, evidenceDir, since) {
  const line = (tag, value, max = 1200) =>
    console.log(`${tag} ${redact(value).replace(/\s+/g, ' ').slice(0, max)}`)
  for (const flow of readJson(receiptsFile)?.flows ?? [])
    line('ROW', `${flow.row} ${flow.status}${flow.reason ? `: ${flow.reason}` : ''}`, 900)
  const text = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : ''
  for (const entry of text.split('\n')) {
    if (entry.startsWith('BRAID_RELEASE_RESULT_JSON=')) line('RESULT', entry.slice(26), 1500)
    if (entry.startsWith('PROOF_EVIDENCE ')) line('PROOF_EVIDENCE', entry.slice(15), 200_000)
    if (entry.startsWith('BRAID_SANDBOX_SOAK_DIAGNOSTIC_JSON=')) line('SOAK', entry.slice(35), 2500)
    if (/Waiting .* usage period/.test(entry)) line('WAIT', entry, 300)
  }
  const files = fs.existsSync(evidenceDir) ? fs.readdirSync(evidenceDir) : []
  for (const name of files.filter((f) => f.endsWith('.json')).sort()) {
    const file = path.join(evidenceDir, name)
    if (fs.statSync(file).mtimeMs < since) continue
    const r = readJson(file)
    if (r === undefined) {
      line('EVIDENCE', `${name} unreadable`)
      continue
    }
    const failed = Object.entries(r.phases ?? {})
      .filter(([, p]) => p?.status === 'failed')
      .map(([k, p]) => `${k}: ${p.error ?? ''}`)
    const failure = r.failure?.message ?? r.error ?? r.failure
    line(
      'EVIDENCE',
      `${name} status=${r.status}${failed.length ? ` failedPhases=${failed.join(' | ')}` : ''}${failure ? ` failure=${typeof failure === 'string' ? failure : JSON.stringify(failure)}` : ''}`,
      900,
    )
    for (const attempt of r.attempts ?? []) {
      const message = attempt?.proof?.failure?.message
      if (message)
        line(
          'ATTEMPT',
          `${name} #${attempt.index} ${attempt.status ?? attempt?.proof?.status}: ${message}`,
          900,
        )
    }
    for (const receipt of r.terminal?.permissions ?? [])
      line('PERMISSION', `${name} ${JSON.stringify(receipt)}`, 500)
  }
}

// LIVE-07 passed when its receipt row passed (receipts exist only when every row passed), or when the run's
// failure reason does not name the Tangle sandbox proof and this run wrote a passed multirun evidence file.
function live07Verdict(logFile, receiptsFile, evidenceDir, since) {
  const flow = readJson(receiptsFile)?.flows?.find((candidate) => candidate.row === 'LIVE-07')
  if (flow?.status === 'passed') return 'LIVE-07 passed (receipt row)'
  const multirun = (fs.existsSync(evidenceDir) ? fs.readdirSync(evidenceDir) : [])
    .filter((name) => /^tangle-sandbox-braid-multirun-production-.*\.json$/.test(name))
    .map((name) => path.join(evidenceDir, name))
    .filter((file) => fs.statSync(file).mtimeMs >= since)
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
  if (multirun === undefined) return undefined
  const resultLine = fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((entry) => entry.startsWith('BRAID_RELEASE_RESULT_JSON='))
    .at(-1)
  let result
  try {
    result = JSON.parse(resultLine.slice(26))
  } catch {
    return undefined
  }
  if (result.status === 'passed') return 'LIVE-07 passed (run passed)'
  const sandboxFailed = String(result.reason ?? '').includes('Tangle sandbox failed')
  if (!sandboxFailed && readJson(multirun)?.status === 'passed')
    return 'LIVE-07 passed (row; another row failed, see RESULT)'
  return undefined
}

async function liveRun(n, keyDir) {
  const dir = home(keyDir)
  const head = await run('git', ['rev-parse', 'HEAD'])
  console.log(`live-run run=${n} sha=${head.out.trim()} start=${now()}`)
  const build = await run('pnpm', ['run', 'build'])
  if (build.code !== 0) {
    console.log(`build failed\n${build.out.split('\n').slice(-20).join('\n')}`)
    process.exit(1)
  }
  const receipts = path.join(os.tmpdir(), `braid-live-release-receipts-${n}.json`)
  const logFile = path.join(os.tmpdir(), `braid-live-release-${n}.log`)
  fs.rmSync(receipts, { force: true })
  const key = (name) => fs.readFileSync(path.join(dir, name), 'utf8').trim()
  refuseProviderOverride(process.env)
  const env = releaseEnvironment(process.env, {
    [RELEASE_CREDENTIALS.router]: key(KEY_FILES.router),
    [RELEASE_CREDENTIALS.sandbox]: key(KEY_FILES.sandbox),
    BRAID_LIVE_TANGLE_RECEIPTS: receipts,
  })
  const start = Date.now()
  const code = await new Promise((resolve) => {
    const out = fs.openSync(logFile, 'w')
    const child = spawn('node', ['scripts/live-required.mjs', 'live-tangle'], {
      env,
      stdio: ['ignore', out, out],
    })
    child.on('close', (c) => resolve(c ?? 1))
  })
  console.log(
    `live-tangle rc=${code} seconds=${Math.round((Date.now() - start) / 1000)} end=${now()}`,
  )
  const evidenceDir = 'artifacts/verification/live'
  summarize(logFile, receipts, evidenceDir, start)
  // Keep the raw log and receipts beside the keys (owner-only) for later reading.
  for (const [from, to] of [
    [logFile, `live-release-${n}.log`],
    [receipts, `live-release-receipts-${n}.json`],
  ]) {
    if (!fs.existsSync(from)) continue
    fs.copyFileSync(from, path.join(dir, to))
    fs.chmodSync(path.join(dir, to), 0o600)
  }
  const verdict = live07Verdict(logFile, receipts, evidenceDir, start)
  console.log(verdict ?? 'LIVE-07 failed')
  process.exit(verdict ? 0 : 1)
}

// ---------------------------------------------------------------------------------------------------------
// Operator side.

class Driver {
  constructor(o) {
    this.o = o
    this.deadline = Date.now() + o.hours * 60 * MINUTE
    this.t0 = now()
  }

  log(message) {
    const entry = `${now()} ${message}`
    console.log(entry)
    if (this.dir) fs.appendFileSync(path.join(this.dir, 'progress.txt'), `${entry}\n`)
  }

  finish(message, code = 1) {
    const entry = `RESULT ${message} (${now()})`
    this.log(entry)
    if (this.dir) fs.writeFileSync(path.join(this.dir, 'result.txt'), `${entry}\n`)
    process.exit(code)
  }

  async gh(args) {
    let r = await run(this.o.gh, args)
    // A call GitHub's shared hourly allowance refuses never ran, and the allowance returns within the hour. On 24 Dec 2026
    // one refused read ended a release whose live evidence had just started, and revoked the keys that run was using.
    for (
      let waited = 0;
      r.code !== 0 && waited < 75 && /refusing a read|API rate limit exceeded/.test(r.out);
      waited += 5
    ) {
      this.log(
        `GitHub's shared allowance refused ${args.slice(0, 2).join(' ')}; asking again in 5 min`,
      )
      await sleep(5 * MINUTE)
      r = await run(this.o.gh, args)
    }
    if (r.code !== 0)
      throw new Error(
        `${this.o.gh} ${args.slice(0, 3).join(' ')} failed: ${r.out.trim().slice(0, 300)}`,
      )
    // The value is stdout alone: a wrapper or extension may note what it ran on stderr,
    // and a commit id read with that note would fail every gate it names.
    return r.stdout.trim()
  }

  gate(sha, command, log) {
    const { host } = this.o
    return run(
      'beelink-gate',
      ['--pin-host', '--retry', '60', '--summary', host, REPO_URL, sha, '--', ...command],
      { log, env: { BEELINK_GATE_LANE: RELEASE_GATE_LANE } },
    )
  }

  async observe() {
    // A PR can be unreviewed at preflight. Read the account with one trusted main revision
    // and its own locked SDK for this entire release, including after the candidate gate exits.
    this.observerSha ??= await this.gh(['api', `repos/${REPO}/commits/main`, '--jq', '.sha'])
    const result = await run(
      'beelink-gate',
      [
        '--pin-host',
        '--retry',
        '15',
        this.o.host,
        REPO_URL,
        this.observerSha,
        '--',
        'node',
        'scripts/release/live-release.mjs',
        'observe',
        '--key-dir',
        this.o.keyDir,
      ],
      { env: { BEELINK_GATE_LANE: RELEASE_OBSERVE_LANE } },
    )
    const lines = result.out.trim().split('\n')
    // A minted key expires an hour after this run's deadline by design.
    const warns = this.proofKeys ? [] : lines.filter((line) => line.startsWith('KEY_WARN '))
    const observed = lines.findLast((line) => /^(?:SETTLED|BUSY) ids=/.test(line))
    if (observed && result.code === (observed.startsWith('SETTLED') ? 0 : 1))
      return [observed, ...warns].join('\n')
    const reason =
      lines.find((line) => line.startsWith('OBSERVATION_FAILED ')) ??
      lines.find((line) => /^(?:Error|TypeError|Error \[)|^beelink-gate: .*unavailable/i.test(line))
    return `account observation failed (exit ${result.code}): ${reason ?? lines.at(-1)}`
  }

  settleLine(obs) {
    return String(obs)
      .split('\n')
      .find((line) => /^(?:SETTLED|BUSY) /.test(line))
  }

  async waitSettled() {
    const key = (obs) => {
      const line = this.settleLine(obs) ?? obs
      return line.replace(/.*ids=(\S+) active=(\S+).*/, '$1 $2')
    }
    while (Date.now() < this.deadline) {
      const a = await this.observe()
      this.lastObservation = this.settleLine(a) ?? a
      this.log(`observe ${a}`)
      const settled = this.settleLine(a)?.startsWith('SETTLED')
      // An empty account has nothing that can still change. Each read waits about 8 min for a turn on the host.
      if (settled && /\bactive=0 live=0 accountLive=0 foreign=0\b/.test(a)) return a
      // Another holder's boxes take minutes to go: read again in 5 min, not every 30 s.
      const foreign = /\bforeign=[1-9]/.test(a)
      await sleep(foreign || (settled && !/\blive=0\b/.test(a)) ? 5 * MINUTE : 30_000)
      if (!settled) continue
      const b = await this.observe()
      this.log(`observe ${b}`)
      if (this.settleLine(b)?.startsWith('SETTLED') && key(a) === key(b)) return b
    }
    return undefined
  }

  async unreadReviews(pr) {
    const me = await this.gh(['api', 'user', '--jq', '.login'])
    const human = `select(.user.login!="${me}" and .user.type!="Bot" and ((.body // "")|test("Auto-approved PR")|not))`
    const count = (endpoint, filter) =>
      this.gh(['api', endpoint, '--paginate', '--jq', `[.[]|${filter}]|length`])
    const counts = [
      await count(`repos/${REPO}/issues/${pr}/comments?since=${this.t0}`, human),
      await count(
        `repos/${REPO}/pulls/${pr}/reviews`,
        `select(.submitted_at>"${this.t0}")|${human}`,
      ),
      await count(`repos/${REPO}/pulls/${pr}/comments?since=${this.t0}`, human),
    ]
    return counts.reduce(
      (sum, value) =>
        sum +
        value
          .split('\n')
          .map(Number)
          .reduce((a, b) => a + b, 0),
      0,
    )
  }

  async comment(pr, name, body) {
    const file = path.join(this.dir, name)
    fs.writeFileSync(file, body)
    if (!this.o.dryRun)
      await this.gh(['pr', 'comment', String(pr), '-R', REPO, '--body-file', file])
  }

  async waitRun(id) {
    while (Date.now() < this.deadline) {
      const s = await this.gh([
        'run',
        'view',
        String(id),
        '-R',
        REPO,
        '--json',
        'status,conclusion',
        '--jq',
        '.status+" "+.conclusion',
      ]).catch(() => '')
      if (s.startsWith('completed')) return s.slice('completed '.length)
      await sleep(45_000)
    }
    return 'timeout'
  }

  async dispatch(workflow, fields, { afterDispatch } = {}) {
    const after = now()
    await sleep(1000)
    const args = ['workflow', 'run', workflow, '-R', REPO, '--ref', 'main']
    for (const [k, v] of Object.entries(fields)) args.push('-f', `${k}=${v}`)
    await this.gh(args)
    // The run's github.sha is fixed once the dispatch is accepted.
    afterDispatch?.()
    for (let i = 0; i < 12; i++) {
      await sleep(10_000)
      const id = await this.gh([
        'run',
        'list',
        '-R',
        REPO,
        '--workflow',
        workflow,
        '-L',
        '10',
        '--json',
        'databaseId,createdAt',
        '--jq',
        `[.[]|select(.createdAt>"${after}")]|last|.databaseId // empty`,
      ])
      if (id) {
        this.log(
          `${workflow} ${JSON.stringify(fields)} https://github.com/${REPO}/actions/runs/${id}`,
        )
        const conclusion = await this.waitRun(id)
        this.log(`${workflow} run ${id}: ${conclusion}`)
        return { id, conclusion }
      }
    }
    return { id: undefined, conclusion: 'not found' }
  }

  // The LIVE-07 runs execute this file inside the gate checkout, so the PR head must contain it.
  hasLiveRun(sha) {
    return this.gh([
      'api',
      `repos/${REPO}/contents/scripts/release/live-release.mjs?ref=${sha}`,
      '--jq',
      '.sha',
    ])
      .then(() => true)
      .catch(() => false)
  }

  // The operator's minter writes this release's keys with `--key-file` into one owner-only folder.
  // They are read from there, never from arguments or the environment, and never printed.
  readMintedKeys() {
    const dir = home(this.o.keysFrom)
    const keys = {}
    for (const [role, file] of Object.entries(KEY_FILES)) {
      const source = path.join(dir, file)
      let stat
      try {
        stat = fs.statSync(source)
      } catch {
        fail(`--keys-from needs ${source}`)
      }
      if ((stat.mode & 0o077) !== 0) fail(`${source} must be owner-only (mode 600)`)
      keys[role] = fs.readFileSync(source, 'utf8').trim()
    }
    return { keys, secret: releaseCredentialsJson(keys) }
  }

  // Replace the host's key files and the protected secret before any proof or workflow starts.
  async installKeys({ keys, secret }) {
    // The minter already read both policies back from the account. Handed-in keys
    // must meet the same route restriction before either one leaves the operator.
    if (this.o.keysFrom) {
      await verifyScriptedKey('router', keys.router)
      await verifyScriptedKey('sandbox', keys.sandbox)
    }
    for (const [role, file] of Object.entries(KEY_FILES)) {
      const target = `${this.o.keyDir}/${file}`
      const r = await run(
        'ssh',
        [
          '-o',
          'ConnectTimeout=20',
          '-o',
          'BatchMode=yes',
          this.o.ssh,
          `umask 077 && mkdir -p ${this.o.keyDir} && cat > ${target}.next && chmod 600 ${target}.next && mv ${target}.next ${target}`,
        ],
        { input: `${keys[role]}\n` },
      )
      if (r.code !== 0)
        this.finish(
          `could not install the ${role} key on ${this.o.ssh}: ${r.out.trim().slice(0, 300)}`,
        )
    }
    const r = await run(
      this.o.gh,
      ['secret', 'set', 'BRAID_SCRIPTED_TANGLE_ENV_JSON', '--env', 'release-live', '-R', REPO],
      { input: secret },
    )
    if (r.code !== 0)
      this.finish(`could not set the release-live secret: ${r.out.trim().slice(0, 300)}`)
    this.log(`installed this release's keys on ${this.o.ssh} and in the release-live secret`)
  }

  warnKeyExpiryFromDir(dir, label) {
    const sidecars = readKeyExpirySidecars(dir)
    for (const role of Object.keys(KEY_FILES)) {
      const warning = keyExpiryWarning(sidecars[role])
      if (warning) this.log(`KEY_WARN ${role} (${label}): ${warning}`)
    }
  }

  // `installsKeys` is a dry run with --keys-from: the real run installs the keys before it reads
  // the account, so a host that still lacks them is ready, and its account read waits for that run.
  async preflight({ installsKeys = false } = {}) {
    if (this.o.keysFrom) this.warnKeyExpiryFromDir(this.o.keysFrom, '--keys-from')
    if (this.proofKeys && installsKeys) {
      this.log(
        `the real run mints its keys, installs them in ${this.o.keyDir} on ${this.o.ssh}, then reads the account`,
      )
      return true
    }
    const files = Object.values(KEY_FILES)
      .map((f) => `${this.o.keyDir}/${f}`)
      .join(' ')
    const r = await run('ssh', [
      '-o',
      'ConnectTimeout=20',
      '-o',
      'BatchMode=yes',
      this.o.ssh,
      `stat -c '%a %n' ${files}`,
    ])
    this.log(
      `credential files on ${this.o.ssh}: ${r.code === 0 ? r.out.trim().replace(/\n/g, ', ') : `missing (${r.out.trim()})`}`,
    )
    const ready = r.code === 0 && !r.out.split('\n').some((l) => l && !l.startsWith('600 '))
    // ssh exits 255 when the host is unreachable; stat exits 1 when a file is missing.
    if (!ready && installsKeys && r.code !== 255) {
      this.log(
        `the real run installs this release's keys on ${this.o.ssh} first, then reads the account`,
      )
      return true
    }
    if (!ready) {
      this.preflightFailure = 'credential files missing or not owner-only'
      return false
    }
    this.warnKeyExpiryFromDir(this.o.keyDir, this.o.keyDir)
    let account = await this.observe()
    // Exit 75 is beelink-gate's "not now" (a disk floor, an admission hold), not an account
    // state: read again until the deadline, as waitSettled does, instead of ending the release.
    while (
      !this.o.dryRun &&
      account.startsWith('account observation failed (exit 75)') &&
      Date.now() < this.deadline
    ) {
      this.log(`account now: ${account}; reading again in 5 min`)
      await sleep(5 * MINUTE)
      account = await this.observe()
    }
    this.log(`account now: ${account}`)
    for (const line of account.split('\n')) {
      if (line.startsWith('KEY_WARN ')) this.log(line)
    }
    if (/\b401\b|AuthError|Unauthorized/iu.test(account))
      this.log(
        "the Sandbox key was refused (expired or revoked): mint this release's keys and pass --keys-from",
      )
    // A crashed observation prints a stack, not SETTLED or BUSY; every later settle wait would spin on it.
    const read = account.split('\n').some((line) => /^(SETTLED|BUSY) /.test(line))
    if (!read) this.preflightFailure = account
    return read
  }

  async main() {
    const o = this.o
    let sha = o.commit
    let pr
    if (o.pr !== undefined) {
      pr = JSON.parse(
        await this.gh([
          'pr',
          'view',
          String(o.pr),
          '-R',
          REPO,
          '--json',
          'headRefOid,state,isDraft,baseRefName',
        ]),
      )
      if (pr.state !== 'OPEN') fail(`PR #${o.pr} is ${pr.state}`)
      sha = pr.headRefOid
    }
    sha ??= await this.gh(['api', `repos/${REPO}/commits/main`, '--jq', '.sha'])
    refuseProviderOverride(process.env)
    // Check both the policy and the model IDs it imports before any account access.
    for (const file of ['release/live-config.mjs', 'live-required/model-defaults.mjs']) {
      const proof = await this.gh([
        'api',
        `repos/${REPO}/contents/scripts/${file}?ref=${sha}`,
        '--jq',
        '.content',
      ])
      if (
        Buffer.from(proof, 'base64').toString('utf8') !==
        fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
      )
        fail('The candidate uses different release routes or key scopes')
    }

    this.dir = path.join(os.homedir(), '.local/state/braid-live-release', sha)
    fs.mkdirSync(this.dir, { recursive: true })
    const target = pr ? `PR #${o.pr} head ${sha}` : `main commit ${sha}`
    this.log(`live release for ${target}; host ${o.host} (ssh ${o.ssh}); state ${this.dir}`)
    if (o.mergeOnly) {
      if (o.dryRun) this.finish('dry run: package gate and merge only, no account access', 0)
      const commit = await this.verifyAndMerge(o.pr, sha)
      this.finish(
        `merged; not released. Release call: node scripts/release/live-release.mjs --commit ${commit} --gh ${o.gh} --host ${o.host}`,
        0,
      )
    }
    const stateRoot = path.dirname(this.dir)
    if (o.mint) {
      try {
        this.proofKeys = new ProofKeys({
          tangleOps: o.tangleOps,
          account: o.mintAccount,
          commit: sha,
          // Whole seconds, so the Platform's row reads back as the instant that was asked for.
          expiresAt: new Date(Math.ceil((this.deadline + 60 * MINUTE) / 1000) * 1000)
            .toISOString()
            .replace(/\.\d+Z$/, 'Z'),
          stateRoot,
          host: o.ssh,
          log: (m) => this.log(m),
        })
      } catch (error) {
        this.finish(`${error.message}; nothing minted or dispatched`, 2)
      }
      // A folder of this run's own, so a pair someone placed by hand is never replaced.
      o.keyDir = this.proofKeys.hostKeyDir
    }

    if (o.dryRun) {
      if (o.keysFrom) {
        this.readMintedKeys()
        this.log(
          `keys in ${o.keysFrom} are owner-only and well formed; a real run installs them first`,
        )
      }
      let ok = await this.preflight({ installsKeys: o.keysFrom !== undefined || o.mint })
      if (o.mint) {
        try {
          const rows = this.proofKeys.inventory()
          this.log(
            `${o.tangleOps} reads the release-proof account (${rows.length} active keys); a real run mints two more and revokes them`,
          )
        } catch (error) {
          this.log(`cannot mint: ${error.message}`)
          ok = false
        }
        for (const record of ProofKeys.open(stateRoot))
          this.log(
            `run ${record.run} never confirmed its keys revoked; a real run revokes them first`,
          )
      }
      if (pr && !(await this.hasLiveRun(sha))) {
        this.log(`PR head ${sha} lacks scripts/release/live-release.mjs; merge main into it first`)
        ok = false
      }
      const lock = new MainLock({ gh: this.o.gh, repo: REPO })
      let held
      try {
        held = lock.locks()
      } catch (error) {
        held = [`unreadable: ${error.message}`]
      }
      const admin = await this.gh(['api', `repos/${REPO}`, '--jq', '.permissions.admin'])
      if (held.length === 0 && admin === 'true') {
        this.log('main is unlocked and this identity can lock it for the release')
      } else {
        this.log(`main lock unavailable: held by ${held.join(', ') || 'none'}; admin ${admin}`)
        ok = false
      }
      if (!pr) {
        const head = await this.gh(['api', `repos/${REPO}/commits/main`, '--jq', '.sha'])
        if (head === sha) {
          this.log(`main's head is ${sha}; candidate, evidence and publish accept it`)
        } else if (await this.mainContains(sha)) {
          const moved = await this.movedMain(sha, head)
          this.log(
            moved.stop === undefined
              ? `main moved past ${sha} to ${head} outside the package: candidate and evidence accept ${sha}; publish goes to ${head} on its evidence`
              : `main moved past ${sha} to ${head} ${moved.stop}: candidate and evidence accept ${sha}; publish needs a run at ${head}`,
          )
          if (moved.stop !== undefined) ok = false
        } else {
          this.log(`main does not contain ${sha}; the release workflows refuse it`)
          ok = false
        }
      }
      const steps = [
        ...(o.mint
          ? [
              `mint this run's Router key and Sandbox key on the release-proof account with ${o.tangleOps} (limits in scripts/release/live-config.mjs, expiry one hour past the ${o.hours} h deadline)`,
              `install them in ${o.keyDir} on ${o.ssh} (mode 600) and as the release-live secret; revoke both and remove the files when this run ends, however it ends`,
            ]
          : []),
        ...(o.keysFrom
          ? [
              `install router.key and sandbox.key from ${o.keysFrom} on ${o.ssh} (mode 600) and as the release-live secret`,
            ]
          : []),
        ...(pr
          ? [
              `code gate: beelink-gate --pin-host ${o.host} ${REPO_URL} ${sha} -- bash -c '<format, lint, typecheck, boundaries, live-required imports, pnpm test, test:property>'`,
              `${o.runs} advisory LIVE-07 run(s), each after a settled account: beelink-gate --pin-host ${o.host} ... ${sha} -- node scripts/release/live-release.mjs live-run <n> --key-dir ${o.keyDir}; stop at the first failure, never block the merge`,
              `comment the gate receipt and LIVE-07 results on PR #${o.pr}`,
              `head unchanged, first-run check passed and no unread human review: ready, wait 5 min, re-check, ${o.gh} pr merge ${o.pr} --squash --match-head-commit ${sha}`,
            ]
          : []),
        `release.yml commit=${pr ? '<merge commit>' : sha} publish=false (candidate); main stays open`,
        'wait for a settled account',
        'release-live-evidence.yml commit, candidate_run_id (retried once after a settled account)',
        'lock main (a no-bypass ruleset), read its head and dispatch release.yml publish=true live_evidence_run_id there (with live_evidence_commit when main moved past the commit outside the package), unlocking main once it is dispatched; read the npm latest dist-tag',
      ]
      for (const [i, step] of steps.entries()) console.log(`  ${i + 1}. ${step}`)
      this.finish(
        `dry run for ${target}: preflight ${ok ? 'ok' : 'FAILED'}; nothing dispatched`,
        ok ? 0 : 1,
      )
    }
    if (o.mint) {
      // A driver that was killed could not revoke; its ledger names what it left.
      ProofKeys.sweep({ stateRoot, tangleOps: o.tangleOps, log: (m) => this.log(m) })
      let keys
      try {
        keys = this.proofKeys.mint()
      } catch (error) {
        this.finish(`could not mint this run's proof keys: ${error.message}; nothing dispatched`)
      }
      await this.installKeys({ keys, secret: releaseCredentialsJson(keys) })
    } else if (o.keysFrom) await this.installKeys(this.readMintedKeys())
    // The preflight reads the live account and its keys, which a publish on passed evidence never uses.
    if (o.evidenceRun === undefined && !(await this.preflight()))
      this.finish(`preflight failed: ${this.preflightFailure}`)

    let commit = sha
    if (pr && !(await this.hasLiveRun(sha)))
      this.finish(
        `PR #${o.pr} head ${sha} lacks scripts/release/live-release.mjs; merge main into it first`,
      )
    if (pr) commit = await this.verifyAndMerge(o.pr, sha)
    await this.release(commit)
  }

  async verifyAndMerge(number, sha) {
    const gateLog = path.join(this.dir, 'gate.log')
    const gate = await this.gate(sha, ['bash', '-c', CODE_GATE], gateLog)
    const receipt =
      gate.out
        .split('\n')
        .filter((l) => l.includes('beelink-gate receipt'))
        .at(-1) ?? ''
    this.log(`code gate rc=${gate.code} ${receipt.slice(0, 300)}`)
    if (gate.code !== 0) this.finish(`code gate failed rc=${gate.code} at ${sha}; see ${gateLog}`)
    const summary = gate.out
      .split('\n')
      .filter((l) => /^ℹ (tests|pass|fail)|-OK$/.test(l))
      .slice(0, 20)
    await this.comment(
      number,
      'gate-comment.md',
      `Code gate at \`${sha}\`: format:check, lint, typecheck, boundaries, an import of every \`scripts/live-required/*.mjs\`, \`pnpm test\` and \`pnpm run test:property\`. Exit 0.\n\n\`\`\`\n${[...summary, receipt.slice(0, 700)].join('\n')}\n\`\`\`\n`,
    )

    if (!this.o.mergeOnly) await this.advisoryRuns(number, sha)
    return this.merge(number, sha)
  }

  async advisoryRuns(number, sha) {
    const runs = []
    for (let n = 1; n <= this.o.runs; n++) {
      const before = await this.waitSettled()
      if (before === undefined) break
      const log = path.join(this.dir, `run${n}.log`)
      const r = await this.gate(
        sha,
        [
          'node',
          'scripts/release/live-release.mjs',
          'live-run',
          String(n),
          '--key-dir',
          this.o.keyDir,
        ],
        log,
      )
      const after = await this.observe()
      runs.push({
        n,
        code: r.code,
        before,
        after,
        lines: linesForReport(r.out),
      })
      this.log(`LIVE-07 run ${n} rc=${r.code}; account after: ${after}`)
      if (r.code !== 0) break
    }
    const passes = runs.filter((r) => r.code === 0).length
    const settledOut = runs.length < this.o.runs && runs.every((r) => r.code === 0)
    await this.comment(
      number,
      'live-comment.md',
      [
        `Advisory LIVE-07 runs at \`${sha}\` on ${this.o.host} (\`node scripts/live-required.mjs live-tangle\`, protected config, via \`scripts/release/live-release.mjs\`), each started only after the shared Sandbox account settled: **${passes}/${this.o.runs} passed** (${runs.length} attempted; stops at the first LIVE-07 failure). They do not block this merge; the blocking pre-merge check is the code gate's first-run check on the packed tarball, and the post-merge protected evidence still gates the release.`,
        ...(settledOut
          ? [
              '',
              'The Sandbox account did not settle before the deadline, so the remaining runs did not start.',
            ]
          : []),
        ...runs.flatMap((r) => [
          '',
          `Run ${r.n}. Account before: \`${r.before}\`. After: \`${r.after}\`.`,
          '```',
          ...r.lines.filter((l) => l.startsWith('EVIDENCE ')),
          ...r.lines
            .filter((l) => !l.startsWith('EVIDENCE '))
            .map((l) => l.slice(0, 1500))
            .slice(0, 40),
          '```',
        ]),
      ].join('\n'),
    )
    if (passes < this.o.runs)
      this.log(`advisory LIVE-07 ${passes}/${this.o.runs} at ${sha}; merging`)
  }

  /** The code gate does not run the first-run check; GitHub does, so its result is read here. */
  async waitFirstRun(sha) {
    for (;;) {
      const conclusion = await this.gh([
        'api',
        `repos/${REPO}/commits/${sha}/check-runs?check_name=first-run&filter=latest`,
        '--jq',
        '[.check_runs[]|select(.app.slug=="github-actions")][0].conclusion // "pending"',
      ])
      if (conclusion === 'success') return
      if (conclusion !== 'pending')
        this.finish(`the first-run check ended ${conclusion} at ${sha}; not merged`)
      if (Date.now() >= this.deadline)
        this.finish(`the first-run check has no result at ${sha}; not merged`)
      await sleep(MINUTE)
    }
  }

  async merge(number, sha) {
    await this.waitFirstRun(sha)
    const head = await this.gh([
      'pr',
      'view',
      String(number),
      '-R',
      REPO,
      '--json',
      'headRefOid',
      '--jq',
      '.headRefOid',
    ])
    if (head !== sha)
      this.finish(`head moved to ${head} after the gate passed at ${sha}; not merged`)
    let unread = await this.unreadReviews(number)
    if (unread > 0)
      this.finish(
        `${unread} human review(s) or comment(s) on #${number} since ${this.t0}; read them first; not merged`,
      )
    await this.gh(['pr', 'ready', String(number), '-R', REPO]).catch((e) =>
      this.log(String(e.message)),
    )
    await sleep(5 * MINUTE)
    unread = await this.unreadReviews(number)
    if (unread > 0)
      this.finish(
        `${unread} review(s) or comment(s) arrived after ready; read them first; not merged`,
      )
    const mergeEnd = Date.now() + 60 * MINUTE
    for (;;) {
      const m = await run(this.o.gh, [
        'pr',
        'merge',
        String(number),
        '-R',
        REPO,
        '--squash',
        '--match-head-commit',
        sha,
      ])
      if (m.code === 0) break
      this.log(`merge refused: ${m.out.trim().slice(0, 300)}`)
      if (Date.now() >= mergeEnd) this.finish(`merge refused for 60 min at ${sha}`)
      await sleep(10 * MINUTE)
    }
    await sleep(15_000)
    const merged = await this.gh([
      'pr',
      'view',
      String(number),
      '-R',
      REPO,
      '--json',
      'mergeCommit',
      '--jq',
      '.mergeCommit.oid',
    ])
    this.log(`merged #${number} as ${merged}`)
    return merged
  }

  // The release workflows accept any commit main contains (git merge-base --is-ancestor), so a
  // merge during a release changes nothing. compare <commit>...main is identical or ahead then.
  async mainContains(commit) {
    const status = await this.gh([
      'api',
      `repos/${REPO}/compare/${commit}...main`,
      '--jq',
      '.status',
    ])
    return status === 'identical' || status === 'ahead'
  }

  async movedMain(commit, head) {
    const compare = await this.gh([
      'api',
      `repos/${REPO}/compare/${commit}...${head}`,
      '--jq',
      '{status, files: [.files[].filename]}',
    ])
    return movedMainPublish(JSON.parse(compare))
  }

  // npm provenance names the publish run's dispatch commit, so the publish goes to main's head,
  // read under the lock. A head merged past the commit during the release publishes on its live
  // evidence; release.yml accepts that only for the identical package (publish-gate.mjs).
  async publishTarget(commit) {
    const head = await this.gh(['api', `repos/${REPO}/commits/main`, '--jq', '.sha'])
    if (head === commit) return commit
    const moved = await this.movedMain(commit, head)
    if (moved.stop !== undefined)
      this.finish(
        `main moved to ${head} ${moved.stop}; ${commit}'s live evidence does not cover it: rerun with --commit ${head}; not published`,
      )
    this.log(
      `main moved to ${head} with ${moved.files} file(s) outside the package; publishing ${head} on ${commit}'s live evidence, which release.yml accepts only for the identical tarball`,
    )
    return head
  }

  async requireOnMain(commit, step) {
    if (!(await this.mainContains(commit)))
      this.finish(`main does not contain ${commit} before ${step}; not published`)
  }

  /** The passed Release Live Evidence run for this commit: the one named by --evidence-run, or a new one. */
  async liveEvidence(commit) {
    if (this.o.evidenceRun !== undefined) {
      // release.yml checks that this run is the live-evidence workflow's, for this commit, on main, and that it passed.
      const conclusion = await this.waitRun(this.o.evidenceRun)
      if (conclusion !== 'success')
        this.finish(`live evidence ${this.o.evidenceRun} ended ${conclusion}; not published`)
      return { id: this.o.evidenceRun, conclusion }
    }
    // release-live-evidence.yml checks that the named run built this commit, so a passed candidate serves a second attempt.
    const candidate = this.o.candidateRun
      ? { id: this.o.candidateRun, conclusion: await this.waitRun(this.o.candidateRun) }
      : await this.dispatch('release.yml', { commit, publish: 'false' })
    if (candidate.conclusion !== 'success')
      this.finish(
        `candidate ${candidate.id} for ${commit} ended ${candidate.conclusion}; not published`,
      )
    let evidence
    for (let attempt = 1; attempt <= 2; attempt++) {
      const settled = await this.waitSettled()
      if (settled === undefined)
        this.finish(
          `candidate ${candidate.id} passed; account never settled for live evidence (last: ${this.lastObservation}); not published`,
        )
      evidence = await this.dispatch('release-live-evidence.yml', {
        commit,
        candidate_run_id: candidate.id,
      })
      if (evidence.conclusion === 'success') break
    }
    if (evidence.conclusion !== 'success')
      this.finish(`live evidence ${evidence.id} ended ${evidence.conclusion} twice; not published`)
    return evidence
  }

  async release(commit) {
    await this.requireOnMain(commit, 'the release')
    const evidence = await this.liveEvidence(commit)
    // Main stays open through the candidate and the live evidence. It is held still only from
    // reading its head to the publish dispatch; the lock is released on every exit
    // (main-lock.mjs) and right after that dispatch.
    const lock = new MainLock({ gh: this.o.gh, repo: REPO, log: (m) => this.log(m) })
    try {
      lock.take(commit)
    } catch (error) {
      this.finish(
        `could not lock main before the publish: ${error.message}; not published. The live evidence stands: publish on it with --commit ${commit} --evidence-run ${evidence.id}`,
      )
    }
    const target = await this.publishTarget(commit)
    const publish = await this.dispatch(
      'release.yml',
      {
        commit: target,
        publish: 'true',
        live_evidence_run_id: evidence.id,
        ...(target === commit ? {} : { live_evidence_commit: commit }),
      },
      { afterDispatch: () => lock.release() },
    )
    if (publish.conclusion !== 'success') {
      // npm can accept a publish and serve it only after the run's wait ends. Rerunning the
      // run's failed jobs is the recovery: its registry check reads the identical tarball as
      // already published, skips publishing and finishes provenance, smoke, endorsement and tag.
      // The --pr flow's merge commit exists only on GitHub, so read the version there.
      const version = await this.gh([
        'api',
        `repos/${REPO}/contents/package.json?ref=${target}`,
        '--jq',
        '.content | @base64d | fromjson | .version',
      ]).catch(() => 'unknown')
      const listed = await fetch(`https://registry.npmjs.org/@tangle-network/braid/${version}`)
        .then((r) => r.ok)
        .catch(() => false)
      this.finish(
        `publish ${publish.id} ended ${publish.conclusion}` +
          (listed
            ? `; npm serves ${version}, so finish it with: ${'gh'} run rerun ${publish.id} --failed --repo ${REPO}`
            : `; npm does not serve ${version}`),
      )
    }
    const latest = await fetch('https://registry.npmjs.org/@tangle-network/braid')
      .then((r) => r.json())
      .then((r) => r['dist-tags']?.latest)
      .catch(() => 'unknown')
    this.finish(
      `published ${target}${target === commit ? '' : ` on ${commit}'s live evidence`}: npm latest ${latest}; publish run https://github.com/${REPO}/actions/runs/${publish.id}`,
      0,
    )
  }
}

const keyDirArg = (args) =>
  args.includes('--key-dir') ? args[args.indexOf('--key-dir') + 1] : '~/.braid-live'
const scriptPath = fileURLToPath(import.meta.url)
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === scriptPath) {
  const [mode, ...rest] = process.argv.slice(2)
  if (mode === 'observe') await observe(keyDirArg(rest))
  else if (mode === 'live-run') await liveRun(Number(rest[0]) || 1, keyDirArg(rest))
  else if (mode === 'revoke-stale') {
    const left = ProofKeys.sweep({
      stateRoot: path.join(os.homedir(), '.local/state/braid-live-release'),
      tangleOps: rest.includes('--tangle-ops')
        ? rest[rest.indexOf('--tangle-ops') + 1]
        : 'tangle-ops',
      log: (m) => console.log(`${now()} ${m}`),
    })
    console.log(
      left.length === 0
        ? 'no release run holds an unrevoked proof key'
        : `still unrevoked: ${left.join(', ')}`,
    )
    process.exit(left.length === 0 ? 0 : 1)
  } else {
    // Only an operator can start a release. CI may collect the scoped evidence,
    // but must never issue keys or trigger a workflow on the operator's behalf.
    refuseConnectedCI()
    await new Driver(parseArgs(process.argv.slice(2))).main()
  }
}
