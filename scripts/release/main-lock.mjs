import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Holds braid main still from the candidate dispatch to the publish dispatch. npm provenance
// names the publish run's dispatch commit, so a merge in that window makes the commit
// unpublishable (0.3.17). The lock is a repository ruleset with no bypass actors: unlike
// branch protection's lock_branch, which admins bypass while enforce_admins is off, it binds
// every actor. Every call is synchronous so release() also runs from the process 'exit' event,
// which finish(), thrown errors and the signal handlers below all reach.
export const LOCK_PREFIX = 'braid-release-lock'
const MAIN = 'refs/heads/main'
// Quota-0 DELETEs (GitHub core rate limit) must not leave main locked after SIGTERM/exit.
// Delays are short enough for tests to inject `[0, 0, …]` and long enough to cross a reset.
export const DEFAULT_DELETE_RETRY_MS = Object.freeze([0, 5_000, 15_000, 30_000, 60_000, 60_000])

export function defaultStatePath() {
  return process.env.BRAID_MAIN_LOCK_STATE ?? join(homedir(), '.local/state/braid/main-lock.json')
}

function api(gh, method, path, body, env) {
  const args = ['api', '-X', method, path, ...(body === undefined ? [] : ['--input', '-'])]
  const result = spawnSync(gh, args, {
    input: body === undefined ? undefined : JSON.stringify(body),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    // When callers pass env (tests), do not inherit host HTTP_PROXY / NODE_USE_ENV_PROXY.
    env:
      env === undefined ? process.env : { HOME: process.env.HOME, LANG: process.env.LANG, ...env },
  })
  if (result.status !== 0) {
    const reason = `${result.stderr ?? ''}${result.error?.message ?? ''}`.trim().slice(0, 300)
    throw new Error(`${gh} api ${method} ${path} failed: ${reason}`)
  }
  const text = (result.stdout ?? '').trim()
  return text === '' ? undefined : JSON.parse(text)
}

export function isQuotaError(message) {
  return /rate limit|secondary rate|quota|HTTP 403|API rate limit|x-ratelimit/i.test(
    String(message),
  )
}

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error && error.code === 'EPERM'
  }
}

function sleepSync(ms, runner = spawnSync) {
  if (!Number.isFinite(ms) || ms <= 0) return
  // exit-hook safe: no timers. Node -e Atomics.wait works without /bin/sleep.
  runner(
    process.execPath,
    ['-e', `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${Math.ceil(ms)})`],
    { stdio: 'ignore' },
  )
}

function writeState(path, record) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`)
  renameSync(tmp, path)
}

function readState(path) {
  try {
    const raw = readFileSync(path, 'utf8')
    return JSON.parse(raw)
  } catch (error) {
    if (error && error.code === 'ENOENT') return undefined
    throw error
  }
}

function clearState(path) {
  try {
    unlinkSync(path)
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
  }
}

export class MainLock {
  constructor({
    gh,
    repo,
    log = () => {},
    statePath = defaultStatePath(),
    pid = process.pid,
    runId = process.env.TANGLE_RUN_ID,
    retryDelaysMs = DEFAULT_DELETE_RETRY_MS,
    sleep = sleepSync,
    isAlive = processAlive,
    installHooks = true,
    env,
  } = {}) {
    this.gh = gh
    this.repo = repo
    this.log = log
    this.statePath = statePath
    this.pid = pid
    this.runId = runId
    this.retryDelaysMs = [...retryDelaysMs]
    this.sleep = sleep
    this.isAlive = isAlive
    this.installHooks = installHooks
    this.env = env
    this.id = undefined
  }

  #api(method, path, body) {
    return api(this.gh, method, path, body, this.env)
  }

  locks() {
    const rulesets = this.#api('GET', `repos/${this.repo}/rulesets`) ?? []
    return rulesets.filter((ruleset) => ruleset.name?.startsWith(LOCK_PREFIX)).map((r) => r.id)
  }

  lockRecords() {
    const rulesets = this.#api('GET', `repos/${this.repo}/rulesets`) ?? []
    return rulesets.filter((ruleset) => ruleset.name?.startsWith(LOCK_PREFIX))
  }

  /** Locks main or throws; nothing has been dispatched yet when this refuses. */
  take(commit) {
    const held = this.locks()
    if (held.length > 0) {
      const ids = held.join(', ')
      throw new Error(`main is already locked by ruleset ${ids}; another release holds it`)
    }
    const name = `${LOCK_PREFIX} ${commit}`
    const created = this.#api('POST', `repos/${this.repo}/rulesets`, {
      name,
      target: 'branch',
      enforcement: 'active',
      bypass_actors: [],
      conditions: { ref_name: { include: [MAIN], exclude: [] } },
      rules: [{ type: 'update' }, { type: 'deletion' }, { type: 'non_fast_forward' }],
    })
    if (!Number.isInteger(created?.id)) throw new Error('the main lock ruleset returned no id')
    this.id = created.id
    writeState(this.statePath, {
      id: this.id,
      name,
      commit,
      pid: this.pid,
      runId: this.runId ?? null,
      repo: this.repo,
      startedAt: new Date().toISOString(),
    })
    if (this.installHooks) {
      // First on the way out: main opens before any slower exit hook runs (proof-keys.mjs
      // waits on the Platform to confirm each revoke).
      process.prependListener('exit', () => this.release())
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
        process.once(signal, () => {
          this.log(`${signal}: releasing the main lock`)
          process.exit(130)
        })
    }
    const read = this.#api('GET', `repos/${this.repo}/rulesets/${this.id}`)
    const types = new Set((read?.rules ?? []).map((rule) => rule.type))
    const enforced =
      read?.enforcement === 'active' &&
      (read.bypass_actors ?? []).length === 0 &&
      JSON.stringify(read.conditions?.ref_name?.include) === JSON.stringify([MAIN]) &&
      types.has('update')
    if (!enforced) {
      this.release()
      throw new Error('the main lock ruleset did not read back as an active no-bypass lock')
    }
    this.log(`main locked by ruleset ${this.id} for ${commit}`)
  }

  /**
   * DELETE with retries through GitHub core quota-0 / rate-limit refusals.
   * Returns true when the ruleset is gone (or was already gone).
   */
  deleteRuleset(id) {
    let lastError
    for (let attempt = 0; attempt < this.retryDelaysMs.length; attempt++) {
      const waitMs = this.retryDelaysMs[attempt]
      if (waitMs > 0) {
        this.log(
          `waiting ${waitMs}ms before DELETE of main lock ruleset ${id} (attempt ${attempt + 1}/${this.retryDelaysMs.length})`,
        )
        this.sleep(waitMs)
      }
      try {
        this.#api('DELETE', `repos/${this.repo}/rulesets/${id}`)
        return true
      } catch (error) {
        lastError = error
        const message = error?.message ?? String(error)
        if (!isQuotaError(message)) {
          this.log(`deleting main lock ruleset ${id} failed: ${message}`)
          return false
        }
        this.log(`deleting main lock ruleset ${id} refused by GitHub quota/rate-limit: ${message}`)
      }
    }
    this.log(
      `MAIN LOCK DELETE EXHAUSTED for ruleset ${id} after ${this.retryDelaysMs.length} attempts` +
        (lastError ? `: ${lastError.message}` : ''),
    )
    return false
  }

  /** Idempotent; confirms the ruleset is gone and says so loudly when it is not. */
  release() {
    if (this.id === undefined) return
    const id = this.id
    this.id = undefined
    this.deleteRuleset(id)
    let remaining
    try {
      remaining = this.locks().includes(id)
    } catch (error) {
      this.log(`could not re-read the rulesets after unlocking: ${error.message}`)
      remaining = true
    }
    if (remaining) {
      this.log(
        `MAIN IS STILL LOCKED by ruleset ${id}: delete it in the repository's rulesets (or run: node scripts/release/main-lock.mjs release-stale)`,
      )
      process.exitCode = 1
    } else {
      clearState(this.statePath)
      this.log(`main unlocked: ruleset ${id} is gone`)
    }
  }

  /**
   * Confirm the recorded driver pid (and optional run id) are dead, then DELETE only that
   * braid-release-lock-prefixed ruleset. Refuses when the pid is still alive.
   */
  releaseStale() {
    const state = readState(this.statePath)
    if (!state || !Number.isInteger(state.id)) {
      throw new Error(
        `no recorded main lock at ${this.statePath}; refuse to guess which braid-release-lock to delete`,
      )
    }
    if (state.repo && state.repo !== this.repo) {
      throw new Error(
        `recorded lock repo ${state.repo} does not match ${this.repo}; refusing release-stale`,
      )
    }
    if (this.isAlive(state.pid)) {
      throw new Error(
        `recorded driver pid ${state.pid} is still alive` +
          (state.runId ? ` (run ${state.runId})` : '') +
          `; refusing to delete ruleset ${state.id}`,
      )
    }
    const records = this.lockRecords()
    const match = records.find((ruleset) => ruleset.id === state.id)
    if (!match) {
      clearState(this.statePath)
      this.log(`main lock ruleset ${state.id} is already gone; cleared ${this.statePath}`)
      return { id: state.id, deleted: false }
    }
    if (!String(match.name ?? '').startsWith(LOCK_PREFIX)) {
      throw new Error(
        `ruleset ${state.id} name ${JSON.stringify(match.name)} is not ${LOCK_PREFIX}-prefixed; refusing`,
      )
    }
    this.log(
      `release-stale: driver pid ${state.pid} is dead` +
        (state.runId ? `, run ${state.runId}` : '') +
        `; deleting ruleset ${state.id} (${match.name})`,
    )
    this.id = state.id
    this.release()
    return { id: state.id, deleted: true }
  }
}

function parseArgs(argv) {
  const out = {
    command: argv[0],
    gh: 'gh',
    repo: 'tangle-network/braid',
    statePath: defaultStatePath(),
  }
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--gh') out.gh = argv[++i]
    else if (argv[i] === '--repo') out.repo = argv[++i]
    else if (argv[i] === '--state') out.statePath = argv[++i]
  }
  return out
}

function cli(argv) {
  const args = parseArgs(argv)
  if (args.command !== 'release-stale') {
    console.error(
      'usage: node scripts/release/main-lock.mjs release-stale [--repo OWNER/NAME] [--gh BIN] [--state PATH]',
    )
    process.exit(64)
  }
  const lock = new MainLock({
    gh: args.gh,
    repo: args.repo,
    statePath: args.statePath,
    log: (m) => console.error(m),
  })
  try {
    const result = lock.releaseStale()
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error(`release-stale: ${error.message}`)
    process.exit(1)
  }
}

const scriptPath = fileURLToPath(import.meta.url)
if (process.argv[1] !== undefined && resolve(process.argv[1]) === scriptPath)
  cli(process.argv.slice(2))
