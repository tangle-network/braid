import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { oneLine } from '../../domain/text.js'
import {
  attentionStates,
  type AgentAction,
  type AgentAnswerEffect,
  type AgentWaitRecipient,
  type AgentAttentionState,
} from '../../domain/agent-attention.js'
import { redactSensitiveText } from '../../domain/secret-sanitizer.js'
import {
  AgentActionDeclined,
  type AgentEntry,
  type AgentReceipt,
  type AgentSource,
  type PendingAgentReceipt,
} from '../../ports/agent-attention.js'
import type { AgentOperation } from '../../ports/agent-operations.js'
import { readAttentionProgram } from './reader.js'
import { runSourceCommand, openTerminal, type AgentHost } from './commands.js'

// Bound the synchronous projection and subsequent sorting work before visiting any source rows.
const MAX_ATTENTION_ITEMS_PER_SOURCE = 2048

/** `fleet send` and `fleet stop`: the lane is no longer what the operator saw. Final for the ID. */
const CHANGED = 76
/** `fleet send` with a revision: no such lane, or no route to it. Final for the ID too. */
const REFUSED = [64, 69]
/** `fleet stop` when it cannot find the lane, or did not see it end. */
const STOP_FAILED = 1
const changed = 'The agent changed after you looked. Nothing was sent; read it again.'
/** ssh's own exit status when the connection fails. */
const SSH_LOST = 255

type Source = 'native-session' | 'fleet-lane'
type Command = {
  readonly kind: AgentAction
  readonly effect?: AgentAnswerEffect
  readonly program: string
  readonly args: readonly string[]
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function attentionText(value: unknown, limit: number): string {
  return typeof value === 'string' ? (oneLine(redactSensitiveText(value), limit) ?? '') : ''
}

function target(value: unknown): value is string {
  return typeof value === 'string' && /^[\w%@][\w.:%@/-]{0,255}$/u.test(value)
}

// Treat source argv as capabilities. Reconstruct each supported action from its narrow grammar.
function action(source: Source, value: unknown, readOnly: boolean): Command | undefined {
  const { kind, via, argv, effect } = object(value)
  if (!Array.isArray(argv)) return
  const flags = argv.slice(2, -2)
  if (
    kind === 'open' &&
    argv[0] === 'tmux' &&
    ['attach', 'attach-session'].includes(argv[1]) &&
    argv.at(-2) === '-t' &&
    target(argv.at(-1)) &&
    (argv.length === 4 || (argv.length === 5 && flags[0] === '-r'))
  ) {
    return {
      kind,
      program: 'tmux',
      args: [
        'attach-session',
        ...(readOnly || flags.includes('-r') ? ['-r'] : []),
        '-t',
        argv.at(-1),
      ],
    }
  }
  if (readOnly && kind !== 'open') return
  if (source !== 'fleet-lane' || argv[0] !== 'fleet' || !target(argv[2]) || argv.length !== 3)
    return
  if (kind === 'open' && argv[1] === 'watch')
    return { kind, program: 'fleet', args: ['watch', argv[2]] }
  if (kind === 'answer' && via === 'fleet-send' && argv[1] === 'send')
    return {
      kind,
      program: 'fleet',
      args: ['send', argv[2]],
      ...(effect === 'answers-question' || effect === 'follow-up' || effect === 'steer'
        ? { effect }
        : {}),
    }
  if (kind === 'cancel' && via === 'fleet-stop' && argv[1] === 'stop')
    return { kind, program: 'fleet', args: ['stop', argv[2]] }
  return
}

function record(output: string): Record<string, unknown> {
  try {
    return object(JSON.parse(output))
  } catch {
    return {}
  }
}

/** One start of an agent. A lane started again under the same name has another one. */
const RUN_ID = /^run_[\da-f]{32}$/u

function isRunId(value: unknown): value is string {
  return typeof value === 'string' && RUN_ID.test(value)
}

/**
 * Whether Fleet still lists the lane of a stop. Two run IDs settle that. Otherwise its row or its
 * target can change while the lane lives on, so one match is enough. A list that cannot be read
 * leaves the lane there.
 */
async function isListed(
  host: AgentHost,
  row: string,
  target: unknown,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const rows: unknown = JSON.parse(await readAttentionProgram(host, true, signal))
    if (!Array.isArray(rows)) return true
    return rows.map(object).some(({ id, actions }) => {
      const offered = (Array.isArray(actions) ? actions : []).map(object)
      const argv = offered.find(({ kind }) => kind === 'cancel')?.argv
      const listed: unknown = Array.isArray(argv) ? argv[2] : undefined
      if (isRunId(listed) && isRunId(target)) return listed === target
      return id === row || (listed !== undefined && listed === target)
    })
  } catch {
    return true
  }
}

/** What Fleet's journal says about one send or stop. It reads; it never sends or stops anything. */
async function fleetReceipt(
  host: AgentHost,
  { id, kind, row }: Pick<AgentOperation, 'id' | 'kind' | 'row'>,
  signal: AbortSignal,
): Promise<AgentReceipt> {
  const args = kind === 'answer' ? ['messages', '--id', id, '--json'] : ['operation', id, '--json']
  const { code, output } = await runSourceCommand(host, 'fleet', args, { signal })
  if (code === 4) return { state: 'absent', message: 'Fleet never received it' }
  // An older Fleet has no operation command, and its stop took no ID.
  if (code === 2 && kind === 'cancel')
    return { state: 'untracked', message: 'This Fleet keeps no stop receipts' }
  if (code !== 0) throw new Error('Fleet could not look up ' + id)
  if (kind === 'cancel') {
    const { id: known, state, target } = record(output)
    if (known !== id) throw new Error('Fleet returned another receipt for ' + id)
    if (state === 'refused') return { state: 'declined', message: 'Fleet refused the stop' }
    // Some versions record a stop although they could not see the lane end, so the list decides. A
    // stop that died after it ended the lane never gets another record than `unknown`.
    const ended =
      state === 'stopped'
        ? 'Fleet confirmed the stop'
        : state === 'unknown'
          ? 'The lane is gone; Fleet did not record the end'
          : undefined
    return ended && !(await isListed(host, row, target, signal))
      ? { state: 'settled', message: ended }
      : { state: 'accepted', message: 'Fleet cannot tell yet whether the stop finished' }
  }
  const rows: unknown = JSON.parse(output)
  const found = (Array.isArray(rows) ? rows : []).map(object).find((row) => row.id === id)
  if (!found) throw new Error('Fleet returned no receipt for ' + id)
  if (found.withdrawn_ns) return { state: 'declined', message: 'Fleet withdrew the answer' }
  const confirmed = found.acted_ns
    ? 'ACTED'
    : found.read_ns
      ? 'READ'
      : found.confirmed_ns && found.state === 'confirmed'
        ? 'CONFIRMED'
        : undefined
  return confirmed
    ? { state: 'settled', message: 'Fleet receipt ' + confirmed }
    : { state: 'accepted', message: 'Fleet accepted it; delivery is unconfirmed' }
}

function waitRecipient(
  v: Record<string, unknown>,
  source: Source,
): AgentWaitRecipient | null | undefined {
  if (v.waitsOn === null) return null
  const recipient = object(v.waitsOn)
  if (recipient.kind === 'owner') return { kind: 'owner' }
  if (
    recipient.kind === 'supervisor' &&
    typeof recipient.id === 'string' &&
    recipient.id &&
    attentionText(recipient.id, 512) === recipient.id
  )
    return { kind: 'supervisor', id: recipient.id }
  if (v.waitsOn !== undefined) return undefined
  if (v.state !== 'needs-you') return null
  if (source === 'native-session') {
    if (
      typeof v.parentId === 'string' &&
      v.parentId &&
      attentionText(v.parentId, 512) === v.parentId
    )
      return { kind: 'supervisor', id: v.parentId }
    if (
      v.parentId === null &&
      typeof v.lastHumanAt === 'string' &&
      Number.isFinite(Date.parse(v.lastHumanAt))
    )
      return { kind: 'owner' }
  }
  return undefined
}

function entry(
  host: AgentHost,
  source: Source,
  raw: unknown,
  readOnly: boolean,
): AgentEntry | undefined {
  const v = object(raw)
  if (
    v.schema !== 'attention/0' ||
    v.source !== source ||
    typeof v.id !== 'string' ||
    v.id.length > 512 ||
    !v.id ||
    attentionText(v.id, 512) !== v.id ||
    !attentionStates.includes(v.state as AgentAttentionState)
  )
    return
  // A Fleet that reports revisions also checks them, and answers a stop by its operation ID.
  const revision =
    typeof v.revision === 'string' && /^[\w-]{1,128}$/u.test(v.revision) ? v.revision : undefined
  // An older Fleet has no such field. An empty one means that Fleet cannot tell this prompt from the
  // next, so nothing is decided from here: the operator opens the lane.
  const openOnly = v.revision !== undefined && revision === undefined
  const commands = (Array.isArray(v.actions) ? v.actions : [])
    .map((a) => action(source, a, readOnly))
    .filter((a) => a !== undefined)
    .filter((a) => a.kind === 'open' || !openOnly)
    // The mark wins over an offered answer: a message would store the secret on the way.
    .filter((a) => a.kind !== 'answer' || v.answerSecret !== true)
  const answerEffect = commands.find((command) => command.kind === 'answer')?.effect
  const since =
    typeof v.since === 'string' && Number.isFinite(Date.parse(v.since))
      ? new Date(v.since).toISOString()
      : null
  const waitsOn = waitRecipient(v, source)
  // Only a native session with no supervisor reports a time the owner typed. Fleet cannot tell who
  // wrote into a lane, and a lead's send or steer reads as human input, so lane rows carry none.
  const ownerRepliedAt =
    source === 'native-session' &&
    waitsOn?.kind === 'owner' &&
    typeof v.lastHumanAt === 'string' &&
    Number.isFinite(Date.parse(v.lastHumanAt))
      ? new Date(v.lastHumanAt).toISOString()
      : undefined
  const nativeSessionId =
    typeof v.nativeSessionId === 'string' &&
    v.nativeSessionId &&
    attentionText(v.nativeSessionId, 512) === v.nativeSessionId
      ? v.nativeSessionId
      : undefined
  const nativeSessionKey =
    nativeSessionId &&
    typeof v.place === 'string' &&
    v.place &&
    attentionText(v.place, 100) === v.place
      ? JSON.stringify([host.ssh ?? null, v.place, nativeSessionId])
      : undefined
  const evidence = object(v.evidence)
  const path = attentionText(evidence.path, 1024)
  const at =
    typeof evidence.at === 'number' && Number.isSafeInteger(evidence.at) && evidence.at >= 0
      ? evidence.at
      : attentionText(evidence.at, 100)
  const row = {
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(path && (at || at === 0) ? { evidence: { path, at } } : {}),
    ...(waitsOn !== undefined ? { waitsOn } : {}),
    id: v.id,
    binding: createHash('sha256')
      .update(
        JSON.stringify([
          host.ssh ?? null,
          source,
          v.id,
          v.nativeSessionId ?? null,
          v.state,
          v.reason,
          since,
          v.summary,
          object(v.evidence).at,
          object(v.evidence).path,
          waitsOn,
          commands,
          revision ?? null,
          v.answerSecret === true,
        ]),
      )
      .digest('hex'),
    ...(typeof v.parentId === 'string' ? { parentId: attentionText(v.parentId, 512) } : {}),
    source,
    place: host.ssh
      ? attentionText(v.place, 100) === host.ssh
        ? host.ssh
        : (attentionText(v.place, 100) || 'remote') + ' via ' + host.ssh
      : attentionText(v.place, 100) || host.place,
    title: attentionText(v.title, 80) || attentionText(v.project, 80) || source,
    state: v.state as AgentAttentionState,
    reason: attentionText(v.reason, 60),
    since,
    ...(ownerRepliedAt ? { ownerRepliedAt } : {}),
    summary: attentionText(v.summary, 200),
    ...(answerEffect ? { answerEffect } : {}),
    ...(v.answerSecret === true ? { answerSecret: true as const } : {}),
    actions: commands.map((c) => c.kind),
  }
  return {
    ...(nativeSessionKey ? { nativeSessionKey } : {}),
    ...(revision ? { revision } : {}),
    row,
    async act(intent, signal) {
      const command = commands.find((c) => c.kind === intent.kind)
      if (!command) throw new Error('Action is unavailable')
      if (intent.kind === 'open') return openTerminal(host, command.program, command.args, signal)
      const operation = { id: intent.operationId, kind: intent.kind, row: row.id }
      const observed = revision ? ['--if-revision', revision] : []
      const pending = (message: string): PendingAgentReceipt => ({
        message: message + ' · ' + intent.operationId,
        async verify(signal) {
          // Read-only lookups follow the one action. Never enqueue a body or stop anything again.
          for (const seconds of [2, 4, 8, 16, 30, 30, 30]) {
            await delay(seconds * 1000, undefined, { signal })
            const found = await fleetReceipt(host, operation, signal).catch(() => undefined)
            if (found?.state === 'settled' || found?.state === 'declined')
              return row.title + ' · ' + found.message + ' · ' + intent.operationId
          }
          return undefined
        },
      })
      if (intent.kind === 'cancel') {
        const result = await runSourceCommand(
          host,
          'fleet',
          [
            ...command.args,
            '--reason',
            'Cancelled from Braid',
            ...(revision ? ['--id', intent.operationId, ...observed] : []),
          ],
          { timeout: 120_000, signal },
        )
        if (result.code === CHANGED) throw new AgentActionDeclined(changed, true)
        if (!revision) {
          if (result.code !== 0 || (await isListed(host, row.id, command.args[1], signal)))
            throw new Error('Fleet declined or could not confirm the stop')
          return 'Fleet confirmed the stop'
        }
        if (result.code === SSH_LOST) throw new Error('The connection ended before Fleet answered')
        // The exit status alone never says that the lane ended.
        const { state, message } = await fleetReceipt(host, operation, signal)
        if (state === 'settled') return message + ' · ' + intent.operationId
        if (state === 'accepted') return pending(message)
        if (state === 'untracked') throw new Error(message)
        throw state === 'absent'
          ? new AgentActionDeclined('Fleet did not take the stop', result.code === STOP_FAILED)
          : new AgentActionDeclined(message)
      }
      if (intent.kind !== 'answer') throw new Error('Unsupported action')
      const { code, output } = await runSourceCommand(
        host,
        'fleet',
        [...command.args, '--id', intent.operationId, ...observed, '--json'],
        { input: intent.text, timeout: 120_000, signal },
      )
      if (code === CHANGED) throw new AgentActionDeclined(changed, true)
      const receipt = record(output)
      if (receipt.id !== intent.operationId || receipt.accepted !== true) {
        // Fleet itself ended, so an ID it does not know was never sent. A lost connection proves nothing.
        if (code !== 0 && code !== SSH_LOST) {
          const { state, message } = await fleetReceipt(host, operation, signal)
          if (state === 'absent')
            throw new AgentActionDeclined(
              'Fleet did not accept the message',
              revision !== undefined && REFUSED.includes(code),
            )
          if (state === 'settled') return message + ' · ' + intent.operationId
        }
        throw new Error('Fleet returned no matching receipt')
      }
      const state = attentionText(receipt.state, 32)
      const verified =
        ['IN_TRANSCRIPT', 'READ', 'ACTED'].includes(state) ||
        (state === 'ACCEPTED' &&
          receipt.delivery === 'bridge_accepted' &&
          object(receipt.receipt).transport === 'bridge')
      if (verified) return 'Fleet receipt ' + state + ' · ' + intent.operationId
      return pending('Delivery unconfirmed ' + state)
    },
  }
}

export function commandSource(host: AgentHost, source: Source, readOnly: boolean): AgentSource {
  const fleet = source === 'fleet-lane'
  return {
    name: host.place + ' ' + (fleet ? 'fleet' : 'sessions'),
    async read(signal) {
      const values: unknown = JSON.parse(await readAttentionProgram(host, fleet, signal))
      if (!Array.isArray(values) || values.length > MAX_ATTENTION_ITEMS_PER_SOURCE)
        throw new Error('Invalid or oversized attention list')
      return values.flatMap((value) => {
        const item = entry(host, source, value, readOnly)
        return item ? [item] : []
      })
    },
    ...(fleet
      ? {
          receipt: (operation: AgentOperation, signal: AbortSignal) =>
            fleetReceipt(host, operation, signal),
        }
      : {}),
  }
}
