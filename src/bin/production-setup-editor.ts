import { bridgeRunnerRefusal } from '../domain/cli-bridge-runner-availability.js'
import { randomUUID } from 'node:crypto'
import { readNoFollow } from '../adapters/persistence/safe-file.js'
import type { BraidApplication } from '../app/application.js'
import { type ConfigurationSelection, ConfigurationSession } from '../app/configuration-session.js'
import { executableProfileReview } from '../app/profile-executable-trust.js'
import { connectionExecutionDigest, ConnectionRegistry } from '../app/connections.js'
import type { ProductionCompositionConfig } from '../app/production-composition.js'
import { ProfileActionService } from '../app/profile-actions.js'
import type { ProfileRecord } from '../app/profile-types.js'
import { snapshotWorkspaceRequest, type WorkspaceRequest } from '../app/workspace-request.js'
import { isRecoverableRun } from '../domain/state.js'
import type {
  ConfigurationDiscovery,
  TerminalConfigurationOptions,
} from '../views/tui/configuration-wizard-options.js'
import { productionActiveProfile } from './production-active-profile.js'
import {
  activateProductionConnection,
  productionConfigForSelection,
} from './production-application.js'
import { withProductionConfigMutationLock } from './production-config-mutation-lock.js'
import { createProductionCredentialContext } from './production-credential-context.js'
import { ensureDatabaseKeyFile } from './production-database-key.js'
import { productionConfigPath } from './production-key-path.js'
import { productionConnectionNeedsCredential } from './production-setup-credentials.js'
import {
  discoverCloudProfiles,
  loadProductionSetup,
  tangleConnection,
  withCloudProfiles,
} from './production-setup-discovery.js'
import { createProductionSetupValidations } from './production-setup-prevalidation.js'
import {
  persistProductionStartupSelection,
  productionConnectionsForSelection,
} from './production-setup-persistence.js'
import {
  type ProductionApplicationHandle,
  type ProductionApplicationSlot,
  type ProductionSetupController,
  transitionProductionSelection,
} from './production-setup-transition.js'
import type { ProductionStartupSetup } from './production-setup-types.js'
import { describeProductionSelection } from './production-setup-validation.js'
import {
  credentialStoreUnavailableMessage,
  isCredentialStoreUnavailable,
  loadProductionStartup,
  type ProductionStartupLoadOptions,
} from './production-startup.js'

export interface ProductionSetupEditorOptions {
  readonly workspace: string
  readonly startupOptions: ProductionStartupLoadOptions
  readonly setup?: ProductionStartupSetup
  readonly profiles?: readonly ProfileRecord[]
  readonly active: ProductionApplicationSlot
  readonly controller: ProductionSetupController
  readonly currentCatalog: () => ConnectionRegistry
  readonly reauthenticate?: boolean
  readonly validateOnSend?: boolean
  readonly onCancel?: () => void
  readonly openApplication: (
    options: ProductionStartupLoadOptions,
    production: ProductionCompositionConfig,
  ) => Promise<ProductionApplicationHandle>
}

/** A setup-only guard. Never detach, cancel, or retarget an admitted run to save settings. */
export function assertProductionSetupIdle(app: BraidApplication): void {
  const state = app.state()
  if (
    state.activeRuns.length > 0 ||
    state.runs.some(isRecoverableRun) ||
    state.operations.some(
      (operation) => operation.kind === 'send' && operation.status === 'pending',
    )
  ) {
    throw new Error(
      'SETUP_RUN_UNSETTLED: Finish or explicitly resolve existing runs before saving setup. No settings or run receipts were changed.',
    )
  }
}

function savedWorkspace(bytes: Buffer): Readonly<WorkspaceRequest> | undefined {
  let document: { readonly workspaceRequest?: WorkspaceRequest }
  try {
    document = JSON.parse(bytes.toString('utf8'))
    if (document === null || typeof document !== 'object' || Array.isArray(document))
      throw new Error('Invalid configuration')
  } catch {
    throw new Error('The saved production configuration could not be read safely')
  }
  return snapshotWorkspaceRequest(document.workspaceRequest)
}

export interface ProductionSetupEditor extends TerminalConfigurationOptions {
  /**
   * The interface is about to draw setup. On a first run that opens on review, the preselected
   * agent's validation starts now, so the model turn runs while the person reads the screen.
   */
  readonly reviewShown: () => void
  /** Ends a validation still in flight when the interface closes. */
  readonly close: () => void
}

/** The selection a first-run review opens on, exactly as the wizard's own session builds it. */
function preselectedReview(discovery: ConfigurationDiscovery): ConfigurationSelection | undefined {
  if (discovery.startAt !== 'confirm') return undefined
  try {
    const session = new ConfigurationSession(discovery)
    return session.state.step === 'confirm' ? session.previewSelection() : undefined
  } catch {
    return undefined
  }
}

/** Reuses the startup transaction and existing editors; it does not own a persistence path. */
export async function createProductionSetupEditor(
  options: ProductionSetupEditorOptions,
): Promise<ProductionSetupEditor> {
  const configPath =
    options.setup?.configPath ??
    productionConfigPath(options.workspace, options.startupOptions.configPath)
  const loaded =
    options.setup === undefined ? await loadProductionStartup(options.startupOptions) : undefined
  let startupOptions: ProductionStartupLoadOptions = {
    ...options.startupOptions,
    ...(loaded?.databaseKeyFile === undefined ? {} : { databaseKeyFile: loaded.databaseKeyFile }),
  }
  let configured = options.setup === undefined
  let requireReplacementCredential = options.reauthenticate === true
  let profiles = options.setup?.profiles ?? options.profiles ?? []
  // First-run discovery; Retry discovery replaces it, keeping preselection and notices current.
  let firstRun = options.setup
  let workspaceRequest = snapshotWorkspaceRequest(
    options.setup?.workspaceRequest ?? loaded?.workspaceRequest,
  )
  let diagnostics = options.setup?.diagnostics ?? []
  let verification = options.setup?.verification ?? {
    status: 'unverified' as const,
    detail: 'Saved selection only. Saving setup does not execute a task.',
  }
  const now = new Date().toISOString()
  const defaults = [
    tangleConnection('tangle-inference', now),
    tangleConnection('tangle-sandbox', now),
  ]
  let openedBytes: Buffer | undefined
  // A configured session offers the Tangle connections' bundled profiles too, including after a
  // restart, whose catalog holds only the active profile: a user on the keyless route whose free
  // quota is spent picks coding-agent here to run on their Tangle account.
  const cloudProfiles = await discoverCloudProfiles(startupOptions)
  const validations = createProductionSetupValidations()
  // Only where the confirm itself would validate: a first setup with no task already pending.
  const validatesOnConfirm = () => !configured && options.validateOnSend !== true
  const beginPreselectedValidation = (): void => {
    if (!validatesOnConfirm() || firstRun === undefined || options.reauthenticate === true) return
    const selection = preselectedReview({ ...firstRun, profiles, diagnostics })
    // A connection that still needs its credential typed is validated with it, on the confirm.
    if (
      selection === undefined ||
      productionConnectionNeedsCredential(startupOptions, selection.connection)
    )
      return
    validations.begin(startupOptions, selection)
  }

  const current = (): ConfigurationDiscovery => {
    openedBytes = readNoFollow(configPath, 2 * 1024 * 1024)
    if (!configured && firstRun !== undefined) {
      return { ...firstRun, profiles, diagnostics }
    }
    if (openedBytes !== undefined) workspaceRequest = savedWorkspace(openedBytes)
    const app = options.active.current.app
    const activeProfile = productionActiveProfile(app.runtimeSelection.profile())
    const seen = new Set([activeProfile.digest])
    const catalog = options.currentCatalog()
    const choices = new ConnectionRegistry(defaults)
    for (const connection of catalog.list()) choices.upsert(connection)
    const connectionId = app.runtimeSelection.connectionId()
    const selectedConnection = connectionId === undefined ? undefined : catalog.get(connectionId)
    const offered = withCloudProfiles(
      [
        activeProfile,
        ...profiles.filter((profile) => {
          if (seen.has(profile.digest)) return false
          seen.add(profile.digest)
          return true
        }),
      ],
      cloudProfiles,
    )
    return {
      profiles: offered.profiles,
      ...(Object.keys(offered.connectionProfiles).length === 0
        ? {}
        : { connectionProfiles: offered.connectionProfiles }),
      connections: choices.list(),
      initialProfileId: activeProfile.id,
      ...(selectedConnection === undefined ? {} : { initialConnectionId: selectedConnection.id }),
      ...(workspaceRequest === undefined ? {} : { workspaceRequest }),
      diagnostics,
    }
  }

  return {
    ...current(),
    current,
    reviewShown: beginPreselectedValidation,
    close: () => validations.close(),
    openOnStart: options.setup !== undefined,
    ...(options.onCancel === undefined ? {} : { onCancel: options.onCancel }),
    requiresCredential: (connection) =>
      (requireReplacementCredential && connection.credentialRef !== undefined) ||
      productionConnectionNeedsCredential(startupOptions, connection),
    confirmation: (selection) => {
      const profile = selection.profile.profile
      const review = executableProfileReview(profile)
      const granted = startupOptions.profileTrust?.approved(
        profile,
        connectionExecutionDigest(selection.connection),
      )
      const reason =
        bridgeRunnerRefusal(selection.connection.kind, profile.harness) ??
        (review && !granted ? review.detail : undefined)
      return describeProductionSelection(
        selection,
        options.workspace,
        reason ? { status: 'unverified', detail: reason } : verification,
      )
    },
    ...(options.reauthenticate
      ? {}
      : {
          onReload: async () => {
            const discovered = await loadProductionSetup(startupOptions)
            if (firstRun !== undefined) firstRun = discovered
            profiles = discovered.profiles
            diagnostics = discovered.diagnostics
            // Retry follows a fix on this machine, so an earlier failure says nothing now.
            validations.forgetFailures()
            beginPreselectedValidation()
            return current()
          },
        }),
    onCommit: withKeyringFix(async (selection, credential) => {
      // The review screen stated this key file; the confirm that called this commit creates it.
      const plannedKeyFile = configured ? undefined : firstRun?.plannedDatabaseKeyFile
      if (plannedKeyFile !== undefined && startupOptions.databaseKeyFile === undefined) {
        startupOptions = {
          ...startupOptions,
          databaseKeyFile: ensureDatabaseKeyFile(plannedKeyFile, options.workspace),
        }
      }
      // Startup builds a key-file credential context for --database-key-file; a key file created
      // here has none, and without it the connection and database fall back to the OS keyring.
      // Each commit holds its own reference, so a failed open cannot leave a closed store behind.
      const keyContext =
        startupOptions.databaseKeyFile === undefined ||
        startupOptions.credentialContext !== undefined ||
        startupOptions.credentialStore !== undefined
          ? undefined
          : createProductionCredentialContext({
              workspace: options.workspace,
              databaseKeyFile: startupOptions.databaseKeyFile,
              ...(options.startupOptions.configPath === undefined
                ? {}
                : { configPath: options.startupOptions.configPath }),
            })
      const commitOptions =
        keyContext === undefined
          ? startupOptions
          : { ...startupOptions, credentialStore: keyContext.store, credentialContext: keyContext }
      const releaseKeyContext = keyContext?.acquire()
      try {
        await withProductionConfigMutationLock(configPath, async (mutationLock) => {
          const previous = options.active.current
          await previous.app.whenDurable()
          assertProductionSetupIdle(previous.app)
          const revision = previous.app.state().revision
          const assertUnchanged = () => {
            assertProductionSetupIdle(previous.app)
            if (options.active.current !== previous || previous.app.state().revision !== revision)
              throw new Error(
                'The application changed while setup was open. Reopen setup before saving.',
              )
          }
          const bytes = readNoFollow(configPath, 2 * 1024 * 1024)
          if (openedBytes === undefined ? bytes !== undefined : !bytes?.equals(openedBytes))
            throw new Error('The saved configuration changed. Reopen setup before saving.')
          const connections = productionConnectionsForSelection(
            selection,
            options.currentCatalog().list(),
          )
          const setup: ProductionStartupSetup = {
            configPath,
            profiles,
            connections,
            diagnostics,
            verification,
            ...(workspaceRequest === undefined ? {} : { workspaceRequest }),
          }
          const connectionOperationId = `operation-setup-connection-${randomUUID()}`
          verification = await transitionProductionSelection({
            setup,
            startupOptions: commitOptions,
            selection,
            workspace: options.workspace,
            ...(credential === undefined ? {} : { credential }),
            active: options.active,
            controller: options.controller,
            // Manual first setup keeps its authentication probe, begun for a preselected agent
            // when its review was drawn. A pending initial turn checks the connection after
            // conversation selection, through normal admission.
            validate: validatesOnConfirm()
              ? validations.validate
              : async () => ({
                  status: 'unverified' as const,
                  detail:
                    'Selection saved without execution; capabilities are checked when a task is submitted.',
                }),
            openApplication: async (prepared, selectedOptions) => {
              assertUnchanged()
              return options.openApplication(
                selectedOptions,
                productionConfigForSelection(prepared, selectedOptions, connections),
              )
            },
            persist: async (path, prepared, persistenceOptions) => {
              assertUnchanged()
              return persistProductionStartupSelection(path, prepared, {
                ...persistenceOptions,
                mutationLock,
              })
            },
            activate: async (next, prepared) => {
              assertUnchanged()
              if (configured && !next.pendingProfile) {
                const securityPolicy = commitOptions.profileTrust?.policy(
                  prepared.profile.profile,
                  connectionExecutionDigest(prepared.connection),
                )
                await new ProfileActionService({
                  host: {
                    state: () => next.app.state(),
                    configuration: next.app.configuration,
                    runtime: next.app.runtimeSelection,
                  },
                  profiles: [prepared.profile],
                  ...(securityPolicy ? { securityPolicy } : {}),
                }).select({
                  operationId: `operation-setup-profile-${randomUUID()}`,
                  ref: prepared.profile.id,
                })
              }
              await activateProductionConnection(
                next.app,
                prepared.connection.id,
                productionConnectionsForSelection(prepared, connections),
                connectionOperationId,
              )
            },
          })
          configured = true
          // Later saves do not validate, so a request begun for another selection has no reader.
          validations.close()
          requireReplacementCredential = false
          workspaceRequest = snapshotWorkspaceRequest(selection.workspaceRequest)
          openedBytes = readNoFollow(configPath, 2 * 1024 * 1024)
        })
      } finally {
        releaseKeyContext?.()
      }
    }),
  }
}

/** Setup shows a commit error's message as is, so a missing keyring names its fix there. */
function withKeyringFix<Args extends unknown[]>(
  commit: (...args: Args) => Promise<void>,
): (...args: Args) => Promise<void> {
  return async (...args) => {
    try {
      await commit(...args)
    } catch (error) {
      if (isCredentialStoreUnavailable(error))
        throw new Error(credentialStoreUnavailableMessage(), { cause: error })
      throw error
    }
  }
}
