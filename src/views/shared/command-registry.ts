import type { SelectItem } from '@earendil-works/pi-tui'
import { parseAnalysisSourceReference } from '../../app/analysis-source.js'
import {
  SHARED_COMMAND_NAMES,
  SHARED_COMMAND_TABLE,
  type SharedCommandName,
  sharedCommand,
} from './command-table.js'
import type { HeadlessCommandName } from './headless-commands.js'
import type { BraidIntent } from './intents.js'
import type { CapabilityMap, RunnerCommandView } from './models.js'

export const COMMAND_NAMES = SHARED_COMMAND_NAMES

export type CommandName = SharedCommandName

export type RegisteredCommandIntent = Extract<
  BraidIntent,
  { readonly type: 'run-command' | 'open-surface' | 'shutdown' }
>

export type CommandIntentFactory = (
  args: readonly string[],
  operationId?: string,
) => RegisteredCommandIntent

export interface CommandDefinition {
  readonly name: CommandName
  readonly aliases: readonly string[]
  readonly description: string
  readonly usage: string
  readonly capability: string
  readonly confirmation: 'none' | 'explicit'
  readonly requiresOperationId: boolean
  readonly headlessIdentity: string
  readonly headlessCommands: readonly HeadlessCommandName[]
  readonly mutatingHeadlessCommands: readonly HeadlessCommandName[]
  readonly intent: CommandIntentFactory
}

const HEADLESS_COMMANDS_FOR = Object.freeze(
  Object.fromEntries(
    SHARED_COMMAND_TABLE.map((entry) => [entry.name, entry.headlessCommands]),
  ) as unknown as Record<CommandName, readonly HeadlessCommandName[]>,
)

const runCommandIntent =
  (command: CommandName): CommandIntentFactory =>
  (args, operationId) => ({
    type: 'run-command',
    command,
    args,
    ...(operationId ? { operationId } : {}),
  })

const INTENTS_FOR: Readonly<Record<CommandName, CommandIntentFactory>> = {
  new: runCommandIntent('new'),
  open: runCommandIntent('open'),
  profile: runCommandIntent('profile'),
  connection: runCommandIntent('connection'),
  runner: runCommandIntent('runner'),
  model: runCommandIntent('model'),
  effort: runCommandIntent('effort'),
  branch: runCommandIntent('branch'),
  clone: runCommandIntent('clone'),
  fork: runCommandIntent('fork'),
  graph: (args) => ({
    type: 'open-surface',
    surface: 'graph',
    ...(args[0] === '--remote-env'
      ? {
          remoteEndpointEnv: args[1] ?? '',
          ...(args.length > 2 ? { query: args.slice(2).join(' ') } : {}),
        }
      : args[0] === '--discovery'
        ? {
            discoveryRunId: args[1] ?? '',
            ...(args.length > 2 ? { query: args.slice(2).join(' ') } : {}),
          }
        : args.length === 0
          ? {}
          : { query: args.join(' ') }),
  }),
  ask: runCommandIntent('ask'),
  analyze: runCommandIntent('analyze'),
  compare: runCommandIntent('compare'),
  feedback: runCommandIntent('feedback'),
  learn: runCommandIntent('learn'),
  approve: runCommandIntent('approve'),
  reject: runCommandIntent('reject'),
  automate: runCommandIntent('automate'),
  queue: runCommandIntent('queue'),
  steer: runCommandIntent('steer'),
  cancel: runCommandIntent('cancel'),
  detach: runCommandIntent('detach'),
  reconnect: runCommandIntent('reconnect'),
  reconcile: runCommandIntent('reconcile'),
  interactive: runCommandIntent('interactive'),
  attach: runCommandIntent('attach'),
  activity: () => ({ type: 'open-surface', surface: 'activity' }),
  export: runCommandIntent('export'),
  import: runCommandIntent('import'),
  settings: () => ({ type: 'open-surface', surface: 'settings' }),
  help: (args) => ({
    type: 'open-surface',
    surface: 'help',
    ...(args.length > 0 ? { query: args.join(' ') } : {}),
  }),
  quit: (_args, operationId) => ({
    type: 'shutdown',
    operationId: operationId ?? '',
  }),
}

const DEFINITIONS: readonly CommandDefinition[] = [
  [
    'new',
    [],
    'Create an empty conversation, or one that continues a runner session',
    '/new [--session <runner session id>] [title]',
    'conversation.create',
    'explicit',
  ],
  ['open', [], 'Search and open conversations', '/open [query]', 'conversation.open', 'explicit'],
  [
    'profile',
    [],
    'Select a profile or learn a draft from task feedback',
    '/profile [ref | learn [new-file]]',
    'profile.select',
    'explicit',
  ],
  [
    'connection',
    [],
    'Inspect and manage connections',
    '/connection [list|create|test|select|remove] [id]',
    'connection.select',
    'explicit',
  ],
  ['runner', [], 'Select a runner', '/runner [name]', 'run.runner', 'explicit'],
  ['model', [], 'Set the model for this branch', '/model [name]', 'run.model', 'explicit'],
  [
    'effort',
    [],
    'Set reasoning effort for this branch',
    '/effort [level]',
    'run.effort',
    'explicit',
  ],
  [
    'branch',
    [],
    'Create and open a branch at a message boundary',
    '/branch [message]',
    'conversation.branch',
    'explicit',
  ],
  [
    'clone',
    [],
    'Clone the active branch into a conversation',
    '/clone',
    'conversation.clone',
    'explicit',
  ],
  [
    'fork',
    [],
    'Preview a conversation, cross-runner, profile, or workspace fork',
    '/fork [message] [--workspace | --runner name] [--profile ref] [--connection id] [--provider name] [--confidential JSON]',
    'conversation.fork',
    'explicit',
  ],
  ['graph', [], 'Open the conversation and run graph', '/graph [query]', 'graph.read', 'none'],
  ['ask', [], 'Ask what a finished run proved', '/ask <question>', 'analysis.ask', 'explicit'],
  [
    'analyze',
    [],
    'Review a finished run',
    '/analyze <failure|cost|tools|improvement|all>',
    'analysis.recipe',
    'explicit',
  ],
  [
    'compare',
    [],
    'Compare two finished runs',
    '/compare <left> <right>',
    'analysis.compare',
    'explicit',
  ],
  [
    'feedback',
    [],
    'Record task feedback or inspect this conversation’s feedback',
    '/feedback accept|reject [reason...] | list',
    'feedback.read',
    'explicit',
  ],
  [
    'learn',
    [],
    'Learn profile versions from sessions; measure them on held-out tasks',
    '/learn [task -- <check> | propose | measure | promote [id] | rollback]',
    'profile.select',
    'explicit',
  ],
  [
    'approve',
    [],
    'Accept the focused interaction',
    '/approve [scope]',
    'interaction.respond',
    'explicit',
  ],
  [
    'reject',
    [],
    'Decline the focused interaction',
    '/reject [number]',
    'interaction.respond',
    'explicit',
  ],
  [
    'automate',
    [],
    'Inspect or change interaction rules',
    '/automate [list|create|update|dry-run|disable|delete]',
    'interaction.automation',
    'explicit',
  ],
  ['queue', [], 'Queue input for the next turn', '/queue <text>', 'run.queue', 'explicit'],
  ['steer', [], 'Steer the active run when supported', '/steer <text>', 'run.steer', 'explicit'],
  ['cancel', [], 'Request explicit run cancellation', '/cancel', 'run.cancel', 'explicit'],
  [
    'detach',
    [],
    'Leave a retained run active in the background',
    '/detach [run-id]',
    'run.detach',
    'explicit',
  ],
  [
    'reconnect',
    [],
    'Follow a detached or lost run again, and send a message its connection never got',
    '/reconnect [run-id]',
    'run.reconnect',
    'explicit',
  ],
  [
    'reconcile',
    [],
    'Refresh a detached run from provider state',
    '/reconcile [run-id]',
    'run.reconcile',
    'explicit',
  ],
  [
    'interactive',
    [],
    "Open the selected runner's native terminal",
    '/interactive <prompt>',
    'run.interactive',
    'explicit',
  ],
  [
    'attach',
    [],
    'Attach to a retained native terminal',
    '/attach [run-id]',
    'run.attach',
    'explicit',
  ],
  [
    'activity',
    [],
    'Open run, tool, worker, and usage activity',
    '/activity',
    'activity.read',
    'none',
  ],
  ['export', [], 'Export selected redacted data', '/export', 'export.create', 'explicit'],
  [
    'import',
    [],
    'Import a redacted Braid conversation file',
    '/import <path>',
    'conversation.create',
    'explicit',
  ],
  [
    'settings',
    [],
    'Open appearance and application settings',
    '/settings',
    'settings.open',
    'none',
  ],
  [
    'help',
    ['?'],
    'Search commands, keys, and capability explanations',
    '/help [query]',
    'help.read',
    'none',
  ],
  ['quit', ['exit'], 'Persist state and leave Braid', '/quit', 'application.quit', 'none'],
].map(([name, aliases, description, usage, capability, confirmation]) => {
  const table = sharedCommand(name as string)
  return {
    name: name as CommandName,
    aliases: aliases as readonly string[],
    description: description as string,
    usage: usage as string,
    capability: capability as string,
    confirmation: confirmation as 'none' | 'explicit',
    requiresOperationId: table?.requiresOperationId ?? confirmation === 'explicit',
    headlessIdentity: `braid.command.${name as string}`,
    headlessCommands: HEADLESS_COMMANDS_FOR[name as CommandName],
    mutatingHeadlessCommands: table?.mutatingHeadlessCommands ?? [],
    intent: INTENTS_FOR[name as CommandName],
  }
})

const BY_NAME = new Map<string, CommandDefinition>()
for (const definition of DEFINITIONS) {
  BY_NAME.set(definition.name, definition)
  for (const alias of definition.aliases) BY_NAME.set(alias, definition)
}

export const COMMAND_DEFINITIONS: readonly CommandDefinition[] = Object.freeze(DEFINITIONS)

export interface CommandAvailability {
  readonly definition: CommandDefinition
  readonly available: boolean
  readonly reason?: string
}

export function commandDefinition(name: string): CommandDefinition | undefined {
  return BY_NAME.get(name)
}

export function commandIntent(
  name: CommandName,
  args: readonly string[],
  operationId?: string,
): RegisteredCommandIntent {
  const definition = commandDefinition(name)
  if (!definition) throw new Error(`Unknown command ${name}`)
  return definition.intent(args, operationId)
}

export function commandAvailability(
  name: CommandName,
  capabilities: CapabilityMap,
): CommandAvailability {
  const definition = BY_NAME.get(name)
  if (!definition) throw new Error(`Unknown command ${name}`)
  const capability = capabilities[definition.capability]
  if (!capability) {
    return {
      definition,
      available: false,
      reason: 'The provider did not report this capability',
    }
  }
  if (capability.available) return { definition, available: true }
  return {
    definition,
    available: false,
    reason: capability.reason ?? 'The current connection does not report this capability',
  }
}

/**
 * The command menu rows. The palette keeps unavailable commands with their reason;
 * completion passes `availableOnly` and lists only what this connection can run.
 */
export function commandItems(
  capabilities: CapabilityMap,
  options: { readonly availableOnly?: boolean } = {},
): SelectItem[] {
  return COMMAND_DEFINITIONS.flatMap((definition) => {
    const availability = commandAvailability(definition.name, capabilities)
    if (options.availableOnly === true && !availability.available) return []
    return {
      value: definition.name,
      label: `/${definition.name}`,
      description: availability.available
        ? definition.description
        : `unavailable — ${availability.reason ?? 'capability not reported'}`,
    }
  })
}

/** The palette value of a runner command, kept apart from Braid's own command names. */
export const RUNNER_COMMAND_VALUE_PREFIX = 'runner:'

/**
 * Menu rows for the commands the runner itself advertises. A name Braid already owns is left
 * out: `/name` runs Braid's command, and `//name` still sends the text to the runner.
 */
export function runnerCommandItems(commands: readonly RunnerCommandView[]): SelectItem[] {
  return commands.flatMap((command) =>
    commandDefinition(command.name) !== undefined
      ? []
      : {
          value: `${RUNNER_COMMAND_VALUE_PREFIX}${command.name}`,
          label: `/${command.name}`,
          description: [
            command.argumentHint,
            command.description ?? 'runner command',
            'from the runner',
          ]
            .filter((part) => part !== undefined)
            .join(' · '),
        },
  )
}

export type ParsedCommand =
  | { readonly kind: 'prompt'; readonly text: string }
  | {
      readonly kind: 'command'
      readonly name: CommandName
      readonly args: readonly string[]
      readonly raw: string
    }
  | {
      readonly kind: 'unknown'
      readonly raw: string
      readonly name: string
      readonly suggestions: readonly CommandName[]
    }
  | { readonly kind: 'invalid'; readonly raw: string; readonly message: string }

/**
 * How many leading words of a command are options; the rest is a message for the agent or the
 * record. Undefined for a command whose arguments are all options.
 */
function optionWordsBeforeText(name: CommandName, firstWord: string): 0 | 1 | undefined {
  if (name === 'steer' || name === 'queue' || name === 'interactive') return 0
  if (name === 'feedback') return 1
  if (name === 'ask') return parseAnalysisSourceReference(firstWord) === undefined ? 0 : 1
  return undefined
}

/** A message reaches the agent as typed: its quotes, backslashes and line breaks are content. */
function textCommand(input: string): ParsedCommand | undefined {
  const [, typedName = '', rest = ''] = /^\/(\S+)\s*([\s\S]*)$/u.exec(input) ?? []
  const name = commandDefinition(typedName)?.name
  if (name === undefined) return undefined
  const [option = ''] = /^\S*/u.exec(rest) ?? []
  const optionWords = optionWordsBeforeText(name, option)
  if (optionWords === undefined) return undefined
  const args = optionWords === 0 ? [rest.trim()] : [option, rest.slice(option.length).trim()]
  return { kind: 'command', name, args: args.filter((arg) => arg !== ''), raw: input }
}

/**
 * A quote groups words only where a word or an option's value begins, so an apostrophe inside a
 * word is a letter. A JSON object there is one argument, kept as typed up to its closing brace.
 */
function tokenize(input: string): { readonly tokens: readonly string[]; readonly error?: string } {
  const tokens: string[] = []
  let token = ''
  let quote: string | undefined
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index] ?? ''
    const begins = quote === undefined && (token === '' || /^--[\w-]+=$/u.test(token))
    const json = begins && character === '{' ? jsonObjectAt(input, index) : undefined
    if (json !== undefined) {
      token += json
      index += json.length - 1
    } else if (character === '\\') {
      index += 1
      token += input[index] ?? '\\'
    } else if (character === quote) {
      quote = undefined
    } else if (begins && (character === "'" || character === '"')) {
      quote = character
    } else if (quote === undefined && /\s/u.test(character)) {
      if (token) tokens.push(token)
      token = ''
    } else {
      token += character
    }
  }
  if (quote) return { tokens, error: 'Unclosed quote in command' }
  if (token) tokens.push(token)
  return { tokens }
}

/** The text from an opening brace to the brace that closes it, or undefined when none does. */
function jsonObjectAt(input: string, start: number): string | undefined {
  let depth = 0
  // A brace inside a JSON string is text.
  for (const { 0: part, index } of input.slice(start).matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}]/gu)) {
    if (part === '{') depth += 1
    else if (part === '}' && --depth === 0) return input.slice(start, start + index + 1)
  }
  return undefined
}

function editDistance(left: string, right: string): number {
  const row = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    let diagonal = row[0] ?? 0
    row[0] = leftIndex
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const above = row[rightIndex] ?? 0
      const cost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1
      row[rightIndex] = Math.min((row[rightIndex - 1] ?? 0) + 1, above + 1, diagonal + cost)
      diagonal = above
    }
  }
  return row[right.length] ?? left.length
}

function suggestionsFor(name: string): readonly CommandName[] {
  return COMMAND_DEFINITIONS.map((definition) => ({
    name: definition.name,
    score: Math.min(editDistance(name, definition.name), name.length + 2),
  }))
    .filter((candidate) => candidate.score <= Math.max(3, Math.ceil(name.length / 2)))
    .sort((left, right) => left.score - right.score || left.name.localeCompare(right.name))
    .slice(0, 5)
    .map((candidate) => candidate.name)
}

export function parseCommandInput(input: string): ParsedCommand {
  if (!input.startsWith('/')) return { kind: 'prompt', text: input }
  if (input.startsWith('//')) return { kind: 'prompt', text: input.slice(1) }
  const text = textCommand(input)
  if (text !== undefined) return text
  const tokenized = tokenize(input.slice(1))
  if (tokenized.error) return { kind: 'invalid', raw: input, message: tokenized.error }
  const [name, ...args] = tokenized.tokens
  if (!name) return { kind: 'invalid', raw: input, message: 'Enter a command after /' }
  const definition = commandDefinition(name)
  if (!definition) {
    return { kind: 'unknown', raw: input, name, suggestions: suggestionsFor(name) }
  }
  return { kind: 'command', name: definition.name, args, raw: input }
}

export function completeCommands(
  input: string,
  capabilities: CapabilityMap,
): readonly CommandAvailability[] {
  const query = input.replace(/^\//u, '').toLowerCase()
  return COMMAND_DEFINITIONS.filter((definition) =>
    [definition.name, ...definition.aliases, definition.description].some((value) =>
      value.toLowerCase().includes(query),
    ),
  ).map((definition) => commandAvailability(definition.name, capabilities))
}

export function isMutatingCommand(name: CommandName): boolean {
  return sharedCommand(name)?.requiresOperationId ?? false
}
