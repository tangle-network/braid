/**
 * A slash command the runner itself advertises for one provider session. Braid lists these and
 * sends one as an ordinary turn whose text starts with `/name`; it never invents one.
 */
export interface RunnerCommand {
  /** The command's name without its slash. */
  readonly name: string
  readonly description?: string
  /** The arguments the runner says the command takes, shown after its name. */
  readonly argumentHint?: string
  /** Where the runner loaded it from, as the provider reports it (for example `user`). */
  readonly source?: string
}

export const MAX_RUNNER_COMMANDS = 200
const NAME = /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,63}$/u
const MAX_DESCRIPTION = 200
const MAX_SOURCE = 64
const MAX_ARGUMENT_HINT = 80

/**
 * The commands in a provider's answer, each named once. An entry Braid could not send back as
 * `/name` (a name with a slash or a space, a non-string) is dropped, never repaired.
 */
export function parseRunnerCommands(value: unknown): readonly RunnerCommand[] {
  if (!Array.isArray(value)) return []
  const commands: RunnerCommand[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (commands.length === MAX_RUNNER_COMMANDS) break
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const { name, description, argumentHint, source } = entry as Record<string, unknown>
    if (typeof name !== 'string' || !NAME.test(name) || seen.has(name)) continue
    seen.add(name)
    const shown = oneLine(description, MAX_DESCRIPTION)
    const origin = oneLine(source, MAX_SOURCE)
    const hint = oneLine(argumentHint, MAX_ARGUMENT_HINT)
    commands.push({
      name,
      ...(shown === undefined ? {} : { description: shown }),
      ...(hint === undefined ? {} : { argumentHint: hint }),
      ...(origin === undefined ? {} : { source: origin }),
    })
  }
  return commands
}

/**
 * The commands the runner advertises for the provider session a branch's next turn continues:
 * the latest list recorded on that session's runs. A branch whose latest run began another
 * session shows none until that session reports its own.
 */
export function runnerCommandsForBranch(
  state: {
    readonly runs: ReadonlyArray<{
      readonly conversationId: string
      readonly branchId: string
      readonly providerSessionId?: string
      readonly runnerCommands?: readonly RunnerCommand[]
    }>
  },
  conversationId: string | null | undefined,
  branchId: string | null | undefined,
): readonly RunnerCommand[] {
  if (conversationId == null || branchId == null) return []
  let session: string | undefined
  for (let index = state.runs.length - 1; index >= 0; index -= 1) {
    const run = state.runs[index]
    if (run === undefined || run.conversationId !== conversationId || run.branchId !== branchId)
      continue
    if (run.providerSessionId === undefined) return []
    session ??= run.providerSessionId
    if (run.providerSessionId !== session) return []
    if (run.runnerCommands !== undefined) return run.runnerCommands
  }
  return []
}

/** The advertised command a composer line invokes, when its first word is `/name`. */
export function invokedRunnerCommand(
  text: string,
  commands: readonly RunnerCommand[],
): RunnerCommand | undefined {
  const name = /^\/([^\s/]+)(?:\s|$)/u.exec(text)?.[1]
  return name === undefined ? undefined : commands.find((command) => command.name === name)
}

function oneLine(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters never reach a terminal row
  const text = value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim()
  if (text.length === 0) return undefined
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}
