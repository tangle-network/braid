import type { WorkspaceRequest } from '@tangle-network/agent-interface'
import type { ProductionConnectionOptions } from '../adapters/connections/production-connections.js'
import type { ProfileRecord } from '../app/profile-types.js'
import type { ConnectionRecord } from '../domain/entities.js'
import type { CredentialPort } from '../ports/credentials.js'
import type { ProductionCredentialContext } from './production-credential-context.js'

export interface ProductionStartupLoadOptions {
  readonly profileTrust?: import('../app/profile-executable-trust.js').ExecutableProfileTrust
  readonly workspace: string
  /** Attach to the shared journal as a viewer; `--read-only`. */
  readonly readOnly?: true
  /** Provider-neutral cloud workspace request. It is never copied into a connection record. */
  readonly workspaceRequest?: WorkspaceRequest
  readonly configPath?: string
  readonly profileReference?: string
  readonly connectionId?: string
  readonly model?: string
  readonly runner?: string
  readonly effort?: string
  /** Protected headless SQLite key file, absolute or relative to the config directory. */
  readonly databaseKeyFile?: string
  readonly fetch?: typeof fetch
  /** Explicit non-default bridge endpoint for isolated local or test setups. */
  readonly cliBridgeEndpoint?: string
  /** Optional in-memory bridge authorization; never persisted in startup config. */
  readonly bridgeAuth?: string
  /** Optional request-scoped model credential; key names only, never persisted in startup config. */
  readonly bridgeModelCredential?: ProductionConnectionOptions['bridgeModelCredential']
  /** Optional in-memory Tangle authorization; never persisted in startup config. */
  readonly tangleAuth?: string
  /** Discovery timeout for /health and /v1/models. */
  readonly discoveryTimeoutMs?: number
  /** Realistic bounded timeout for a cold first-run model request. */
  readonly modelValidationTimeoutMs?: number
  readonly credentialStore?: CredentialPort
  /** Shared key-backed store for setup, recovery, and the durable app. */
  readonly credentialContext?: ProductionCredentialContext
  readonly credentialRefResolver?: ProductionConnectionOptions['credentialRefResolver']
}

export interface ProductionSetupVerification {
  readonly status: 'unverified' | 'verified'
  readonly detail: string
}

export interface ProductionStartupSetup {
  readonly configPath: string
  readonly profiles: readonly ProfileRecord[]
  readonly connections: readonly ConnectionRecord[]
  readonly diagnostics: readonly string[]
  readonly initialProfileId?: ProfileRecord['id']
  readonly initialConnectionId?: ConnectionRecord['id']
  /** First run opens on review when the preselected agent is signed in and the Bridge answers. */
  readonly startAt?: 'confirm'
  /** Local agents that cannot run yet, each with the command that fixes it. */
  readonly agentNotices?: readonly string[]
  /** With no keyring and no key source, the key file the one confirm creates. */
  readonly plannedDatabaseKeyFile?: string
  /** Review line stating that key file before the confirm. */
  readonly databaseKeyNotice?: string
  /** Request shown in setup review when the selected provider supports cloud workspaces. */
  readonly workspaceRequest?: Readonly<WorkspaceRequest>
  /** The profile a connection kind selects until the user chooses one. */
  readonly connectionProfiles?: Readonly<
    Partial<Record<ConnectionRecord['kind'], ProfileRecord['id']>>
  >
  readonly verification: ProductionSetupVerification
}
