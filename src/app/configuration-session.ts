import { compareCodeUnits } from '../domain/code-unit-order.js'
import type { ConnectionHealth, ConnectionKind, ConnectionRecord } from '../domain/entities.js'
import type { Digest } from '../domain/ids.js'
import { redactSensitiveText } from '../domain/redaction.js'
import { ConnectionRegistry } from './connections.js'
import type { ProfileRecord } from './profile-types.js'
import {
  snapshotWorkspaceRequest,
  type WorkspaceRequest,
  workspaceRequestErrorMessage,
} from './workspace-request.js'

export type ConfigurationStep =
  | 'profile'
  | 'connection'
  | 'workspace'
  | 'confirm'
  | 'complete'
  | 'cancelled'

export type ConfigurationBackTarget = 'profile' | 'connection' | 'workspace'

export type ConfigurationErrorCode =
  | 'PROFILE_NOT_FOUND'
  | 'CONNECTION_NOT_FOUND'
  | 'PROFILE_REQUIRED'
  | 'CONNECTION_REQUIRED'
  | 'WORKSPACE_INVALID'
  | 'FILE_LIFETIME_INVALID'
  | 'NO_PROFILES'
  | 'NO_CONNECTIONS'
  | 'ALREADY_FINISHED'

export class ConfigurationSessionError extends Error {
  readonly code: ConfigurationErrorCode

  constructor(code: ConfigurationErrorCode, message: string) {
    super(message)
    this.name = 'ConfigurationSessionError'
    this.code = code
  }
}

export interface ProfileChoice {
  readonly id: ProfileRecord['id']
  readonly label: string
  readonly description: string
  readonly source: string
  readonly digest: Digest
  readonly profile: ProfileRecord
}

export interface ConnectionChoice {
  readonly id: ConnectionRecord['id']
  readonly label: string
  readonly description: string
  readonly kind: ConnectionKind
  readonly health: ConnectionHealth['status']
  readonly connection: ConnectionRecord
}

export interface ConfigurationSelection {
  readonly profile: ProfileRecord
  readonly connection: ConnectionRecord
  readonly profileDigest: Digest
  readonly connectionDigest: Digest
  readonly workspaceRequest?: Readonly<WorkspaceRequest>
}

export interface ConfigurationFileLifetime {
  readonly lifecycle: 'ephemeral' | 'retained'
  readonly idleTtlSeconds?: number
}

/** Uses the existing connection validator, without mutating the saved or live record. */
export function connectionWithFileLifetime(
  connection: ConnectionRecord,
  lifetime: ConfigurationFileLifetime,
): ConnectionRecord {
  if (connection.kind !== 'tangle-sandbox' && connection.kind !== 'agent-provider') {
    throw new ConfigurationSessionError(
      'CONNECTION_REQUIRED',
      'The selected connection has no cloud workspace',
    )
  }
  if (
    (connection.providerOptions.lifecycle ?? 'ephemeral') === lifetime.lifecycle &&
    connection.providerOptions.idleTtlSeconds === lifetime.idleTtlSeconds
  )
    return connection
  const providerOptions = { ...connection.providerOptions, lifecycle: lifetime.lifecycle }
  delete providerOptions.idleTtlSeconds
  if (lifetime.idleTtlSeconds !== undefined)
    providerOptions.idleTtlSeconds = lifetime.idleTtlSeconds
  return new ConnectionRegistry().upsert({
    ...connection,
    providerOptions,
    updatedAt: new Date().toISOString(),
  })
}

export interface ConfigurationEffectiveValues {
  readonly runner: string
  readonly model: string
  readonly effort: string
  readonly workdir: string
  readonly workspaceRequest?: Readonly<WorkspaceRequest>
  readonly verification: string
  readonly unsupported: readonly string[]
}

export interface ConfigurationSessionState {
  readonly step: ConfigurationStep
  readonly profiles: readonly ProfileChoice[]
  readonly connections: readonly ConnectionChoice[]
  readonly selectedProfileId?: ProfileRecord['id']
  readonly selectedConnectionId?: ConnectionRecord['id']
  readonly selection?: ConfigurationSelection
  readonly error?: ConfigurationSessionError
  /** One line per local agent that cannot run yet, each naming the command that fixes it. */
  readonly agentNotices: readonly string[]
  /** What applying will write that the user should know first, such as a new key file. */
  readonly databaseKeyNotice?: string
}

export interface ConfigurationSessionOptions {
  readonly profiles: readonly ProfileRecord[]
  readonly connections: readonly ConnectionRecord[]
  readonly initialProfileId?: ProfileRecord['id']
  readonly initialConnectionId?: ConnectionRecord['id']
  /**
   * Open on the review step when both initial choices exist and the connection needs no cloud
   * workspace: first run then asks for one confirmation, and back still reaches every choice.
   */
  readonly startAt?: 'confirm'
  readonly agentNotices?: readonly string[]
  readonly databaseKeyNotice?: string
  /** Optional provider-neutral request selected for cloud-workspace connections. */
  readonly workspaceRequest?: WorkspaceRequest
  /**
   * The profile each connection kind selects until the user chooses a profile. First run
   * preselects a route on this machine, often keyless OpenCode; a Tangle Sandbox would run that
   * route on the sandbox's shared free quota and bill no model use to the account.
   */
  readonly connectionProfiles?: Readonly<Partial<Record<ConnectionKind, ProfileRecord['id']>>>
}

function kindLabel(kind: ConnectionKind): string {
  switch (kind) {
    case 'cli-bridge':
      return 'CLI'
    case 'tangle-inference':
      return 'Inference'
    case 'agent-provider':
      return 'Registered provider'
    case 'tangle-sandbox':
      return 'Sandbox'
  }
}

function profileChoice(record: ProfileRecord): ProfileChoice {
  const profile = record.profile
  const runner = profile.harness ?? 'runner selected by connection'
  const model = profile.model?.default ?? 'model selected by connection'
  const effort = profile.model?.reasoningEffort
  const details = [runner, model, effort].filter((value): value is string => value !== undefined)
  return Object.freeze({
    id: record.id,
    label: record.displayName,
    description: `${record.source.label} · ${details.join(' · ')}`,
    source: record.source.label,
    digest: record.digest,
    profile: record,
  })
}

function connectionChoice(record: ConnectionRecord): ConnectionChoice {
  const credential = record.credentialRef === undefined ? 'unconfigured' : 'ready'
  const details = [kindLabel(record.kind), record.lastHealth.status, credential].filter(
    (value): value is string => value !== undefined,
  )
  return Object.freeze({
    id: record.id,
    label: record.name,
    description: details.join(' · '),
    kind: record.kind,
    health: record.lastHealth.status,
    connection: record,
  })
}

function sortedProfiles(records: readonly ProfileRecord[]): readonly ProfileRecord[] {
  return [...records].sort((left, right) =>
    compareCodeUnits(
      `${left.displayName}\u0000${left.id}`,
      `${right.displayName}\u0000${right.id}`,
    ),
  )
}

function sortedConnections(records: readonly ConnectionRecord[]): readonly ConnectionRecord[] {
  const order: Readonly<Record<ConnectionKind, number>> = {
    'cli-bridge': 0,
    'tangle-inference': 1,
    'tangle-sandbox': 2,
    'agent-provider': 3,
  }
  return [...records].sort((left, right) =>
    compareCodeUnits(
      `${order[left.kind]}\u0000${left.name}\u0000${left.id}`,
      `${order[right.kind]}\u0000${right.name}\u0000${right.id}`,
    ),
  )
}

function freezeState(state: ConfigurationSessionState): ConfigurationSessionState {
  return Object.freeze({
    ...state,
    profiles: Object.freeze([...state.profiles]),
    connections: Object.freeze([...state.connections]),
    agentNotices: Object.freeze([...state.agentNotices]),
  })
}

function clearError(state: ConfigurationSessionState): ConfigurationSessionState {
  const next = { ...state }
  delete next.error
  return freezeState(next)
}

function clearSelection(state: ConfigurationSessionState): ConfigurationSessionState {
  const next = { ...state }
  delete next.selection
  return freezeState(next)
}

/**
 * Coordinates setup choices without owning durable state or credentials.
 * The consumer decides how a committed selection changes the next run.
 */
export class ConfigurationSession {
  readonly #profiles: readonly ProfileChoice[]
  readonly #connections: readonly ConnectionChoice[]
  readonly #connectionRegistry: ConnectionRegistry
  #workspaceRequest: Readonly<WorkspaceRequest> | undefined
  readonly #initialProfileId: ProfileRecord['id'] | undefined
  readonly #connectionProfiles: Readonly<Partial<Record<ConnectionKind, ProfileRecord['id']>>>
  #profileChosen = false
  #state: ConfigurationSessionState

  constructor(options: ConfigurationSessionOptions) {
    const profiles = sortedProfiles(options.profiles).map(profileChoice)
    const connections = sortedConnections(options.connections).map(connectionChoice)
    this.#profiles = Object.freeze(profiles)
    this.#connections = Object.freeze(connections)
    this.#connectionRegistry = new ConnectionRegistry(
      connections.map((choice) => choice.connection),
    )
    this.#workspaceRequest = snapshotWorkspaceRequest(options.workspaceRequest)
    this.#initialProfileId = options.initialProfileId
    this.#connectionProfiles = Object.freeze({ ...options.connectionProfiles })
    const initialConnection = connections.find(
      (choice) => choice.id === options.initialConnectionId,
    )
    const opensOnReview =
      options.startAt === 'confirm' &&
      profiles.some((choice) => choice.id === options.initialProfileId) &&
      initialConnection !== undefined &&
      initialConnection.connection.kind !== 'tangle-sandbox' &&
      initialConnection.connection.kind !== 'agent-provider'
    if (opensOnReview) this.#connectionRegistry.select({ connectionId: initialConnection.id })
    this.#state = freezeState({
      step: opensOnReview ? 'confirm' : 'profile',
      profiles: this.#profiles,
      connections: this.#connections,
      agentNotices: options.agentNotices ?? [],
      ...(options.databaseKeyNotice === undefined
        ? {}
        : { databaseKeyNotice: options.databaseKeyNotice }),
      ...(options.initialProfileId === undefined
        ? {}
        : { selectedProfileId: options.initialProfileId }),
      ...(options.initialConnectionId === undefined
        ? {}
        : { selectedConnectionId: options.initialConnectionId }),
    })
  }

  get state(): ConfigurationSessionState {
    return this.#state
  }

  selectProfile(id: string): ConfigurationSessionState {
    this.#assertSelectable()
    if (this.#profiles.length === 0) {
      return this.#fail('NO_PROFILES', 'No AgentProfiles are available for this workspace')
    }
    const profile = this.#profiles.find((choice) => choice.id === id)
    if (!profile) return this.#fail('PROFILE_NOT_FOUND', 'That AgentProfile is no longer available')
    this.#profileChosen = true
    this.#state = clearError(
      clearSelection({
        ...this.#state,
        step: 'connection',
        selectedProfileId: profile.id,
      }),
    )
    return this.#state
  }

  selectConnection(id: string): ConfigurationSessionState {
    this.#assertSelectable()
    if (this.#connections.length === 0) {
      return this.#fail('NO_CONNECTIONS', 'No connections are configured for this workspace')
    }
    const connection = this.#connections.find((choice) => choice.id === id)
    if (!connection)
      return this.#fail('CONNECTION_NOT_FOUND', 'That connection is no longer available')
    this.#connectionRegistry.select({ connectionId: connection.id })
    const selectedProfileId = this.#profileFor(connection.connection.kind)
    this.#state = clearError(
      clearSelection({
        ...this.#state,
        ...(selectedProfileId === undefined ? {} : { selectedProfileId }),
        step:
          connection.connection.kind === 'tangle-sandbox' ||
          connection.connection.kind === 'agent-provider'
            ? 'workspace'
            : 'confirm',
        selectedConnectionId: connection.id,
      }),
    )
    return this.#state
  }

  back(): ConfigurationSessionState {
    const target =
      this.#state.step === 'workspace'
        ? 'connection'
        : this.#state.step === 'confirm' || this.#state.step === 'complete'
          ? this.#workspaceTarget()
          : 'profile'
    return this.backTo(target)
  }

  backTo(target: ConfigurationBackTarget): ConfigurationSessionState {
    this.#assertOpen()
    if (target === 'connection' && this.#state.selectedProfileId === undefined) {
      return this.#fail('PROFILE_REQUIRED', 'Choose an AgentProfile before continuing')
    }
    if (target === 'workspace') {
      const selectedConnection = this.#selectedConnection()
      if (selectedConnection === undefined) {
        return this.#fail('CONNECTION_REQUIRED', 'Choose a connection before continuing')
      }
      if (
        selectedConnection.connection.kind !== 'tangle-sandbox' &&
        selectedConnection.connection.kind !== 'agent-provider'
      ) {
        return this.#fail('CONNECTION_REQUIRED', 'The selected connection has no cloud workspace')
      }
    }
    this.#state = clearError(clearSelection({ ...this.#state, step: target }))
    return this.#state
  }

  submitWorkspace(
    request: WorkspaceRequest | undefined,
    lifetime?: ConfigurationFileLifetime,
  ): ConfigurationSessionState {
    this.#assertSelectable()
    const connectionId = this.#state.selectedConnectionId
    if (this.#state.step !== 'workspace' || connectionId === undefined) {
      return this.#fail('CONNECTION_REQUIRED', 'Choose a cloud workspace connection first')
    }
    let workspaceRequest: Readonly<WorkspaceRequest> | undefined
    try {
      workspaceRequest = snapshotWorkspaceRequest(request)
    } catch (error) {
      return this.#fail('WORKSPACE_INVALID', workspaceRequestErrorMessage(error))
    }
    if (lifetime !== undefined) {
      try {
        const connection = this.#connectionRegistry.select({ connectionId }).record
        this.#connectionRegistry.upsert(connectionWithFileLifetime(connection, lifetime))
      } catch (error) {
        return this.#fail(
          'FILE_LIFETIME_INVALID',
          redactSensitiveText(
            error instanceof Error ? error.message : 'Invalid file lifetime',
            512,
          ),
        )
      }
    }
    this.#workspaceRequest = workspaceRequest
    this.#state = clearError({ ...this.#state, step: 'confirm' })
    return this.#state
  }

  confirm(): ConfigurationSelection {
    if (this.#state.step === 'complete' && this.#state.selection !== undefined) {
      return this.#state.selection
    }
    const selected = this.previewSelection()
    this.#state = freezeState({
      ...this.#state,
      step: 'complete',
      selection: selected,
    })
    this.#state = clearError(this.#state)
    return selected
  }

  previewSelection(): ConfigurationSelection {
    this.#assertOpen()
    const profileId = this.#state.selectedProfileId
    if (profileId === undefined) {
      this.#fail('PROFILE_REQUIRED', 'Choose an AgentProfile before continuing')
      throw this.#state.error
    }
    const connectionId = this.#state.selectedConnectionId
    if (connectionId === undefined) {
      this.#fail('CONNECTION_REQUIRED', 'Choose a connection before continuing')
      throw this.#state.error
    }
    const profile = this.#profiles.find((choice) => choice.id === profileId)
    const connection = this.#connections.find((choice) => choice.id === connectionId)
    if (!profile) {
      this.#fail('PROFILE_NOT_FOUND', 'The selected AgentProfile is no longer available')
      throw this.#state.error
    }
    if (!connection) {
      this.#fail('CONNECTION_NOT_FOUND', 'The selected connection is no longer available')
      throw this.#state.error
    }
    const selectedConnection = this.#connectionRegistry.select({ connectionId })
    const selected: ConfigurationSelection = Object.freeze({
      profile: profile.profile,
      connection: selectedConnection.record,
      profileDigest: profile.digest,
      connectionDigest: selectedConnection.digest,
      ...(this.#workspaceRequest === undefined ||
      (connection.connection.kind !== 'tangle-sandbox' &&
        connection.connection.kind !== 'agent-provider')
        ? {}
        : { workspaceRequest: this.#workspaceRequest }),
    })
    return selected
  }

  cancel(): ConfigurationSessionState {
    if (this.#state.step === 'cancelled') {
      throw new ConfigurationSessionError(
        'ALREADY_FINISHED',
        'This configuration session is closed',
      )
    }
    this.#state = clearError(freezeState({ ...this.#state, step: 'cancelled' }))
    return this.#state
  }

  #fail(code: ConfigurationErrorCode, message: string): ConfigurationSessionState {
    const error = new ConfigurationSessionError(code, message)
    this.#state = freezeState({ ...this.#state, error })
    return this.#state
  }

  #selectedConnection(): ConnectionChoice | undefined {
    const id = this.#state.selectedConnectionId
    return id === undefined ? undefined : this.#connections.find((choice) => choice.id === id)
  }

  /** A profile the user chose holds; until then the profile follows the connection kind. */
  #profileFor(kind: ConnectionKind): ProfileRecord['id'] | undefined {
    if (this.#profileChosen) return this.#state.selectedProfileId
    const preferred = this.#connectionProfiles[kind] ?? this.#initialProfileId
    return preferred !== undefined && this.#profiles.some((choice) => choice.id === preferred)
      ? preferred
      : this.#state.selectedProfileId
  }

  #workspaceTarget(): ConfigurationBackTarget {
    return ['tangle-sandbox', 'agent-provider'].includes(
      this.#selectedConnection()?.connection.kind ?? '',
    )
      ? 'workspace'
      : 'connection'
  }

  #assertOpen(): void {
    if (this.#state.step === 'cancelled') {
      throw new ConfigurationSessionError(
        'ALREADY_FINISHED',
        'This configuration session is closed',
      )
    }
  }

  #assertSelectable(): void {
    if (this.#state.step === 'complete' || this.#state.step === 'cancelled') {
      throw new ConfigurationSessionError(
        'ALREADY_FINISHED',
        'This configuration session is closed',
      )
    }
  }
}
