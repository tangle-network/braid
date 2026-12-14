import type { AgentProfile } from '@tangle-network/agent-interface'
import type { PreparedCliBridgeConnection } from './production-cli-bridge-backend.js'
import type { PreparedTerminalConnection } from './tangle-retained-interactive-contract.js'

/** The profile fields a CLI Bridge applies to a terminal start; it refuses a start with more. */
const TERMINAL_PROFILE_FIELDS = [
  'harness',
  'model',
  'name',
  'description',
  'version',
  'tags',
  'metadata',
] as const satisfies readonly (keyof AgentProfile)[]

/**
 * The profile a runner's own terminal starts with on a CLI Bridge.
 *
 * The Bridge starts the runner's bare binary as its own user: that user's login, settings,
 * skills, hooks, MCP servers and memory files. It writes nothing from a profile, and refuses a
 * start that asks it to. The start therefore names the runner and the model, and leaves out what
 * Braid materializes for a structured run.
 */
export function bridgeTerminalProfile(profile: Readonly<AgentProfile>): Readonly<AgentProfile> {
  const kept: Record<string, unknown> = {}
  for (const field of TERMINAL_PROFILE_FIELDS) {
    if (profile[field] !== undefined) kept[field] = profile[field]
  }
  return Object.freeze(kept) as Readonly<AgentProfile>
}

/**
 * A resolved CLI Bridge connection as the terminal port reads it. The Bridge runs the runner on
 * its own machine, in the workspace Braid was opened on, until the runner exits or a stop ends
 * it: there is no idle limit and nothing to provision.
 */
export function bridgeTerminalConnection(
  prepared: PreparedCliBridgeConnection,
): PreparedTerminalConnection {
  return Object.freeze({
    profile: prepared.profile,
    model: prepared.model,
    runner: prepared.runner,
    provider: prepared.provider,
    capabilities: prepared.capabilities,
    observation: prepared.observation,
    cwd: prepared.workspace,
    runnerOutlivesEnvironment: true,
    startProfile: bridgeTerminalProfile,
  })
}
