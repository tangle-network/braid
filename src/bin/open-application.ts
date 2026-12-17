import type { ProfileConnectionDispatchOptions } from '../adapters/tui/profile-connection-dispatch.js'
import type { SetupCatalog } from '../startup/setup-catalog.js'
import type { BraidApplication } from '../app/application.js'
import type { ConnectionRegistry } from '../app/connections.js'
import type { NativeInteractiveExecutionControl } from '../ports/native-interactive-execution.js'
import type { CliOptions } from './args.js'
import { openFixtureApplication } from './fixture-application.js'
import {
  activateProductionConnection,
  openProductionApplication,
} from './production-application.js'
import { loadProductionProfileCatalog, loadProductionSetup } from './production-setup.js'
import {
  createReauthenticationSetup,
  openSetupApplication,
} from './production-setup-application.js'
import type { ProductionStartupSetup } from './production-setup-types.js'
import {
  loadProductionStartup,
  ProductionStartupError,
  type ProductionStartupLoadOptions,
} from './production-startup.js'
import { createRuntimeStartupOptions } from './runtime-startup-options.js'
import { defaultLearningConfiguration, defaultStatePath } from './state-path.js'

// The application modules: `runBraid` loads this module after a first run's frame is drawn.

export interface OpenedApplication {
  readonly app: BraidApplication
  readonly close: () => Promise<void>
  readonly connections?: ConnectionRegistry
  readonly nativeInteractive?: NativeInteractiveExecutionControl
  readonly setup?: ProductionStartupSetup
  readonly startupOptions?: ProductionStartupLoadOptions
  readonly profileConnectionOptions?: ProfileConnectionDispatchOptions
}

export async function openApplication(
  options: CliOptions,
  workspace: string,
  catalog?: SetupCatalog,
): Promise<OpenedApplication> {
  if (options.fixture) return openFixtureApplication(options)
  const { startupOptions, credentialContext } = createRuntimeStartupOptions(options, workspace)
  try {
    const production = await loadProductionStartup(startupOptions)
    if (options.reauthenticate) {
      const setup = createReauthenticationSetup(production, startupOptions)
      return openSetupApplication(setup, startupOptions, credentialContext)
    }
    const configured = await openConfiguredApplication(startupOptions, production)
    const restoredConnectionId = configured.app.state().selectedConnectionId ?? undefined
    const restoredConnectionAvailable =
      restoredConnectionId !== undefined &&
      production.connections.some((connection) => connection.id === restoredConnectionId)
    const connectionId =
      startupOptions.connectionId ??
      (restoredConnectionAvailable ? restoredConnectionId : production.connectionId)
    let profiles: Awaited<ReturnType<typeof loadProductionProfileCatalog>>
    try {
      profiles = await loadProductionProfileCatalog(startupOptions, production, connectionId)
      // A viewer keeps the selection the owning process recorded.
      if (!options.readOnly)
        await activateProductionConnection(configured.app, connectionId, production.connections)
    } catch (activationError) {
      await configured.close().catch(() => undefined)
      throw activationError
    }
    return {
      ...configured,
      startupOptions,
      profileConnectionOptions: {
        profiles,
        connections: production.connections,
        learning: defaultLearningConfiguration(),
        ...(production.connectionOptions === undefined
          ? {}
          : { productionConnection: production.connectionOptions }),
      },
    }
  } catch (error) {
    if (
      options.readOnly ||
      options.reauthenticate === true ||
      !(error instanceof ProductionStartupError) ||
      error.code !== 'PRODUCTION_CONFIGURATION_NOT_FOUND'
    ) {
      credentialContext?.dispose()
      throw error
    }
    try {
      const setup = await loadProductionSetup(startupOptions, catalog)
      return openSetupApplication(setup, startupOptions, credentialContext)
    } catch (setupError) {
      credentialContext?.dispose()
      throw setupError
    }
  }
}

export async function openConfiguredApplication(
  startupOptions: ProductionStartupLoadOptions,
  production?: import('../app/production-composition.js').ProductionCompositionConfig,
): ReturnType<typeof openProductionApplication> {
  const configured = production ?? (await loadProductionStartup(startupOptions))
  const effectiveStartupOptions =
    startupOptions.databaseKeyFile === undefined && configured.databaseKeyFile !== undefined
      ? { ...startupOptions, databaseKeyFile: configured.databaseKeyFile }
      : startupOptions
  return openProductionApplication({
    workspace: effectiveStartupOptions.workspace,
    statePath: defaultStatePath(
      effectiveStartupOptions.workspace,
      effectiveStartupOptions.configPath,
    ),
    startupOptions: effectiveStartupOptions,
    production: configured,
  })
}
