import type { HarnessType } from '@tangle-network/agent-interface'
import { harnessDisplayName } from '@tangle-network/agent-interface/harness'
import type { ConnectionKind } from './entities.js'

/** Applies to the Bridge version in this package until each runner is verified on the next pin. */
export function bridgeRunnerRefusal(
  connection: ConnectionKind | undefined,
  runner: HarnessType | undefined,
): string | undefined {
  if (
    connection !== 'cli-bridge' ||
    (runner !== 'qwen-code' && runner !== 'deepseek-harness' && runner !== 'github-copilot')
  ) {
    return undefined
  }
  return `${harnessDisplayName(runner)} is waiting for a CLI Bridge update. Choose another runner for this connection.`
}
