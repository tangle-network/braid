import { createHash } from 'node:crypto'
import { canonicalDigest } from '../domain/canonical.js'
import { redactSensitiveText } from '../domain/secret-sanitizer.js'
import type { AgentIntent, AgentQueue, AgentSourceIssue } from '../domain/agent-attention.js'
import { AgentActionDeclined, AgentSourceUnavailable } from '../ports/agent-attention.js'
import type {
  AgentEntry,
  AgentReceipt,
  AgentSource,
  PendingAgentReceipt,
} from '../ports/agent-attention.js'
import type { AgentOperation, AgentOperationStore } from '../ports/agent-operations.js'

/** The row changed after the operator looked, so a typed answer stays theirs to send. */
const OUTDATED = 'This action is no longer available. Nothing was sent; read the agent again.'

interface QueueItem {
  readonly entry: AgentEntry
  readonly source: AgentSource
  /** The reader that supplied a matched session and may own its terminal target. */
  readonly nativeSource?: AgentSource
}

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
    ...(lane.revision ? { revision: lane.revision } : {}),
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
function mergeLaneSessions(items: Map<string, QueueItem>): void {
  const groups = new Map<
    string,
    { 'fleet-lane'?: QueueItem; 'native-session'?: QueueItem; ambiguous?: boolean }
  >()
  for (const item of items.values()) {
    const key = item.entry.nativeSessionKey
    const source = item.entry.row.source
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
    items.set(lane.entry.row.id, {
      source: lane.source,
      nativeSource: session.source,
      entry: joinSession(lane.entry, session.entry),
    })
    items.delete(session.entry.row.id)
    aliases.set(session.entry.row.id, lane.entry.row.id)
  }
  if (!aliases.size) return
  // Group children under the surviving lane, including those whose parent is itself a child.
  for (const [id, item] of items) {
    const { row } = item.entry
    const parent = row.parentId && aliases.get(row.parentId)
    const supervisor = row.waitsOn?.kind === 'supervisor' && aliases.get(row.waitsOn.id)
    if (!parent && !supervisor) continue
    items.set(id, {
      ...item,
      entry: {
        ...item.entry,
        row: {
          ...row,
          ...(parent ? { parentId: parent } : {}),
          ...(supervisor ? { waitsOn: { kind: 'supervisor', id: supervisor } } : {}),
        },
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
  readonly #startedAt = Date.now()
  #items = new Map<string, QueueItem>()
  readonly #pending = new Map<AgentSource, Promise<void>>()
  #acting: Promise<string | PendingAgentReceipt> | undefined
  readonly #verifications = new Set<Promise<void>>()
  readonly #onReceipt: (message: string) => void
  readonly #operations: AgentOperationStore | undefined
  /** Sources asked about the operations an earlier console left behind. */
  readonly #recovered = new Set<AgentSource>()
  #recovering = false

  constructor(
    sources: readonly AgentSource[],
    changed: () => void,
    onReceipt: (message: string) => void = () => {},
    operations?: AgentOperationStore,
  ) {
    this.#operations = operations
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
      // Register the pending refresh before a source can complete or throw synchronously.
      const rows = await Promise.resolve().then(() => source.read(this.#abort.signal))
      this.#entries.set(source, rows)
      this.#failed.delete(source)
      if (this.#recovering) this.#recoverOnce(source)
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
      throw new AgentActionDeclined(OUTDATED)
    // Fleet owns answers and cancellation. Opening a matched lane also depends on the session
    // continuing to advertise the same terminal (or still lacking one for the Fleet fallback).
    const sources =
      intent.kind === 'open' && observed.nativeSource
        ? [observed.source, observed.nativeSource]
        : [observed.source]
    await Promise.all(
      sources.map(async (source) => {
        while (this.#pending.has(source)) await this.#pending.get(source)
        if (this.#abort.signal.aborted) throw new Error('Queue closed')
        const read = this.#read(source)
        this.#pending.set(source, read)
        await read
      }),
    )
    const current = this.#items.get(intent.id)
    if (
      this.#abort.signal.aborted ||
      current?.source !== observed.source ||
      current.nativeSource !== observed.nativeSource ||
      current.entry.row.binding !== intent.binding ||
      !current.entry.row.actions.includes(intent.kind)
    )
      throw new AgentActionDeclined(OUTDATED)
    if (intent.kind === 'open') return current.entry.act(intent, this.#abort.signal)
    // Without a receipt to read back, a saved ID could never settle.
    if (!this.#operations || !current.source.receipt) return this.#send(intent, current.entry)
    return this.#submit(intent, current, this.#operations)
  }

  async #send(
    intent: AgentIntent,
    entry: AgentEntry,
    next = 'Read the agent before you repeat it',
  ): Promise<string | PendingAgentReceipt> {
    try {
      return await entry.act(intent, this.#abort.signal)
    } catch (error) {
      if (error instanceof AgentActionDeclined) throw error
      const reason = error instanceof Error ? error.message : 'The source did not answer'
      throw new Error(`Delivery unknown: ${reason}. ${next} · ${intent.operationId}`)
    }
  }

  /** Saves the ID first, so an action that loses its answer is looked up later and never repeated. */
  async #submit(
    intent: AgentIntent,
    { entry, source }: QueueItem,
    operations: AgentOperationStore,
  ): Promise<string | PendingAgentReceipt> {
    if (intent.kind === 'open') throw new Error('Opening needs no receipt')
    let operation: AgentOperation = {
      id: intent.operationId,
      source: source.name,
      row: intent.id,
      title: entry.row.title,
      kind: intent.kind,
      at: new Date().toISOString(),
      digest: canonicalDigest([
        intent.kind,
        intent.id,
        entry.revision ?? null,
        intent.kind === 'answer' ? intent.text : null,
      ]),
    }
    const replaced: AgentOperation[] = []
    let repeated: AgentOperation | undefined
    for (const known of await operations.list()) {
      if (
        known.accepted ||
        known.source !== source.name ||
        known.row !== intent.id ||
        known.kind !== intent.kind
      )
        continue
      const receipt = await this.#lookup(source, known).catch(() => {
        throw new AgentActionDeclined('Delivery still unknown. Nothing was sent · ' + known.id)
      })
      if (receipt.state === 'absent') {
        // An attempt can still be late. Under the same ID it is this request's one effect; any other
        // request needs its own ID, or the late one would answer for it.
        if (known.digest === operation.digest && !known.spent) {
          repeated = known
          operation = { ...operation, id: known.id }
        } else replaced.push(known)
        continue
      }
      await this.#resolveEarlier(known, receipt, operations)
    }
    try {
      await operations.save(operation)
    } catch {
      throw new AgentActionDeclined("Could not save this action's ID. Nothing was sent.")
    }
    try {
      const result = await this.#send(
        { ...intent, operationId: operation.id },
        entry,
        'Repeat it to check first',
      )
      for (const known of replaced) await operations.save({ ...known, replaced: true })
      if (typeof result === 'string') {
        await operations.remove(operation.id)
        return result
      }
      await operations.save({ ...operation, accepted: true })
      return {
        message: result.message,
        verify: async (signal) => {
          const receipt = await result.verify(signal)
          if (receipt) await operations.remove(operation.id)
          return receipt
        },
      }
    } catch (error) {
      if (!(error instanceof AgentActionDeclined)) throw error
      if (repeated === undefined) {
        await operations.remove(operation.id)
        throw error
      }
      // The decline speaks for this attempt. The first one has the same ID, and it can have arrived
      // meanwhile or still arrive.
      const { id, kind } = repeated
      const receipt = await this.#lookup(source, repeated).catch(() => undefined)
      if (receipt !== undefined && receipt.state !== 'absent')
        await this.#resolveEarlier(repeated, receipt, operations)
      else await operations.save(error.spent ? { ...repeated, spent: true } : repeated)
      if (receipt === undefined)
        throw new AgentActionDeclined(
          `Unknown whether your earlier ${kind} arrived. This one was not sent; repeat it to check first · ${id}`,
        )
      throw error
    }
  }

  /** Keeps or forgets an earlier action as its receipt says, and names one that had its effect. */
  async #resolveEarlier(
    known: AgentOperation,
    receipt: AgentReceipt,
    operations: AgentOperationStore,
  ): Promise<void> {
    if (receipt.state === 'accepted') await operations.save({ ...known, accepted: true })
    else await operations.remove(known.id)
    // The agent may ask something else by now, so the operator decides whether this one goes too.
    if (receipt.state === 'settled' || receipt.state === 'accepted')
      throw new AgentActionDeclined(
        `Your earlier ${known.kind}: ${receipt.message}. This one was not sent · ${known.id}`,
      )
  }

  async #lookup(source: AgentSource, operation: AgentOperation): Promise<AgentReceipt> {
    if (!source.receipt) throw new Error('This source keeps no receipts')
    return source.receipt(operation, this.#abort.signal)
  }

  /**
   * Reports what became of the actions an earlier console submitted. It never sends one again. Call
   * it once receipts can be shown: a record is deleted only after its outcome was reported.
   */
  recover(): void {
    this.#recovering = true
    for (const source of this.#entries.keys()) this.#recoverOnce(source)
  }

  #recoverOnce(source: AgentSource): void {
    if (!this.#operations || !source.receipt || this.#recovered.has(source)) return
    this.#recovered.add(source)
    this.#follow(this.#recover(source, this.#operations))
  }

  async #recover(source: AgentSource, operations: AgentOperationStore): Promise<void> {
    for (const operation of await operations.list()) {
      if (operation.source !== source.name || Date.parse(operation.at) >= this.#startedAt) continue
      const what = `${operation.title} · earlier ${operation.kind}: `
      const receipt = await this.#lookup(source, operation).catch(() => undefined)
      if (this.#abort.signal.aborted) return
      // Its delivery was reported open when the producer took it; the next news is the outcome.
      if (receipt?.state === 'accepted' && operation.accepted) continue
      // The operator sent or decided something else instead; only its late arrival is news.
      if (receipt?.state === 'absent' && (operation.replaced || operation.spent)) continue
      this.#onReceipt(
        what +
          (receipt === undefined
            ? 'delivery unknown, its source did not answer'
            : receipt.state === 'absent'
              ? 'it never arrived. Repeat it to send'
              : receipt.message) +
          ' · ' +
          operation.id,
      )
      if (receipt?.state === 'accepted') await operations.save({ ...operation, accepted: true })
      else if (receipt && receipt.state !== 'absent') await operations.remove(operation.id)
    }
  }

  #follow(work: Promise<void>): void {
    const followed = work
      .catch(() => {})
      .finally(() => {
        this.#verifications.delete(followed)
      })
    this.#verifications.add(followed)
  }

  async dispatch(intent: AgentIntent): Promise<string> {
    if (intent.kind === 'answer' && redactSensitiveText(intent.text) !== intent.text)
      throw new Error('Message withheld. Use a credential reference or the protected interaction.')
    if (intent.kind === 'answer' && this.#items.get(intent.id)?.entry.row.answerSecret)
      throw new Error('This answer is secret. Open the agent and type it there.')
    if (this.#acting) throw new Error('An action is already in progress')
    this.#acting = this.#currentAction(intent)
    try {
      const result = await this.#acting
      if (typeof result === 'string') return result
      this.#follow(
        result.verify(this.#abort.signal).then((receipt) => {
          if (receipt && !this.#abort.signal.aborted) this.#onReceipt(receipt)
        }),
      )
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
