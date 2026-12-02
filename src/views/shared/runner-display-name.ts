import { harnessDisplayName } from '@tangle-network/agent-interface/harness'

/**
 * The product name a person reads for a runner id, such as "Claude Code" for `claude-code`.
 * agent-interface owns the names; commands and records keep the id.
 */
export function runnerDisplayName(runner: string): string {
  return harnessDisplayName(runner)
}
