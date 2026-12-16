import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import {
  ensurePrivateDirectory,
  readNoFollow,
  replacePrivateFile,
} from '../adapters/persistence/safe-file.js'
import { defaultBraidDataDirectory } from '../bin/state-path.js'
import { redactSensitiveText } from '../domain/secret-sanitizer.js'

export interface CatalogChoice {
  readonly route: string
  readonly checking?: boolean
  readonly problem?: string
}

const packaged = [
  'opencode/tangle-router/glm-5.3',
  'opencode/opencode/big-pickle',
  'codex/default',
  'claude-code/default',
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

function previousRoutes(): string[] {
  try {
    const bytes = readNoFollow(cachePath(), 128 * 1024)
    if (bytes) {
      const rows: unknown = JSON.parse(bytes.toString('utf8'))
      if (Array.isArray(rows)) {
        const routes = rows
          .slice(0, maxChoices)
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
  readonly routes = previousRoutes()
  readonly selected = Promise.withResolvers<string>()
  #live: Map<string, CatalogChoice> | undefined
  #focus = 0
  #pending = false
  #touched = false
  #finished = false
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
  get opening() {
    return this.#finished
  }

  status(route: string): string {
    if (!this.#live) return 'checking'
    const row = this.#live.get(route)
    if (!row) return 'unavailable · absent from Bridge catalog'
    if (row.checking) return 'checking'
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
    this.#finished = true
    this.#more.resolve()
    this.#pending = false
    this.requestRender?.()
  }

  update(choices: readonly CatalogChoice[]): void {
    const rows = choices.filter((row) => safeRoute(row.route))
    this.#live = new Map(rows.map((row) => [row.route, row]))
    for (const row of rows.slice(0, maxChoices))
      if (!this.routes.includes(row.route)) this.routes.push(row.route)
    this.#confirm()
    this.requestRender?.()
    if (rows.length === 0) return
    try {
      const path = cachePath()
      ensurePrivateDirectory(dirname(path))
      replacePrivateFile(
        path,
        JSON.stringify(
          rows
            .slice(0, maxChoices)
            .map((row) => ({ route: row.route, ready: !row.problem && !row.checking })),
        ),
        { overwrite: true },
      )
    } catch {
      // Discovery remains usable when the optional cache cannot be written.
    }
  }

  #confirm(): void {
    if (!this.#pending || !this.#live || !this.route) return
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
