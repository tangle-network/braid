// The capability matrix's Tangle Sandbox place. Each cell gets its own retained Sandbox, created by packed
// Braid when the cell's first turn is admitted and deleted, by its exact identity, when the cell ends.
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'

import { Sandbox } from '@tangle-network/sandbox'

import { CellFailure } from '../live-bridge/capability-session.mjs'
import { evidenceValue } from '../live-bridge/redaction.mjs'
import { RELEASE_LIVE_CONFIG } from '../release/live-config.mjs'
import { profileFor } from './headless.mjs'
import { releaseProofRouting } from './model-defaults.mjs'
import {
  cleanupRetainedResourceByControlRef,
  cleanupRetainedResourceByRunId,
  retainedBox,
} from './tangle-sandbox-braid-stress.mjs'
import {
  observationFromResponses,
  sessionWorkspaceFilePath,
  shellQuote,
} from './tangle-sandbox-braid-stress-support.mjs'
import { workspaceRequestFor } from './workspace-request.mjs'

// A Sandbox a failed cleanup leaves behind stops itself after this long without a turn.
const IDLE_TTL_SECONDS = 900

function text(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** The endpoint, key and model for one runner's Sandbox cells; `undefined` key means the place is unreachable. */
export function sandboxSettings(runner, environment = process.env) {
  const name = runner.toUpperCase().replaceAll('-', '_')
  return {
    runner,
    endpoint:
      text(environment.BRAID_TANGLE_SANDBOX_ENDPOINT) ??
      RELEASE_LIVE_CONFIG.BRAID_TANGLE_SANDBOX_ENDPOINT,
    secret: text(environment.BRAID_TANGLE_SANDBOX_API_KEY) ?? text(environment.TANGLE_API_KEY),
    model:
      text(environment[`BRAID_CAPABILITY_SANDBOX_MODEL_${name}`]) ??
      text(environment.BRAID_TANGLE_SANDBOX_MODEL) ??
      RELEASE_LIVE_CONFIG.BRAID_TANGLE_SANDBOX_MODEL,
    modelProvider: text(environment.BRAID_TANGLE_SANDBOX_MODEL_PROVIDER) ?? 'tangle-router',
    workspaceRequest: workspaceRequestFor(environment),
  }
}

async function writeSandboxConfig(root, settings, credential) {
  const operationNamespace = randomUUID()
  const key = `sandbox-${settings.runner}`
  const workspace = join(root, `workspace-${key}-${operationNamespace}`)
  const configDirectory = join(workspace, '.braid')
  const profileDirectory = join(configDirectory, 'profiles')
  await mkdir(profileDirectory, { recursive: true, mode: 0o700 })
  const profile = profileFor({
    kind: 'tangle-sandbox',
    model: settings.model,
    runner: settings.runner,
    modelProvider: settings.modelProvider,
  })
  const profileFile = `profile-${key}.json`
  const profilePath = join(profileDirectory, profileFile)
  const databaseKeyFile = join(root, `database-key-${key}-${operationNamespace}`)
  await writeFile(databaseKeyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 })
  const now = new Date().toISOString()
  const connection = {
    id: 'connection-live-tangle-sandbox',
    kind: 'tangle-sandbox',
    name: 'Capability matrix Tangle Sandbox',
    endpoint: settings.endpoint,
    credentialRef: credential.recordRef,
    providerOptions: {
      ...releaseProofRouting(settings.runner, settings.model),
      lifecycle: 'retained',
      idleTtlSeconds: IDLE_TTL_SECONDS,
      transport: 'https',
    },
    createdAt: now,
    updatedAt: now,
    lastHealth: { status: 'unknown' },
  }
  const configPath = join(configDirectory, 'config.json')
  await writeFile(profilePath, `${JSON.stringify(profile, null, 2)}\n`, { mode: 0o600 })
  await writeFile(
    configPath,
    `${JSON.stringify(
      {
        format: 'braid-startup-config',
        schemaVersion: 2,
        databaseKeyFile,
        profile: `profiles/${profileFile}`,
        connectionId: connection.id,
        connections: [connection],
        workspaceRequest: settings.workspaceRequest,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )
  return {
    workspace,
    configPath,
    profilePath,
    profile,
    connection,
    key,
    operationNamespace,
    databaseKeyFile,
  }
}

function controlRefs(responses, runIds) {
  const refs = new Map()
  for (const runId of runIds) {
    const controlRef = observationFromResponses(responses, runId)?.controlRef
    if (controlRef?.environmentId !== undefined && !refs.has(controlRef.environmentId))
      refs.set(controlRef.environmentId, controlRef)
  }
  return [...refs.values()]
}

/**
 * The cell's workspace files as the runner's shell in the Sandbox sees them. Before the first run exposes
 * its Sandbox, `size` answers 0 (nothing is written yet) and the definite reads refuse to guess.
 */
function sandboxFiles(client, session, result) {
  let located
  async function locate() {
    if (located !== undefined) return located
    const [controlRef] = controlRefs(session.responses, result.runIds)
    if (controlRef === undefined) return undefined
    const box = await retainedBox(client, controlRef, 'Capability matrix workspace read')
    const probe = await sessionWorkspaceFilePath(box, controlRef, 'capability-matrix-probe')
    located = { box, cwd: posix.dirname(probe) }
    return located
  }
  async function shell(command, definite) {
    let place
    try {
      place = await locate()
    } catch (error) {
      if (definite) throw error
    }
    if (place === undefined) {
      if (!definite) return undefined
      throw new CellFailure(
        'error',
        'SANDBOX_WORKSPACE_UNREADABLE',
        'the run exposed no Sandbox identity, so its workspace could not be read',
        { layer: 'instrument' },
      )
    }
    const observed = await place.box.exec(`cd ${shellQuote(place.cwd)} && ${command}`)
    return typeof observed?.stdout === 'string' ? observed.stdout : ''
  }
  return {
    async size(name) {
      const output = await shell(`(wc -c < ${shellQuote(name)}) 2>/dev/null || echo 0`, false)
      return Number.parseInt(output ?? '0', 10) || 0
    },
    async text(name) {
      return await shell(`cat ${shellQuote(name)} 2>/dev/null || true`, true)
    },
    async exists(name) {
      const output = await shell(
        `if [ -e ${shellQuote(name)} ]; then echo yes; else echo no; fi`,
        true,
      )
      return output.trim() === 'yes'
    },
  }
}

/** Delete every Sandbox the cell's runs created, each by its exact identity, and say what was deleted. */
async function releaseSandboxes(client, result, responses) {
  if (result.runIds.length === 0) return { sandboxes: [] }
  const refs = controlRefs(responses, result.runIds)
  const sandboxes = []
  for (const controlRef of refs) {
    try {
      const cleanup = await cleanupRetainedResourceByControlRef(client, controlRef)
      sandboxes.push({ id: controlRef.environmentId, deleted: cleanup.confirmed === true })
    } catch (error) {
      sandboxes.push({
        id: controlRef.environmentId,
        deleted: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  if (refs.length === 0) {
    // No run exposed its Sandbox; one may still exist under the first run's name.
    try {
      const cleanup = await cleanupRetainedResourceByRunId(client, result.runIds[0])
      sandboxes.push({ byRunId: result.runIds[0], deleted: cleanup?.confirmed === true })
    } catch (error) {
      sandboxes.push({
        byRunId: result.runIds[0],
        deleted: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  for (const entry of sandboxes)
    if (!entry.deleted)
      process.stderr.write(
        `Sandbox not confirmed deleted: ${entry.id ?? `run ${entry.byRunId}`} (${entry.error ?? 'no confirmation'})\n`,
      )
  return { sandboxes: evidenceValue(sandboxes) }
}

/** User-level fixtures live in the Sandbox user's home, which exists only after the first turn. */
export async function plantSandboxFixture() {
  return {
    unknown:
      'the instrument cannot yet plant a user-level file in the Sandbox home before the runner starts',
  }
}

/** A retained Tangle Sandbox as a place for one cell (see `withCellSession`). */
export function sandboxPlace({ root, cell }, environment = process.env) {
  const settings = sandboxSettings(cell.runner, environment)
  if (settings.secret === undefined)
    throw new CellFailure(
      'unavailable',
      'SANDBOX_CREDENTIAL_REQUIRED',
      'no Sandbox key is set (BRAID_TANGLE_SANDBOX_API_KEY or TANGLE_API_KEY)',
      { layer: 'instrument' },
    )
  const client = new Sandbox({ baseUrl: settings.endpoint, apiKey: settings.secret })
  return {
    secret: settings.secret,
    targetKey: `cap-sandbox-${cell.runner}`,
    writeConfig: (credential) => writeSandboxConfig(root, settings, credential),
    files: ({ session, result }) => sandboxFiles(client, session, result),
    release: ({ result, responses }) => releaseSandboxes(client, result, responses),
  }
}
