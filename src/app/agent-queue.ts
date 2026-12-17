import { redactSensitiveText } from '../domain/secret-sanitizer.js'
import type { AgentIntent, AgentQueue } from '../domain/agent-attention.js'
import type { AgentEntry, AgentSource, PendingAgentReceipt } from '../ports/agent-attention.js'

/** A slow or unreachable host cannot hold the first available list behind its refresh. */
export class AgentQueueController {
  readonly #sources: readonly AgentSource[]
  readonly #changed: () => void
  readonly #entries = new Map<AgentSource, readonly AgentEntry[]>()
  readonly #loading = new Set<AgentSource>()
  readonly #failed = new Set<AgentSource>()
  readonly #abort = new AbortController()
  #items = new Map<string, { entry: AgentEntry; source: AgentSource }>()
  readonly #pending = new Map<AgentSource, Promise<void>>()
  #acting: Promise<string | PendingAgentReceipt> | undefined
  readonly #verifications = new Set<Promise<void>>()
  readonly #onReceipt: (message: string) => void

  constructor(
    sources: readonly AgentSource[],
    changed: () => void,
    onReceipt: (message: string) => void = () => {},
  ) {
    this.#sources = sources
    this.#changed = changed
    this.#onReceipt = onReceipt
  }

  refresh(): Promise<void> {
    if (this.#abort.signal.aborted) return Promise.resolve()
    for (const source of this.#sources) {
      if (this.#pending.has(source)) continue
      this.#loading.add(source)
      this.#pending.set(source, this.#read(source))
    }
    this.#changed()
    return Promise.all(this.#pending.values()).then(() => undefined)
  }

  async #read(source: AgentSource): Promise<void> {
    try {
      this.#entries.set(source, await source.read(this.#abort.signal))
      this.#failed.delete(source)
    } catch {
      this.#failed.add(source)
      this.#entries.delete(source)
    } finally {
      this.#loading.delete(source)
      this.#pending.delete(source)
      this.#items = new Map()
      for (const provider of this.#sources) {
        for (const entry of this.#entries.get(provider) ?? []) {
          if (!this.#items.has(entry.row.id))
            this.#items.set(entry.row.id, { entry, source: provider })
        }
      }
      if (!this.#abort.signal.aborted) this.#changed()
    }
  }

  view(): AgentQueue {
    const rows = [...this.#items.values()]
      .map(({ entry }) => entry.row)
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

  async #currentAction(intent: AgentIntent): Promise<string | PendingAgentReceipt> {
    const observed = this.#items.get(intent.id)
    if (!observed || observed.entry.row.binding !== intent.binding)
      throw new Error('This action is no longer available')
    // An answer may have been composed before another operator resolved the question.
    // Check only its own source; an unrelated slow host must not delay dispatch.
    await this.#pending.get(observed.source)
    if (this.#abort.signal.aborted) throw new Error('Queue closed')
    const read = this.#read(observed.source)
    this.#pending.set(observed.source, read)
    await read
    const current = this.#items.get(intent.id)
    if (
      this.#abort.signal.aborted ||
      current?.source !== observed.source ||
      current.entry.row.binding !== intent.binding ||
      !current.entry.row.actions.includes(intent.kind)
    )
      throw new Error('This action is no longer available')
    return current.entry.act(intent, this.#abort.signal)
  }

  async dispatch(intent: AgentIntent): Promise<string> {
    if (intent.kind === 'answer' && redactSensitiveText(intent.text) !== intent.text)
      throw new Error('Message withheld. Use a credential reference or the protected interaction.')
    if (this.#acting) throw new Error('An action is already in progress')
    this.#acting = this.#currentAction(intent)
    try {
      const result = await this.#acting
      if (typeof result === 'string') return result
      const confirmation = result
        .verify(this.#abort.signal)
        .then((receipt) => {
          if (receipt && !this.#abort.signal.aborted) this.#onReceipt(receipt)
        })
        .catch(() => {})
        .finally(() => this.#verifications.delete(confirmation))
      this.#verifications.add(confirmation)
      return result.message
    } finally {
      this.#acting = undefined
    }
  }

  async close(): Promise<void> {
    this.#abort.abort()
    await Promise.allSettled([...this.#pending.values(), this.#acting, ...this.#verifications])
    await Promise.allSettled(this.#sources.map((source) => source.close?.()))
  }
}
