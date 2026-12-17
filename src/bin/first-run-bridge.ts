import { lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { CliOptions } from './args.js'
import { defaultBraidDataDirectory } from './state-path.js'

/**
 * True when this start goes on to first-run setup: no saved configuration at the path startup
 * reads (`productionConfigPath`; anything there means this is not a first run), and a run that may
 * write one.
 */
export function isFirstRun(options: CliOptions): boolean {
  if (options.fixture !== undefined || options.readOnly || options.reauthenticate === true)
    return false
  const configPath = resolve(
    options.config ?? join(resolve(options.workspace), '.braid', 'config.json'),
  )
  try {
    lstatSync(configPath)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/**
 * On a first run, starts the local Bridge before the application modules load. Setup needs the
 * Bridge's catalog, and the Bridge takes seconds to start and read it, so every moment Braid
 * spends loading itself first is added to the wait for the setup screen.
 *
 * Setup's discovery still decides what the screen shows; it waits for this Bridge instead of
 * starting a second one.
 */
export async function beginFirstRunBridge(
  options: CliOptions,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!isFirstRun(options)) return
  const { beginLocalCliBridge, DEFAULT_CLI_BRIDGE_ENDPOINT } = await import(
    '../adapters/connections/local-cli-bridge-process.js'
  )
  await beginLocalCliBridge(environment.BRAID_CLI_BRIDGE_ENDPOINT ?? DEFAULT_CLI_BRIDGE_ENDPOINT, {
    dataDirectory: defaultBraidDataDirectory(environment),
    environment,
  })
}
