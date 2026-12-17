import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { defaultBraidDataDirectory } from '../bin/state-path.js'
import { redactSensitiveText } from '../domain/secret-sanitizer.js'

export interface CatalogChoice {
  readonly route: string
  readonly problem?: string
}

const packaged = [
  'opencode/opencode/big-pickle',
  'opencode/tangle-router/glm-5.3',
  'codex/default',
  'claude-code/sonnet',
]
const maxChoices = 256

function safeRoute(route: unknown): route is string {
  return (
    typeof route === 'string' &&
    route.length <= 200 &&
    /^[\w.-]+\/[\w./:-]+$/u.test(route) &&
    redactSensitiveText(route, 200) === route
  )
}

function cachePath(): string {
  const scope = createHash('sha256')
    .update(process.env.BRAID_CLI_BRIDGE_ENDPOINT ?? 'local')
    .digest('hex')
  return join(defaultBraidDataDirectory(), 'setup', scope + '.json')
}

async function previousRoutes(): Promise<string[]> {
  try {
    const path = cachePath()
    if (!existsSync(path)) return [...packaged]
    const { readNoFollow } = await import('../adapters/persistence/safe-file.js')
    const bytes = readNoFollow(path, 128 * 1024)
    if (bytes) {
      const rows: unknown = JSON.parse(bytes.toString('utf8'))
      if (Array.isArray(rows)) {
        const routes = rows
          .slice(0, maxChoices)
          .sort((left, right) => Number(right?.ready === true) - Number(left?.ready === true))
          .map((row) => row?.route)
          .filter(safeRoute)
        if (routes.length) return [...new Set(routes)]
      }
    }
  } catch {
    // A stale or unreadable cache is optional on first run.
  }
  return [...packaged]
}

/** Selection is always by route, including across refreshes. Only live facts can release Enter. */
export class SetupCatalog {
  static async open(): Promise<SetupCatalog> {
    return new SetupCatalog(await previousRoutes())
  }

  readonly initialRows: readonly string[]

  private constructor(readonly routes: string[]) {
    this.initialRows = routes.slice(0, 4)
  }
  readonly selected = Promise.withResolvers<string>()
  #live: Map<string, CatalogChoice> | undefined
  #seatProblems: ReadonlyMap<string, string> = new Map()
  #missing = 'absent from Bridge catalog'
  #focus = 0
  #pending = false
  #touched = false
  #finished = false
  #browseProfiles = false
  readonly #more = Promise.withResolvers<void>()
  requestRender?: () => void

  get focus() {
    return this.#focus
  }
  get waiting() {
    return this.#pending
  }
  get route() {
    return this.routes[this.#focus]
  }
  get browseProfiles() {
    return this.#browseProfiles
  }
  get opening() {
    return this.#finished
  }

  status(route: string): string {
    const problem = this.#seatProblems.get(route.slice(0, route.indexOf('/')))
    if (problem) return 'unavailable · ' + problem
    if (!this.#live) return 'checking'
    const row = this.#live.get(route)
    if (!row) return 'unavailable · ' + this.#missing
    return row.problem ? 'unavailable · ' + row.problem : 'confirmed'
  }

  move(direction: number): void {
    if (this.#finished) return
    this.#touched = true
    this.#pending = false
    this.#focus = Math.max(0, Math.min(this.routes.length - 1, this.#focus + direction))
    this.requestRender?.()
  }

  choose(): void {
    if (this.#finished) return
    this.#touched = true
    this.#pending = true
    this.#confirm()
    this.requestRender?.()
  }

  allProfiles(): void {
    if (this.#finished) return
    this.#browseProfiles = true
    this.#finished = true
    this.#more.resolve()
    this.#pending = false
    this.requestRender?.()
  }

  updateSeats(problems: ReadonlyMap<string, string>): void {
    if (this.#finished) return
    this.#seatProblems = problems
    this.#confirm()
    this.requestRender?.()
  }

  update(choices: readonly CatalogChoice[], missing: string): void {
    this.#missing = missing
    const rows = choices.filter((row) => safeRoute(row.route))
    this.#live = new Map(rows.map((row) => [row.route, row]))
    for (const row of rows.slice(0, maxChoices))
      if (!this.routes.includes(row.route)) this.routes.push(row.route)
    this.#confirm()
    this.requestRender?.()
  }

  async save(): Promise<void> {
    const rows = Array.from(this.#live?.values() ?? []).slice(0, maxChoices)
    if (rows.length === 0) return
    try {
      const { ensurePrivateDirectory, replacePrivateFile } = await import(
        '../adapters/persistence/safe-file.js'
      )
      const path = cachePath()
      ensurePrivateDirectory(dirname(path))
      replacePrivateFile(
        path,
        JSON.stringify(
          rows.map(({ route }) => ({ route, ready: this.status(route) === 'confirmed' })),
        ),
        { overwrite: true },
      )
    } catch {
      // Discovery remains usable when the optional cache cannot be written.
    }
  }

  #confirm(): void {
    if (!this.#pending || !this.route) return
    if (this.status(this.route) === 'checking') return
    this.#pending = false
    if (this.status(this.route) !== 'confirmed') return
    this.#finished = true
    this.selected.resolve(this.route)
  }

  async finish(): Promise<string | undefined> {
    if (this.#touched)
      return Promise.race([this.selected.promise, this.#more.promise.then(() => undefined)])
    this.#finished = true
    return undefined
  }
}
