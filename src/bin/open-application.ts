import { productionActiveProfile } from './production-active-profile.js'
import type {
  PendingProfileReview,
  ProductionApplicationHandle,
} from './production-setup-transition.js'
import { connectionExecutionDigest } from '../app/connections.js'
import { executableProfileReview } from '../app/profile-executable-trust.js'
import { assertValidProfile } from '../app/profile-validation.js'
import { DEFAULT_CLOUD_AGENT_PROFILE_SECURITY_POLICY } from '@tangle-network/agent-interface/profile-security'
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
  readonly pendingProfile?: PendingProfileReview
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
      profiles = configured.pendingProfile
        ? [configured.pendingProfile.record]
        : await loadProductionProfileCatalog(startupOptions, production, connectionId)
      // A viewer keeps the selection the owning process recorded.
      if (!options.readOnly && !configured.pendingProfile)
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
): Promise<ProductionApplicationHandle & { readonly connections: ConnectionRegistry }> {
  const configured = production ?? (await loadProductionStartup(startupOptions))
  const effectiveStartupOptions =
    startupOptions.databaseKeyFile === undefined && configured.databaseKeyFile !== undefined
      ? { ...startupOptions, databaseKeyFile: configured.databaseKeyFile }
      : startupOptions
  const options = {
    workspace: effectiveStartupOptions.workspace,
    statePath: defaultStatePath(
      effectiveStartupOptions.workspace,
      effectiveStartupOptions.configPath,
    ),
    startupOptions: effectiveStartupOptions,
    production: {
      ...configured,
      ...(startupOptions.profileTrust ? { profileTrust: startupOptions.profileTrust } : {}),
    },
  }
  const review = executableProfileReview(configured.profile)
  const trust = startupOptions.profileTrust
  const connection =
    review && configured.connections.find((item) => item.id === configured.connectionId)
  if (
    !review ||
    !connection ||
    !trust ||
    trust.approved(configured.profile, connectionExecutionDigest(connection))
  ) {
    return openProductionApplication(options)
  }
  // Validate every other cloud restriction before opening the journal with execution disabled.
  assertValidProfile(configured.profile, {
    securityPolicy: {
      ...DEFAULT_CLOUD_AGENT_PROFILE_SECURITY_POLICY,
      allowLocalMcp: true,
      allowHooks: true,
    },
  })
  const reviewApp = await openProductionApplication({ ...options, pendingReview: review.detail })
  if (!trust.approved(configured.profile, connectionExecutionDigest(connection))) {
    return {
      ...reviewApp,
      pendingProfile: {
        record: productionActiveProfile(configured.profile),
        connectionId: connection.id,
        startupOptions: effectiveStartupOptions,
      },
    }
  }
  try {
    return await openProductionApplication(options)
  } finally {
    await reviewApp.close()
  }
}
