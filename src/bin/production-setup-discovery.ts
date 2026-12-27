import type { SetupCatalog } from '../startup/setup-catalog.js'
import {
  bridgeCatalogTarget,
  bridgeRunnerSupportsModel,
} from '../adapters/connections/cli-bridge-model-route.js'
import { harnessDisplayName } from '@tangle-network/agent-interface/harness'
import {
  DEFAULT_TANGLE_INFERENCE_ENDPOINT,
  isLoopbackEndpoint,
  stripCliBridgeVersion,
} from '../adapters/connections/production-connection-endpoints.js'
import { DEFAULT_TANGLE_SANDBOX_ENDPOINT } from '../adapters/connections/production-connection-types.js'
import {
  type CliBridgeSeat,
  readCliBridgeSeats,
  startLocalCliBridge,
} from '../adapters/connections/local-cli-bridge-launcher.js'
import { readConnectionCredential } from '../adapters/connections/production-connections.js'
import type { ProductionCompositionConfig } from '../app/production-composition.js'
import type { ProfileRecord } from '../app/profile-types.js'
import { discoverProfiles } from '../app/profiles.js'
import { snapshotWorkspaceRequest } from '../app/workspace-request.js'
import type { ConnectionRecord } from '../domain/entities.js'
import { createConnectionId } from '../domain/ids.js'
import { productionActiveProfile } from './production-active-profile.js'
import {
  DEFAULT_CLI_BRIDGE_ENDPOINT,
  normalizeBridgeEndpoint,
  ProductionBridgeRequestError,
} from './production-bridge-client.js'
import {
  type BridgeDiscoveryRequest,
  type BridgeDiscoveryResult,
  discoverBridge,
} from './production-bridge-discovery.js'
import { recoverPendingConnectionCredentialRemoval } from './production-connection-credential-cleanup.js'
import { configuredDatabaseKeyFile } from './production-credential-context.js'
import { databaseKeyNotice, plannedDatabaseKeyFile } from './production-database-key.js'
import { productionConfigPath, resolveProductionDatabaseKeyFile } from './production-key-path.js'
import {
  projectSetupProfiles,
  targetKey,
  trustedProfileSources,
} from './production-profile-projection.js'
import { recoverPendingProductionCredential } from './production-setup-credentials.js'
import type { ProductionStartupSetup } from './production-setup-types.js'
import {
  ProductionStartupError,
  type ProductionStartupLoadOptions,
  productionConnectionOptions,
} from './production-startup.js'
import { publishedProfileSource } from './published-profile.js'
import { defaultBraidDataDirectory } from './state-path.js'

export { DEFAULT_CLI_BRIDGE_ENDPOINT } from './production-bridge-client.js'

function cliBridgeEndpoint(options: ProductionStartupLoadOptions): string {
  return options.cliBridgeEndpoint ?? DEFAULT_CLI_BRIDGE_ENDPOINT
}

function canonicalBridgeEndpoint(options: ProductionStartupLoadOptions): string {
  const configured = cliBridgeEndpoint(options)
  try {
    const endpoint = stripCliBridgeVersion(normalizeBridgeEndpoint(configured))
    if (new URL(endpoint).protocol === 'http:' && !isLoopbackEndpoint(endpoint)) {
      throw new ProductionBridgeRequestError(
        'BRIDGE_ENDPOINT_INVALID',
        endpoint,
        'CLI Bridge discovery rejects remote HTTP; use HTTPS or a loopback endpoint',
      )
    }
    return endpoint
  } catch (error) {
    throw new ProductionStartupError(
      'PRODUCTION_CONFIGURATION_INVALID',
      error instanceof ProductionBridgeRequestError
        ? error.message
        : 'The selected CLI Bridge endpoint is invalid; use an HTTP(S) URL without credentials, query, or fragment data',
      error,
    )
  }
}

/**
 * A loopback Bridge answers /v1/models only after probing each runner's sign-in and catalog:
 * 8.5 to 11.4 s per call in a fresh Tangle Sandbox with Bridge 0.4.1 (2026-12-14), past the 10 s
 * default that guards remote endpoints. A refused connection still fails at once.
 */
const LOCAL_BRIDGE_DISCOVERY_TIMEOUT_MS = 30_000

/**
 * Reads the bridge catalog, first starting the installed Bridge (or `cli-bridge` on PATH) when
 * nothing accepted a connection at a loopback endpoint. Without either, the only diagnostic is the
 * setup notice.
 */
async function discoverLocalBridge(
  startup: ProductionStartupLoadOptions,
  endpoint: string,
  request: BridgeDiscoveryRequest = {},
): Promise<BridgeDiscoveryResult> {
  const options = {
    ...startup,
    discoveryTimeoutMs: startup.discoveryTimeoutMs ?? LOCAL_BRIDGE_DISCOVERY_TIMEOUT_MS,
  }
  const first = await discoverBridge(options, endpoint, request)
  if (first.unreachable !== true) return first
  const launch = await startLocalCliBridge(endpoint, {
    dataDirectory: defaultBraidDataDirectory(),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  })
  switch (launch.status) {
    case 'remote':
      return first
    case 'started':
      return discoverBridge(options, endpoint, request)
    case 'missing':
      return {
        health: {
          status: 'unreachable',
          checkedAt: new Date().toISOString(),
          message: 'No CLI Bridge is installed or running',
        },
        models: [],
        diagnostics: [launch.notice],
      }
    case 'failed': {
      // No Bridge to ask, so the seats come from the installed package's command, if it runs.
      const seats = request.seats === true ? await readCliBridgeSeats() : undefined
      return {
        ...first,
        diagnostics: [launch.notice, ...first.diagnostics],
        ...(seats === undefined ? {} : { seats }),
      }
    }
  }
}

/** The runners Braid runs through the Bridge; other Bridge seats are not offered in setup. */
const BRAID_RUNNERS = new Set(['claude-code', 'codex', 'opencode', 'pi'])

function seatProblem(seat: CliBridgeSeat): string | undefined {
  switch (seat.status) {
    case 'authenticated':
    case 'configured':
      return undefined
    case 'signed_out':
      return 'signed out'
    case 'missing':
      return 'not installed'
    default:
      return 'sign-in state unknown'
  }
}

/**
 * One line per Braid runner that cannot run yet, naming the Bridge's fix command when it gives one
 * (the Bridge owns each runner's sign-in and install commands). A runner with any usable seat
 * (OpenCode reports one row per provider) gets no line.
 */
export function agentNotices(seats: readonly CliBridgeSeat[] | undefined): readonly string[] {
  if (seats === undefined) return []
  return [...unavailableSeats(seats)].map(
    ([runner, seat]) =>
      `${harnessDisplayName(runner)}: ${seatProblem(seat)}${seat.fix ? ` · run: ${seat.fix}` : ''}`,
  )
}

function unavailableSeats(seats: readonly CliBridgeSeat[]): ReadonlyMap<string, CliBridgeSeat> {
  const usable = new Set(
    seats.filter((seat) => seatProblem(seat) === undefined).map((seat) => seat.harness),
  )
  const unavailable = new Map<string, CliBridgeSeat>()
  for (const seat of seats) {
    if (
      !usable.has(seat.harness) &&
      BRAID_RUNNERS.has(seat.harness) &&
      !unavailable.has(seat.harness)
    ) {
      unavailable.set(seat.harness, seat)
    }
  }
  return unavailable
}

function cliBridgeConnection(
  endpoint: string,
  health: ConnectionRecord['lastHealth'],
): ConnectionRecord {
  const now = new Date().toISOString()
  return {
    id: createConnectionId('connection-local-cli-bridge'),
    kind: 'cli-bridge',
    name: 'Local CLI Bridge',
    endpoint,
    providerOptions: {
      transport: 'local',
      capabilityHints: ['stream', 'usage'],
    },
    createdAt: now,
    updatedAt: now,
    lastHealth: health,
  }
}

export function tangleConnection(
  kind: Extract<ConnectionRecord['kind'], 'tangle-inference' | 'tangle-sandbox'>,
  now: string,
): ConnectionRecord {
  const inference = kind === 'tangle-inference'
  return {
    id: createConnectionId(inference ? 'connection-tangle-inference' : 'connection-tangle-sandbox'),
    kind,
    name: inference ? 'Tangle Inference' : 'Tangle Sandbox',
    endpoint: inference ? DEFAULT_TANGLE_INFERENCE_ENDPOINT : DEFAULT_TANGLE_SANDBOX_ENDPOINT,
    providerOptions: {
      transport: 'https',
      capabilityHints: inference ? ['stream', 'usage'] : ['stream', 'placement', 'usage'],
    },
    createdAt: now,
    updatedAt: now,
    lastHealth: { status: 'unknown' },
  }
}

/**
 * Braid's bundled profile for each Tangle connection: OpenCode on GLM-5.3 through Tangle Router in a
 * Sandbox, and GLM-5.3 as a direct chat on Tangle Inference, which runs only `cli-base` profiles.
 */
const CLOUD_PROFILES = {
  'tangle-sandbox': 'coding-agent',
  'tangle-inference': 'router-chat',
} as const

type ConnectionProfiles = Partial<Record<ConnectionRecord['kind'], ProfileRecord['id']>>

/** A Tangle connection kind and the bundled profile setup selects with it. */
export interface CloudProfileChoice {
  readonly kind: keyof typeof CLOUD_PROFILES
  readonly record: ProfileRecord
}

/** Each Tangle connection's bundled profile from Braid's own catalog; none under `--profile`. */
export async function discoverCloudProfiles(
  options: ProductionStartupLoadOptions,
): Promise<readonly CloudProfileChoice[]> {
  if (options.profileReference !== undefined) return []
  const sources = Object.entries(CLOUD_PROFILES).flatMap(([kind, name]) => {
    const source = publishedProfileSource(name)
    return source === undefined ? [] : [{ kind: kind as keyof typeof CLOUD_PROFILES, source }]
  })
  const discovered = await discoverProfiles({
    explicit: sources.map(({ source }) => source),
    resolverContext: { workspaceRoot: options.workspace },
  })
  return sources.flatMap(({ kind, source }) => {
    const record = discovered.profiles.find(
      (candidate) => candidate.source.reference === source.reference,
    )
    return record === undefined ? [] : [{ kind, record }]
  })
}

/**
 * Adds each bundled cloud profile a list lacks, and names per Tangle connection the profile setup
 * selects with it: the listed record when the list already holds the same profile.
 */
export function withCloudProfiles(
  profiles: readonly ProfileRecord[],
  cloud: readonly CloudProfileChoice[],
): {
  readonly profiles: readonly ProfileRecord[]
  readonly connectionProfiles: ConnectionProfiles
} {
  const listed = [...profiles]
  const connectionProfiles: ConnectionProfiles = {}
  for (const { kind, record } of cloud) {
    const present = listed.find((profile) => profile.digest === record.digest)
    if (present === undefined) listed.push(record)
    connectionProfiles[kind] = (present ?? record).id
  }
  return { profiles: listed, connectionProfiles }
}

function refreshCatalog(catalog: SetupCatalog, bridge: BridgeDiscoveryResult): void {
  catalog.update(
    bridge.models.flatMap((model) => {
      const target = bridgeCatalogTarget(model.id, model.backend)
      if (!target || !bridgeRunnerSupportsModel(target.runner, target.model)) return []
      const route = target.route
      if (bridge.health.status !== 'healthy') return [{ route, problem: 'Bridge is not ready' }]
      if (!bridge.readyRunners?.includes(target.runner))
        return [{ route, problem: 'Bridge reports runner unavailable' }]
      const status = model.authentication?.status
      if (status === 'configured' || status === 'authenticated') return [{ route }]
      if (status)
        return [
          {
            route,
            problem: status === 'missing' ? 'runner not installed' : 'runner sign-in required',
          },
        ]
      // Earlier Bridges publish routes and backend readiness without per-model sign-in facts.
      // Their local command fallback describes this machine, not necessarily this Bridge.
      return [{ route }]
    }),
    bridge.health.status !== 'healthy'
      ? 'Bridge is not ready'
      : bridge.models.length === 0
        ? 'Bridge returned no usable model list'
        : 'absent from Bridge catalog',
  )
}

/** Composes first-run setup from independently bounded bridge and profile services. */
export async function loadProductionSetup(
  options: ProductionStartupLoadOptions,
  catalog?: SetupCatalog,
): Promise<ProductionStartupSetup> {
  if (!options.workspace) {
    throw new ProductionStartupError(
      'PRODUCTION_CONFIGURATION_REQUIRED',
      'Production startup requires a workspace path',
    )
  }
  const configPath = productionConfigPath(options.workspace, options.configPath)
  if (options.databaseKeyFile !== undefined) {
    resolveProductionDatabaseKeyFile(options.databaseKeyFile, configPath, options.workspace)
  }
  await recoverPendingProductionCredential(configPath, {
    ...(options.credentialStore === undefined ? {} : { credentialStore: options.credentialStore }),
    ...(options.credentialContext === undefined
      ? {}
      : { credentialContext: options.credentialContext }),
  })
  await recoverPendingConnectionCredentialRemoval(configPath, {
    ...(options.credentialStore === undefined ? {} : { credentialStore: options.credentialStore }),
    ...(options.credentialContext === undefined
      ? {}
      : { credentialContext: options.credentialContext }),
    ...(options.credentialRefResolver === undefined
      ? {}
      : { credentialRefResolver: options.credentialRefResolver }),
  })
  const endpoint = canonicalBridgeEndpoint(options)
  const [bridge, discovered, cloud, keyFile] = await Promise.all([
    // Seats describe this machine's runners, so discovery reads them only from a loopback Bridge.
    discoverLocalBridge(options, endpoint, {
      seats: true,
      ...(catalog
        ? {
            onSeats: (seats: readonly CliBridgeSeat[]) => {
              const problems = new Map<string, string>()
              for (const [runner, seat] of unavailableSeats(seats)) {
                if (seat.status === 'signed_out') problems.set(runner, 'signed out')
                if (seat.status === 'missing') problems.set(runner, 'not installed')
              }
              catalog.updateSeats(problems)
            },
            onCatalog: (result: BridgeDiscoveryResult) => refreshCatalog(catalog, result),
            selection: catalog.selected.promise,
          }
        : {}),
    }),
    discoverProfiles({
      explicit: trustedProfileSources(options),
      resolverContext: { workspaceRoot: options.workspace },
    }),
    discoverCloudProfiles(options),
    plannedDatabaseKeyFile(options, configuredDatabaseKeyFile(configPath)),
  ])
  if (catalog) {
    refreshCatalog(catalog, bridge)
    await catalog.save()
  }
  const route = await catalog?.finish()
  const seats = bridge.seats
  const models = catalog
    ? bridge.models.filter((model) => catalog.status(model.id) === 'confirmed')
    : bridge.models
  const projected = projectSetupProfiles(options, endpoint, models, discovered)
  // Setup also offers each Tangle connection's bundled profile, which runs through Tangle Router
  // billed to the account, and selects it for that connection. They join a list that already has a
  // choice, so the preselected route and the no-agent recovery screen stay as they were.
  const offered =
    projected.profiles.length === 0 ? undefined : withCloudProfiles(projected.profiles, cloud)
  const profiles = { ...projected, profiles: offered?.profiles ?? projected.profiles }
  const now = new Date().toISOString()
  const workspaceRequest = snapshotWorkspaceRequest(options.workspaceRequest)
  const local = cliBridgeConnection(endpoint, bridge.health)
  const selected = route && profiles.profiles.find((record) => targetKey(record.profile) === route)
  const notices = [...agentNotices(seats)]
  for (const route of catalog?.initialRows ?? []) {
    const status = catalog?.status(route)
    if (status?.startsWith('unavailable')) notices.push(route + ' · ' + status)
  }
  const initialProfileId = selected ? selected.id : profiles.initialProfileId
  const reviewFirst =
    !catalog?.browseProfiles &&
    (route ? Boolean(selected) : profiles.initialReady === true) &&
    bridge.health.status === 'healthy'
  return {
    configPath,
    profiles: profiles.profiles,
    connections: [
      local,
      tangleConnection('tangle-inference', now),
      tangleConnection('tangle-sandbox', now),
    ],
    diagnostics: [
      ...bridge.diagnostics,
      ...profiles.diagnostics,
      ...(route && !selected
        ? [route + ' · unavailable · cannot create a compatible AgentProfile']
        : []),
    ],
    ...(initialProfileId === undefined ? {} : { initialProfileId }),
    ...(reviewFirst ? { initialConnectionId: local.id, startAt: 'confirm' as const } : {}),
    ...(offered === undefined || Object.keys(offered.connectionProfiles).length === 0
      ? {}
      : { connectionProfiles: offered.connectionProfiles }),
    ...(notices.length === 0 ? {} : { agentNotices: notices }),
    ...(keyFile === undefined
      ? {}
      : { plannedDatabaseKeyFile: keyFile, databaseKeyNotice: databaseKeyNotice(keyFile) }),
    ...(workspaceRequest === undefined ? {} : { workspaceRequest }),
    verification: {
      status: 'unverified',
      detail:
        'Discovery only: /health and /v1/models do not prove that the selected model can authenticate or run.',
    },
  }
}

/** Rebuilds the profile picker after restart without changing the active profile. */
export async function loadProductionProfileCatalog(
  options: ProductionStartupLoadOptions,
  production: ProductionCompositionConfig,
  connectionId: string,
): Promise<readonly ProfileRecord[]> {
  const connection = production.connections.find((record) => record.id === connectionId)
  if (connection === undefined) {
    throw new ProductionStartupError(
      'PRODUCTION_CONNECTION_REQUIRED',
      'The selected production connection does not exist',
    )
  }
  const published =
    options.profileReference === undefined
      ? publishedProfileSource(production.profile.name)
      : undefined
  const discovered = await discoverProfiles({
    explicit: [...trustedProfileSources(options), ...(published === undefined ? [] : [published])],
    resolverContext: { workspaceRoot: options.workspace },
  })
  const configured = productionActiveProfile(production.profile)
  const active =
    discovered.profiles.find((record) => record.digest === configured.digest) ?? configured
  const seenDigests = new Set([active.digest])
  const profiles = [
    active,
    ...discovered.profiles.filter((record) => {
      if (seenDigests.has(record.digest)) return false
      seenDigests.add(record.digest)
      return true
    }),
  ]
  const merged = { profiles, issues: discovered.issues }
  if (connection.kind !== 'cli-bridge') {
    return projectSetupProfiles(options, connection.endpoint ?? '', [], merged, connection.kind)
        .profiles
  }
  const endpoint = canonicalBridgeEndpoint({
    ...options,
    ...(connection.endpoint === undefined ? {} : { cliBridgeEndpoint: connection.endpoint }),
  })
  const bridge = await discoverLocalBridge(
    {
      ...options,
      cliBridgeEndpoint: endpoint,
      bridgeAuth:
        (await readConnectionCredential(
          connection,
          { ...productionConnectionOptions(options), ...production.connectionOptions },
          endpoint,
        )) ?? '',
    },
    endpoint,
  )
  return projectSetupProfiles(options, endpoint, bridge.models, merged).profiles
}
