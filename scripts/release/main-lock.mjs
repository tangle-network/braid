import { spawnSync } from 'node:child_process'

// Holds braid main still from the candidate dispatch to the publish dispatch. npm provenance
// names the publish run's dispatch commit, so a merge in that window makes the commit
// unpublishable (0.3.17). The lock is a repository ruleset with no bypass actors: unlike
// branch protection's lock_branch, which admins bypass while enforce_admins is off, it binds
// every actor. Every call is synchronous so release() also runs from the process 'exit' event,
// which finish(), thrown errors and the signal handlers below all reach.
export const LOCK_PREFIX = 'braid-release-lock'
const MAIN = 'refs/heads/main'

function api(gh, method, path, body) {
  const args = ['api', '-X', method, path, ...(body === undefined ? [] : ['--input', '-'])]
  const result = spawnSync(gh, args, {
    input: body === undefined ? undefined : JSON.stringify(body),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  if (result.status !== 0) {
    const reason = `${result.stderr ?? ''}${result.error?.message ?? ''}`.trim().slice(0, 300)
    throw new Error(`${gh} api ${method} ${path} failed: ${reason}`)
  }
  const text = (result.stdout ?? '').trim()
  return text === '' ? undefined : JSON.parse(text)
}

export class MainLock {
  constructor({ gh, repo, log = () => {} }) {
    this.gh = gh
    this.repo = repo
    this.log = log
    this.id = undefined
  }

  locks() {
    const rulesets = api(this.gh, 'GET', `repos/${this.repo}/rulesets`) ?? []
    return rulesets.filter((ruleset) => ruleset.name?.startsWith(LOCK_PREFIX)).map((r) => r.id)
  }

  /** Locks main or throws; nothing has been dispatched yet when this refuses. */
  take(commit) {
    const held = this.locks()
    if (held.length > 0) {
      const ids = held.join(', ')
      throw new Error(`main is already locked by ruleset ${ids}; another release holds it`)
    }
    const created = api(this.gh, 'POST', `repos/${this.repo}/rulesets`, {
      name: `${LOCK_PREFIX} ${commit}`,
      target: 'branch',
      enforcement: 'active',
      bypass_actors: [],
      conditions: { ref_name: { include: [MAIN], exclude: [] } },
      rules: [{ type: 'update' }, { type: 'deletion' }, { type: 'non_fast_forward' }],
    })
    if (!Number.isInteger(created?.id)) throw new Error('the main lock ruleset returned no id')
    this.id = created.id
    process.on('exit', () => this.release())
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
      process.once(signal, () => {
        this.log(`${signal}: releasing the main lock`)
        process.exit(130)
      })
    const read = api(this.gh, 'GET', `repos/${this.repo}/rulesets/${this.id}`)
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

  /** Idempotent; confirms the ruleset is gone and says so loudly when it is not. */
  release() {
    if (this.id === undefined) return
    const id = this.id
    this.id = undefined
    try {
      api(this.gh, 'DELETE', `repos/${this.repo}/rulesets/${id}`)
    } catch (error) {
      this.log(`deleting main lock ruleset ${id} failed: ${error.message}`)
    }
    let remaining
    try {
      remaining = this.locks().includes(id)
    } catch (error) {
      this.log(`could not re-read the rulesets after unlocking: ${error.message}`)
      remaining = true
    }
    if (remaining) {
      this.log(`MAIN IS STILL LOCKED by ruleset ${id}: delete it in the repository's rulesets`)
      process.exitCode = 1
    } else this.log(`main unlocked: ruleset ${id} is gone`)
  }
}
