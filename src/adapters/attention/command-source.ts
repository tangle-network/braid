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
import type { AgentEntry, AgentSource } from '../../ports/agent-attention.js'
import { readAttentionProgram } from './reader.js'
import { runSourceCommand, openTerminal, type AgentHost } from './commands.js'

// Bound the synchronous projection and subsequent sorting work before visiting any source rows.
const MAX_ATTENTION_ITEMS_PER_SOURCE = 2048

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
  const commands = (Array.isArray(v.actions) ? v.actions : [])
    .map((a) => action(source, a, readOnly))
    .filter((a) => a !== undefined)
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
    actions: commands.map((c) => c.kind),
  }
  return {
    ...(nativeSessionKey ? { nativeSessionKey } : {}),
    row,
    async act(intent, signal) {
      const command = commands.find((c) => c.kind === intent.kind)
      if (!command) throw new Error('Action is unavailable')
      if (intent.kind === 'open') return openTerminal(host, command.program, command.args, signal)
      if (intent.kind === 'cancel') {
        const result = await runSourceCommand(
          host,
          'fleet',
          [...command.args, '--reason', 'Cancelled from Braid'],
          { timeout: 120_000, signal },
        )
        if (result.code !== 0) throw new Error('Fleet declined or could not confirm the stop')
        return 'Fleet confirmed the stop'
      }
      if (intent.kind !== 'answer') throw new Error('Unsupported action')
      const { output } = await runSourceCommand(
        host,
        'fleet',
        [...command.args, '--id', intent.operationId, '--json'],
        { input: intent.text, timeout: 120_000, signal },
      )
      let receipt: Record<string, unknown> = {}
      try {
        receipt = object(JSON.parse(output))
      } catch {}
      if (receipt.id !== intent.operationId || receipt.accepted !== true)
        throw new Error('Fleet returned no matching receipt for ' + intent.operationId)
      const state = attentionText(receipt.state, 32)
      const verified =
        ['IN_TRANSCRIPT', 'READ', 'ACTED'].includes(state) ||
        (state === 'ACCEPTED' &&
          receipt.delivery === 'bridge_accepted' &&
          object(receipt.receipt).transport === 'bridge')
      if (verified) return 'Fleet receipt ' + state + ' · ' + intent.operationId
      return {
        message: 'Delivery unconfirmed ' + state + ' · ' + intent.operationId,
        async verify(signal: AbortSignal) {
          // A read-only lookup follows the one accepted send. Never enqueue or retry its body.
          for (const seconds of [2, 4, 8, 16, 30, 30, 30]) {
            await delay(seconds * 1000, undefined, { signal })
            const result = await runSourceCommand(
              host,
              'fleet',
              ['messages', '--id', intent.operationId, '--json'],
              { signal },
            )
            if (result.code !== 0) continue
            const rows: unknown = JSON.parse(result.output)
            if (!Array.isArray(rows)) continue
            const receipt = rows.map(object).find((record) => record.id === intent.operationId)
            if (!receipt) continue
            if (receipt.withdrawn_ns) return 'Fleet withdrew the answer · ' + intent.operationId
            const confirmed = receipt.acted_ns
              ? 'ACTED'
              : receipt.read_ns
                ? 'READ'
                : receipt.confirmed_ns && receipt.state === 'confirmed'
                  ? 'CONFIRMED'
                  : undefined
            if (confirmed)
              return row.title + ' · Fleet receipt ' + confirmed + ' · ' + intent.operationId
          }
          return undefined
        },
      }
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
  }
}
