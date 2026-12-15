import { lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  beginLocalCliBridge,
  DEFAULT_CLI_BRIDGE_ENDPOINT,
} from '../adapters/connections/local-cli-bridge-process.js'
import type { CliOptions } from './args.js'
import { defaultBraidDataDirectory } from './state-path.js'

/**
 * On a first run, starts the local Bridge before the application modules load. Setup needs the
 * Bridge's catalog, and the Bridge takes seconds to start and read it, so every moment Braid
 * spends loading itself first is added to the wait for the setup screen.
 *
 * The cases are the ones where startup goes on to first-run setup, which starts this Bridge
 * anyway: no saved configuration at the path startup reads, and a run that may write one. Setup's
 * discovery still decides what the screen shows; it waits for this Bridge instead of starting a
 * second one.
 */
export async function beginFirstRunBridge(
  options: CliOptions,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (options.fixture !== undefined || options.readOnly || options.reauthenticate === true) return
  const workspace = resolve(options.workspace)
  // The path `productionConfigPath` gives startup; anything there means this is not a first run.
  const configPath = resolve(options.config ?? join(workspace, '.braid', 'config.json'))
  try {
    lstatSync(configPath)
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
  }
  await beginLocalCliBridge(environment.BRAID_CLI_BRIDGE_ENDPOINT ?? DEFAULT_CLI_BRIDGE_ENDPOINT, {
    dataDirectory: defaultBraidDataDirectory(environment),
    environment,
  })
}
