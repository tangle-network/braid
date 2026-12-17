import type { AgentIntent, AgentQueue } from '../domain/agent-attention.js'
import type { AgentEntry, AgentSource } from '../ports/agent-attention.js'

/** A slow or unreachable host cannot hold the first available list behind its refresh. */
export class AgentQueueController {
  readonly #sources: readonly AgentSource[]
  readonly #changed: () => void
  readonly #entries = new Map<AgentSource, readonly AgentEntry[]>()
  readonly #loading = new Set<AgentSource>()
  readonly #failed = new Set<AgentSource>()
  readonly #abort = new AbortController()
  #items = new Map<string, AgentEntry>()
  #pending: Promise<void> | undefined
  #acting = false

  constructor(sources: readonly AgentSource[], changed: () => void) {
    this.#sources = sources
    this.#changed = changed
  }

  refresh(): Promise<void> {
    if (this.#pending) return this.#pending
    if (this.#abort.signal.aborted) return Promise.resolve()
    for (const source of this.#sources) this.#loading.add(source)
    this.#changed()
    this.#pending = Promise.all(
      this.#sources.map(async (source) => {
        try {
          this.#entries.set(source, await source.read(this.#abort.signal))
          this.#failed.delete(source)
        } catch {
          this.#failed.add(source)
          this.#entries.delete(source)
        } finally {
          this.#loading.delete(source)
          this.#items = new Map()
          for (const provider of this.#sources) {
            for (const entry of this.#entries.get(provider) ?? []) {
              if (!this.#items.has(entry.row.id)) this.#items.set(entry.row.id, entry)
            }
          }
          if (!this.#abort.signal.aborted) this.#changed()
        }
      }),
    ).then(() => {
      this.#pending = undefined
    })
    return this.#pending
  }

  view(): AgentQueue {
    const rows = [...this.#items.values()]
      .map(({ row }) => row)
      .sort((a, b) => {
        const priority = Number(b.state === 'needs-you') - Number(a.state === 'needs-you')
        if (priority) return priority
        if (a.state === 'needs-you') {
          const wait =
            (a.since ? Date.parse(a.since) : Infinity) - (b.since ? Date.parse(b.since) : Infinity)
          if (wait) return wait
        }
        return a.title.localeCompare(b.title) || a.id.localeCompare(b.id)
      })
    return {
      rows,
      loading: [...this.#loading].map((s) => s.name),
      unavailable: [...this.#failed].map((s) => s.name),
    }
  }

  async dispatch(intent: AgentIntent): Promise<string> {
    const entry = this.#items.get(intent.id)
    if (!entry?.row.actions.includes(intent.kind))
      throw new Error('This action is no longer available')
    if (this.#acting) throw new Error('An action is already in progress')
    this.#acting = true
    try {
      return await entry.act(intent)
    } finally {
      this.#acting = false
    }
  }

  async close(): Promise<void> {
    this.#abort.abort()
    await this.#pending
    await Promise.allSettled(this.#sources.map((source) => source.close?.()))
  }
}
