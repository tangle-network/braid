import { oneLine } from '../../domain/text.js'
import {
  attentionStates,
  type AgentAction,
  type AgentAttentionState,
} from '../../domain/agent-attention.js'
import { redactSensitiveText } from '../../domain/secret-sanitizer.js'
import type { AgentEntry, AgentSource } from '../../ports/agent-attention.js'
import { runSourceCommand, openTerminal, type AgentHost } from './commands.js'

type Source = 'native-session' | 'fleet-lane'
type Command = {
  readonly kind: AgentAction
  readonly program: string
  readonly args: readonly string[]
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function attentionText(value: unknown, limit: number): string {
  return typeof value === 'string' ? oneLine(redactSensitiveText(value), limit) ?? '' : ''
}

function target(value: unknown): value is string {
  return typeof value === 'string' && /^[\w%@][\w.:%@/-]{0,255}$/u.test(value)
}

// Treat source argv as capabilities. Reconstruct each supported action from its narrow grammar.
function action(source: Source, value: unknown): Command | undefined {
  const { kind, via, argv } = object(value)
  if (!Array.isArray(argv)) return
  if (
    kind === 'open' &&
    argv.length === 4 &&
    argv[0] === 'tmux' &&
    ['attach', 'attach-session'].includes(argv[1]) &&
    argv[2] === '-t' &&
    target(argv[3])
  )
    return { kind, program: 'tmux', args: ['attach-session', '-t', argv[3]] }
  if (source !== 'fleet-lane' || argv[0] !== 'fleet' || !target(argv[2]) || argv.length !== 3)
    return
  if (kind === 'open' && argv[1] === 'watch')
    return { kind, program: 'fleet', args: ['watch', argv[2]] }
  if (kind === 'answer' && via === 'fleet-send' && argv[1] === 'send')
    return { kind, program: 'fleet', args: ['send', argv[2]] }
  if (kind === 'cancel' && via === 'fleet-stop' && argv[1] === 'stop')
    return { kind, program: 'fleet', args: ['stop', argv[2]] }
  return
}

function entry(host: AgentHost, source: Source, raw: unknown): AgentEntry | undefined {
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
    .map((a) => action(source, a))
    .filter((a) => a !== undefined)
  const since =
    typeof v.since === 'string' && Number.isFinite(Date.parse(v.since))
      ? new Date(v.since).toISOString()
      : null
  const row = {
    id: v.id,
    source,
    place: attentionText(v.place, 100) || host.place,
    title: attentionText(v.title, 80) || attentionText(v.project, 80) || source,
    state: v.state as AgentAttentionState,
    reason: attentionText(v.reason, 60),
    since,
    summary: attentionText(v.summary, 200),
    actions: commands.map((c) => c.kind),
  }
  return {
    row,
    async act(intent) {
      const command = commands.find((c) => c.kind === intent.kind)
      if (!command) throw new Error('Action is unavailable')
      if (intent.kind === 'open') return openTerminal(host, command.program, command.args)
      if (intent.kind === 'cancel') {
        const result = await runSourceCommand(
          host,
          'fleet',
          [...command.args, '--reason', 'Cancelled from Braid'],
          { timeout: 120_000 },
        )
        if (result.code !== 0) throw new Error('Fleet declined or could not confirm the stop')
        return 'Fleet confirmed the stop'
      }
      if (intent.kind !== 'answer') throw new Error('Unsupported action')
      const { output } = await runSourceCommand(
        host,
        'fleet',
        [...command.args, '--id', intent.operationId, '--json'],
        { input: intent.text, timeout: 120_000 },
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
      return (
        (verified ? 'Fleet receipt ' : 'Delivery unconfirmed ') + state + ' · ' + intent.operationId
      )
    },
  }
}

/** Temporary until the fleet attention command reaches installed fleets. ls has no state-entry time. */
function legacyLane(host: AgentHost, value: unknown): unknown {
  const lane = object(value)
  const id = lane['@fleet_run']
  if (!target(id)) return
  const state = String(lane.state)
  return {
    schema: 'attention/0',
    id: host.place + ':fleet-lane:' + id,
    source: 'fleet-lane',
    place: host.place,
    title: lane.project,
    state:
      state === 'usage-limit' ? 'limited' : /^(busy|mid-turn)/u.test(state) ? 'working' : 'idle',
    reason: state === 'usage-limit' ? 'limit' : null,
    summary: state,
    since: null,
    actions: [
      { kind: 'open', argv: ['fleet', 'watch', id] },
      { kind: 'answer', via: 'fleet-send', argv: ['fleet', 'send', id] },
      { kind: 'cancel', via: 'fleet-stop', argv: ['fleet', 'stop', id] },
    ],
  }
}

export function commandSource(host: AgentHost, source: Source): AgentSource {
  const fleet = source === 'fleet-lane'
  return {
    name: host.place + ' ' + (fleet ? 'fleet' : 'sessions'),
    async read(signal) {
      let result = await runSourceCommand(
        host,
        fleet ? 'fleet' : 'harness-sessions',
        [fleet ? 'attention' : 'live', '--json'],
        { signal },
      )
      const legacy = fleet && result.code === 2
      if (legacy) result = await runSourceCommand(host, 'fleet', ['ls', '--json'], { signal })
      if (result.code !== 0) throw new Error('Source unavailable')
      const values: unknown = JSON.parse(result.output)
      if (!Array.isArray(values)) throw new Error('Invalid attention list')
      return values.flatMap((value) => {
        const item = entry(host, source, legacy ? legacyLane(host, value) : value)
        return item ? [item] : []
      })
    },
  }
}
