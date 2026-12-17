import { createHash } from 'node:crypto'
import { redactSensitiveText } from '../domain/secret-sanitizer.js'
import type { AgentIntent, AgentQueue, AgentSourceIssue } from '../domain/agent-attention.js'
import { AgentSourceUnavailable } from '../ports/agent-attention.js'
import type { AgentEntry, AgentSource, PendingAgentReceipt } from '../ports/agent-attention.js'

/** Fleet owns the lane's recipient and controls. Native evidence can supply the terminal. */
function joinSession(lane: AgentEntry, session: AgentEntry): AgentEntry {
  const nativeOpen = session.row.actions.includes('open')
  const { id, title, state, reason, summary, since, evidence } = session.row
  const openSource = nativeOpen
    ? 'native-session'
    : lane.row.actions.includes('open')
      ? 'fleet-lane'
      : undefined
  const binding = createHash('sha256')
    .update(JSON.stringify([lane.nativeSessionKey, lane.row.binding, session.row.binding]))
    .digest('hex')
  return {
    row: {
      ...lane.row,
      binding,
      nativeSession: {
        id,
        title,
        state,
        reason,
        summary,
        since,
        ...(evidence ? { evidence } : {}),
        ...(openSource ? { openSource } : {}),
      },
      actions:
        nativeOpen && !lane.row.actions.includes('open')
          ? ['open', ...lane.row.actions]
          : lane.row.actions,
    },
    act(intent, signal) {
      const target = intent.kind === 'open' && nativeOpen ? session : lane
      return target.act({ ...intent, id: target.row.id, binding: target.row.binding }, signal)
    },
  }
}

/** Join only one-to-one, same-host identities. Ambiguous rows keep their original controls. */
function mergeLaneSessions(items: Map<string, AgentEntry>): void {
  const groups = new Map<
    string,
    { 'fleet-lane'?: AgentEntry; 'native-session'?: AgentEntry; ambiguous?: boolean }
  >()
  for (const item of items.values()) {
    const key = item.nativeSessionKey
    const source = item.row.source
    if (!key || (source !== 'fleet-lane' && source !== 'native-session')) continue
    const group = groups.get(key) ?? {}
    if (group[source]) group.ambiguous = true
    group[source] = item
    groups.set(key, group)
  }
  const aliases = new Map<string, string>()
  for (const group of groups.values()) {
    const lane = group['fleet-lane']
    const session = group['native-session']
    if (!lane || !session || group.ambiguous) continue
    items.set(lane.row.id, joinSession(lane, session))
    items.delete(session.row.id)
    aliases.set(session.row.id, lane.row.id)
  }
  if (!aliases.size) return
  // Group children under the surviving lane, including those whose parent is itself a child.
  for (const [id, item] of items) {
    const parent = item.row.parentId && aliases.get(item.row.parentId)
    const supervisor = item.row.waitsOn?.kind === 'supervisor' && aliases.get(item.row.waitsOn.id)
    if (!parent && !supervisor) continue
    items.set(id, {
      ...item,
      row: {
        ...item.row,
        ...(parent ? { parentId: parent } : {}),
        ...(supervisor ? { waitsOn: { kind: 'supervisor', id: supervisor } } : {}),
      },
    })
  }
}

/** A slow or unreachable host cannot hold the first available list behind its refresh. */
export class AgentQueueController {
  readonly #sources: readonly AgentSource[]
  readonly #changed: () => void
  readonly #entries = new Map<AgentSource, readonly AgentEntry[]>()
  readonly #loading = new Set<AgentSource>()
  readonly #failed = new Map<AgentSource, AgentSourceIssue>()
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
    } catch (error) {
      const issue = error instanceof AgentSourceUnavailable ? error : undefined
      this.#failed.set(source, {
        name: source.name,
        reason: issue?.message ?? 'Could not read this source',
        ...(issue?.command ? { command: issue.command } : {}),
      })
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
      mergeLaneSessions(this.#items)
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
    const sourceIssues = this.#sources.flatMap((s) => this.#failed.get(s) ?? [])
    return {
      rows,
      loading: [...this.#loading].map((s) => s.name),
      unavailable: sourceIssues.map((s) => s.name),
      sourceIssues,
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
