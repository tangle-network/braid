import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { RELEASE_PROOF_KEYS } from './live-config.mjs'

// A release's own proof keys. The driver mints one Router key and one Sandbox key for each run
// on the release-proof account, uses them, and revokes both on every way out: a pass, a failure,
// a thrown error and a signal all reach the process 'exit' event, where revoke() runs. Every
// call is therefore synchronous, as in main-lock.mjs. A driver that is killed outright cannot
// run it; its ledger names the keys, the next run (or `live-release.mjs revoke-stale`) revokes
// them, and each key's expiry ends it if nothing else does.
//
// Key values exist only in this process, on their way to the host's key files and the
// release-live secret. The ledger, the log and every message hold ids and names alone.
export const HOST_KEY_ROOT = '~/.braid-live-run'
export const DEFAULT_REVOKE_RETRY_MS = Object.freeze([0, 5_000, 15_000, 30_000])
const ACCOUNT = /^user_[0-9a-f]{8,64}$/u
const RUN = /^[0-9a-f]{12}-\d{8}T\d{6}Z$/u

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return
  // exit-hook safe: no timers.
  spawnSync(
    process.execPath,
    ['-e', `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${Math.ceil(ms)})`],
    { stdio: 'ignore' },
  )
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function parse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const stamp = (date) => date.toISOString().replace(/\.\d+Z$/u, 'Z')
const sameSet = (a, b) =>
  Array.isArray(a) &&
  Array.isArray(b) &&
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())

export function ledgerDirectory(stateRoot) {
  return path.join(stateRoot, 'proof-keys')
}

export class ProofKeys {
  constructor({
    tangleOps = 'tangle-ops',
    ssh = 'ssh',
    account,
    commit,
    expiresAt,
    stateRoot,
    host,
    log = () => {},
    pid = process.pid,
    installHooks = true,
    retryDelaysMs = DEFAULT_REVOKE_RETRY_MS,
    sleep = sleepSync,
    record,
  }) {
    this.tangleOps = tangleOps
    this.ssh = ssh
    this.log = log
    this.installHooks = installHooks
    this.retryDelaysMs = [...retryDelaysMs]
    this.sleep = sleep
    this.stateRoot = stateRoot
    this.done = false
    if (record) {
      this.record = record
    } else {
      if (!ACCOUNT.test(String(account)))
        throw new Error(
          'a release that mints its own keys needs the release-proof account: pass --mint-account <user id> or set BRAID_RELEASE_PROOF_ACCOUNT; keys are never minted on the operator account',
        )
      const run = `${commit.slice(0, 12)}-${stamp(new Date()).replace(/[-:]/gu, '')}`
      this.record = {
        run,
        commit,
        pid,
        account,
        startedAt: stamp(new Date()),
        expiresAt,
        host: { ssh: host, keyDir: `${HOST_KEY_ROOT}/${run}` },
        keys: [],
        closedAt: null,
      }
    }
    if (!RUN.test(this.record.run)) throw new Error(`unreadable proof-key run ${this.record.run}`)
    this.ledger = path.join(ledgerDirectory(stateRoot), `${this.record.run}.json`)
  }

  get hostKeyDir() {
    return this.record.host.keyDir
  }

  get ids() {
    return this.record.keys.map((key) => key.id).filter(Boolean)
  }

  #save() {
    fs.mkdirSync(path.dirname(this.ledger), { recursive: true, mode: 0o700 })
    const next = `${this.ledger}.${process.pid}.tmp`
    fs.writeFileSync(next, `${JSON.stringify(this.record, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(next, this.ledger)
  }

  #ops(args, timeout = 150_000) {
    const result = spawnSync(this.tangleOps, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
    })
    return {
      status: result.status ?? 1,
      json: parse(result.stdout ?? ''),
      problem: `${result.stderr ?? ''}${result.error?.message ?? ''}`.trim().slice(-300),
    }
  }

  /** The account's key rows; reading them proves this machine can reach the minter. */
  inventory() {
    const result = this.#ops(['list-keys', '--user-id', this.record.account, '--json'], 60_000)
    const keys = result.json?.keys
    if (result.status !== 0 || !Array.isArray(keys))
      throw new Error(
        `${this.tangleOps} list-keys failed (exit ${result.status}): ${result.problem || 'no key list'}`,
      )
    return keys
  }

  /** Mints both keys and returns their values; the caller installs them and keeps no copy. */
  mint() {
    const keysDir = path.join(ledgerDirectory(this.stateRoot), `${this.record.run}.keys`)
    fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 })
    if (this.installHooks) {
      process.on('exit', () => this.revoke())
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
        process.on(signal, () => {
          this.log(`${signal}: revoking this run's proof keys`)
          process.exit(130)
        })
    }
    const values = {}
    try {
      for (const [role, spec] of Object.entries(RELEASE_PROOF_KEYS)) {
        const entry = {
          role,
          name: `braid-release-${this.record.run}-${role}`,
          id: null,
          mintedAt: null,
          revokedAt: null,
          confirmedBy: null,
        }
        // The name is on record before the key can exist, so a mint that commits without an
        // answer is still found and revoked.
        this.record.keys.push(entry)
        this.#save()
        const file = path.join(keysDir, `${role}.key`)
        const minted = this.#ops(
          [
            'create-key',
            entry.name,
            '--product',
            spec.product,
            '--user-id',
            this.record.account,
            '--cap-usd',
            String(spec.capUsd),
            ...(spec.rpm === undefined ? [] : ['--rpm', String(spec.rpm)]),
            ...spec.models.flatMap((model) => ['--model', model]),
            '--expires-at',
            this.record.expiresAt,
            '--key-file',
            file,
            '--json',
          ],
          120_000,
        )
        const id = minted.json?.ok === true ? minted.json.id : undefined
        if (minted.status !== 0 || typeof id !== 'string' || !id.startsWith('key_'))
          throw new Error(
            `the ${role} key was not minted (exit ${minted.status}): ${minted.problem || 'no key id in the answer'}`,
          )
        entry.id = id
        entry.mintedAt = stamp(new Date())
        this.#save()
        values[role] = fs.readFileSync(file, 'utf8').trim()
        fs.rmSync(file, { force: true })
        if (!values[role]) throw new Error(`the ${role} key file was empty`)
      }
      this.#readBack()
    } finally {
      fs.rmSync(keysDir, { recursive: true, force: true })
    }
    for (const key of this.record.keys) {
      const spec = RELEASE_PROOF_KEYS[key.role]
      this.log(
        `minted the ${key.role} key ${key.id} (${key.name}): cap $${spec.capUsd}${spec.rpm === undefined ? '' : `, ${spec.rpm} rpm`}, models ${spec.models.join(', ')}, expires ${this.record.expiresAt}`,
      )
    }
    return values
  }

  // The limits are the approval, so the Platform's own rows must carry them before a key is used.
  #readBack() {
    const rows = this.inventory()
    for (const key of this.record.keys) {
      const spec = RELEASE_PROOF_KEYS[key.role]
      const row = rows.find((candidate) => candidate.id === key.id)
      const problems = []
      if (!row) problems.push('not in the account')
      else {
        if (row.product !== spec.product) problems.push(`product ${row.product}`)
        if (Number(row.budget_usd) !== spec.capUsd) problems.push(`cap ${row.budget_usd}`)
        if (spec.rpm !== undefined && row.rpm_limit !== spec.rpm)
          problems.push(`rpm ${row.rpm_limit}`)
        if (!sameSet(row.allowed_models, spec.models))
          problems.push(`models ${JSON.stringify(row.allowed_models)}`)
        if (Date.parse(row.expires_at) !== Date.parse(this.record.expiresAt))
          problems.push(`expiry ${row.expires_at}, asked ${this.record.expiresAt}`)
      }
      if (problems.length > 0)
        throw new Error(
          `the ${key.role} key ${key.id} does not carry its limits (${problems.join('; ')}); it is revoked unused`,
        )
    }
  }

  #lifecycle(id) {
    const read = this.#ops(['key-lineage', id, '--json'], 60_000)
    return read.status === 0 ? read.json?.key?.lifecycle : undefined
  }

  #revokeOne(key) {
    let problem = ''
    for (const [attempt, waitMs] of this.retryDelaysMs.entries()) {
      if (waitMs > 0) {
        this.log(
          `waiting ${waitMs} ms before revoking ${key.id} again (attempt ${attempt + 1}/${this.retryDelaysMs.length})`,
        )
        this.sleep(waitMs)
      }
      const result = this.#ops([
        'revoke-key',
        key.id,
        '--user-id',
        this.record.account,
        '--yes',
        '--json',
      ])
      const answered = result.status === 0 && result.json?.outcome === 'revoked'
      // The Platform's own record is the receipt; it also settles a request that was refused
      // because an earlier attempt had already gone through.
      const lifecycle = this.#lifecycle(key.id)
      if (lifecycle?.state === 'revoked' || answered) {
        key.revokedAt = lifecycle?.keyRevokedAt ?? stamp(new Date())
        key.confirmedBy = lifecycle?.state === 'revoked' ? 'lineage' : 'response'
        return true
      }
      problem = `exit ${result.status}: ${result.json?.requestProblem ?? result.problem}`
      this.log(`revoking the ${key.role} key ${key.id} did not go through (${problem})`)
    }
    return false
  }

  #removeHostKeys() {
    const { ssh, keyDir } = this.record.host
    if (!ssh || !keyDir.startsWith(`${HOST_KEY_ROOT}/`)) return true
    const result = spawnSync(
      this.ssh,
      [
        '-o',
        'ConnectTimeout=20',
        '-o',
        'BatchMode=yes',
        ssh,
        `rm -f ${keyDir}/router.key ${keyDir}/sandbox.key; rmdir ${keyDir} ${HOST_KEY_ROOT} 2>/dev/null; test ! -e ${keyDir}/router.key && test ! -e ${keyDir}/sandbox.key`,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
    )
    if (result.status === 0) {
      this.log(`removed this run's key files from ${keyDir} on ${ssh}`)
      return true
    }
    this.log(
      `could not remove this run's key files in ${keyDir} on ${ssh} (exit ${result.status}); they hold revoked keys`,
    )
    return false
  }

  /** Idempotent. Revokes every key this run minted and says so loudly when one stays active. */
  revoke() {
    if (this.done) return true
    this.done = true
    let inventory
    for (const key of this.record.keys) {
      if (key.revokedAt) continue
      if (!key.id) {
        // The mint was sent and never answered: the account's rows say whether it exists.
        try {
          inventory ??= this.inventory()
          key.id = inventory.find((row) => row.name === key.name)?.id ?? null
        } catch (error) {
          this.log(`could not read the account for ${key.name}: ${error.message}`)
          continue
        }
        if (!key.id) {
          key.revokedAt = 'never minted'
          continue
        }
      }
      if (this.#revokeOne(key))
        this.log(
          `revoked the ${key.role} key ${key.id} at ${key.revokedAt} (confirmed by ${key.confirmedBy})`,
        )
    }
    if (this.record.keys.length > 0) this.#removeHostKeys()
    const active = this.record.keys.filter((key) => !key.revokedAt)
    if (active.length === 0) this.record.closedAt = stamp(new Date())
    this.#save()
    for (const key of active)
      this.log(
        `PROOF KEY STILL ACTIVE: ${key.id ?? key.name} (${key.role}) until ${this.record.expiresAt}; revoke it with: node scripts/release/live-release.mjs revoke-stale`,
      )
    if (active.length > 0) process.exitCode = 1
    return active.length === 0
  }

  /** Ledgers of runs whose keys were never confirmed revoked. */
  static open(stateRoot) {
    const directory = ledgerDirectory(stateRoot)
    if (!fs.existsSync(directory)) return []
    return fs
      .readdirSync(directory)
      .filter((name) => name.endsWith('.json'))
      .map((name) => parse(fs.readFileSync(path.join(directory, name), 'utf8')))
      .filter((record) => record && !record.closedAt && Array.isArray(record.keys))
  }

  /**
   * Revokes the keys of every earlier run whose driver is gone. A run whose driver is still
   * alive is left alone. Returns the runs that still hold an active key.
   */
  static sweep({ stateRoot, isAlive = alive, log = () => {}, ...options }) {
    const left = []
    for (const record of ProofKeys.open(stateRoot)) {
      if (record.pid !== process.pid && isAlive(record.pid)) {
        log(`release driver ${record.pid} still holds the proof keys of run ${record.run}`)
        left.push(record.run)
        continue
      }
      log(`run ${record.run} ended without revoking its proof keys; revoking them now`)
      const keys = new ProofKeys({ ...options, stateRoot, log, record, installHooks: false })
      if (!keys.revoke()) left.push(record.run)
    }
    return left
  }
}
