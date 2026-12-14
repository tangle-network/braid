// The capability matrix's Tangle Sandbox place. Each cell gets its own retained Sandbox, created by packed
// Braid when the cell's first turn is admitted and deleted, by its exact identity, when the cell ends.
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix, relative } from 'node:path'

import { Sandbox } from '@tangle-network/sandbox'

import { PROOF_HOME_MARKER, plantFixture } from '../live-bridge/capability-fixtures.mjs'
import { CellFailure } from '../live-bridge/capability-session.mjs'
import { evidenceValue } from '../live-bridge/redaction.mjs'
import { RELEASE_LIVE_CONFIG } from '../release/live-config.mjs'
import { profileFor } from './headless.mjs'
import {
  interactiveResourceName,
  isOwnedInteractiveResource,
} from './interactive-resource-ownership.mjs'
import { interactiveRetainedBox } from './interactive-stop-evidence.mjs'
import { releaseProofRouting } from './model-defaults.mjs'
import { presentSandbox } from './provider-observation.mjs'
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

// Claude Code, Codex and Pi send the profile's model id to the Router as written, and the Router knows the
// id without Braid's `tangle-router/` prefix: with the prefix it answers `model_not_allowed` (runs
// 20261214T061802Z and 20261214T062756Z). OpenCode resolves the prefixed id through its provider table.
function routerModel(runner, model) {
  return runner === 'opencode' ? model : model.replace(/^tangle-router\//u, '')
}

/** The endpoint, key and model for one runner's Sandbox cells; `undefined` key means the place is unreachable. */
export function sandboxSettings(
  runner,
  environment = process.env,
  { releaseModelId = false } = {},
) {
  const name = runner.toUpperCase().replaceAll('-', '_')
  const releaseModel =
    text(environment.BRAID_TANGLE_SANDBOX_MODEL) ?? RELEASE_LIVE_CONFIG.BRAID_TANGLE_SANDBOX_MODEL
  return {
    runner,
    endpoint:
      text(environment.BRAID_TANGLE_SANDBOX_ENDPOINT) ??
      RELEASE_LIVE_CONFIG.BRAID_TANGLE_SANDBOX_ENDPOINT,
    secret: text(environment.BRAID_TANGLE_SANDBOX_API_KEY) ?? text(environment.TANGLE_API_KEY),
    model: releaseModelId
      ? releaseModel
      : (text(environment[`BRAID_CAPABILITY_SANDBOX_MODEL_${name}`]) ??
        routerModel(runner, releaseModel)),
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
function sandboxFiles(client, controlRefOf, terminalRunId) {
  let located
  async function locate() {
    if (located !== undefined) return located
    const controlRef = controlRefOf()
    if (controlRef === undefined) return undefined
    const box = await exactBox(
      client,
      controlRef,
      terminalRunId,
      'Capability matrix workspace read',
    )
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
    /** Write a file into the session's workspace in the Sandbox and return its path there. */
    async write(name, bytes) {
      const encoded = Buffer.from(bytes).toString('base64')
      const output = await shell(
        `printf %s ${shellQuote(encoded)} | base64 -d > ${shellQuote(name)} && printf %s "$PWD"`,
        true,
      )
      return posix.join(output.trim(), name)
    },
  }
}

/** Delete every Sandbox the cell's runs created, each by its exact identity, and say what was deleted. */
async function releaseSandboxes(client, result, responses) {
  if (result.runIds.length === 0) return { sandboxes: [] }
  const refs = controlRefs(responses, result.runIds)
  const sandboxes = []
  for (const controlRef of refs) {
    // A terminal's Sandbox is Braid's to delete when the run ends; the place only watches for that.
    const terminal = await presentSandbox(client, controlRef.environmentId).catch(() => undefined)
    if (terminal !== undefined && terminal !== null && terminalOwned(terminal, result.runIds)) {
      sandboxes.push(await releaseTerminalSandbox(client, terminal, result.runIds))
      continue
    }
    try {
      const cleanup = await cleanupRetainedResourceByControlRef(client, controlRef)
      sandboxes.push({ id: controlRef.environmentId, deleted: cleanup.confirmed === true })
    } catch (error) {
      // Stopping a terminal run through Braid deletes its Sandbox before this step runs; the Sandbox
      // API then answers with a deleted record or none, which is the confirmation asked for here.
      const present = await presentSandbox(client, controlRef.environmentId).catch(() => undefined)
      if (present === null) {
        sandboxes.push({ id: controlRef.environmentId, deleted: true, deletedBefore: 'release' })
        continue
      }
      // A terminal's Sandbox that Braid's stop left behind carries the interactive ownership marks,
      // which the cleanup above refuses. Delete it here when it is exactly one of this cell's own.
      const asTerminal = await deleteTerminalSandbox(client, present, result.runIds).catch(
        (cause) => ({ deleted: false, error: message(cause) }),
      )
      sandboxes.push(
        asTerminal.deleted
          ? { id: controlRef.environmentId, deleted: true, deletedAs: 'terminal Sandbox' }
          : {
              id: controlRef.environmentId,
              deleted: false,
              error: `${message(error)}; as a terminal Sandbox: ${asTerminal.error}`,
            },
      )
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

function message(error) {
  return error instanceof Error ? error.message : String(error)
}

// How long an ended terminal run's Sandbox may still read as present before the cell calls it left running.
const TERMINAL_SANDBOX_GONE_MS = 30_000

function terminalOwned(box, runIds) {
  return runIds.some((runId) => isOwnedInteractiveResource(box, interactiveResourceName(runId)))
}

/**
 * Wait for an ended terminal run's Sandbox to read deleted. One that is still there after the bound is
 * recorded as left running, with how long the place waited and what the Sandbox then said, and deleted.
 */
async function releaseTerminalSandbox(client, box, runIds) {
  const started = Date.now()
  let now = box
  while (Date.now() - started < TERMINAL_SANDBOX_GONE_MS) {
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    now = await presentSandbox(client, box.id)
    if (now === null) {
      const goneAfterMs = Date.now() - started
      return { id: box.id, deleted: true, deletedBefore: 'release', goneAfterMs }
    }
  }
  const waitedMs = Date.now() - started
  const removal = await deleteTerminalSandbox(client, now, runIds).catch((cause) => ({
    deleted: false,
    error: message(cause),
  }))
  return {
    id: box.id,
    name: box.name,
    deleted: removal.deleted,
    leftAfterStop: true,
    waitedMs,
    statusAfterWait: now?.status ?? null,
    ...(removal.deleted ? { deletedAs: 'terminal Sandbox' } : { error: removal.error }),
  }
}

/** Delete a Sandbox only when it is the interactive resource of one of the cell's own runs. */
async function deleteTerminalSandbox(client, box, runIds) {
  const owned = (candidate) => terminalOwned(candidate, runIds)
  if (box === undefined || !owned(box))
    return { deleted: false, error: "not one of this cell's terminal Sandboxes" }
  await box.delete()
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const now = await presentSandbox(client, box.id)
    if (now === null) return { deleted: true }
    if (!owned(now)) return { deleted: false, error: 'its ownership changed during the delete' }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return { deleted: false, error: 'still present 15 s after the delete' }
}

// Files a fixture edits in place; the Sandbox's own copy is fetched first so the edit keeps what is there.
const EDITED_IN_PLACE = Object.freeze({
  'claude-code': ['.claude/settings.json', '.claude.json', '.claude/CLAUDE.md'],
  codex: ['.codex/config.toml', '.codex/AGENTS.md'],
  pi: ['.pi/agent/AGENTS.md'],
  opencode: ['.config/opencode/opencode.json', '.config/opencode/AGENTS.md'],
})

async function stagedFiles(directory, root = directory) {
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await stagedFiles(path, root)))
    else if (entry.name !== PROOF_HOME_MARKER) files.push(relative(root, path))
  }
  return files
}

function stdout(observed) {
  return typeof observed?.stdout === 'string' ? observed.stdout : ''
}

/**
 * Plant a user-level fixture in the Sandbox user's home. The home exists only once Braid's first turn has
 * created the Sandbox, so the cell spends one turn first; the probe's turn then runs in the same Sandbox.
 * The Sandbox is deleted with the cell, so nothing is undone.
 */
async function plantSandboxFixture(client, runner, kind, nonce, { rpc, session, result }) {
  await rpc.turn(`Output only this token, with no punctuation or explanation: BPM-WARM-${nonce}`)
  const [controlRef] = controlRefs(session.responses, result.runIds)
  return await plantInSandbox(client, runner, kind, nonce, controlRef)
}

/**
 * The Sandbox one run owns. A turn's Sandbox and a terminal's Sandbox carry different ownership marks, so
 * a terminal cell names its run and is checked the way the interactive proof checks its own Sandbox.
 */
async function exactBox(client, controlRef, terminalRunId, label) {
  return terminalRunId === undefined
    ? await retainedBox(client, controlRef, label)
    : await interactiveRetainedBox(client, controlRef, terminalRunId, label)
}

// The Sandbox starts a runner with a home of its own, one directory per session under
// `cli-runtime-homes/<provider>/<64 hex digits>`; the Sandbox user's home is not the runner's.
const RUNTIME_HOMES = [
  'find / -maxdepth 8 -type d -regextype posix-extended',
  "-regex '.*/cli-runtime-homes/[^/]+/[a-f0-9]{64}' -not -path '/proc/*' 2>/dev/null | head -40",
].join(' ')
const RUNTIME_HOME_OWNER = {
  'claude-code': /claude/iu,
  codex: /codex/iu,
  opencode: /opencode/iu,
  pi: /^pi(?:$|[-_])/iu,
}

/** The homes the Sandbox made for this runner, and every runner home it lists. */
async function runnerHomes(box, inSession, runner) {
  const listed = stdout(await box.exec(RUNTIME_HOMES, inSession))
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('/'))
  const owner = RUNTIME_HOME_OWNER[runner]
  return {
    listed,
    own: listed.filter((path) => owner?.test(posix.basename(posix.dirname(path))) === true),
  }
}

/**
 * Put one user-level fixture in the runner's home in the Sandbox a run already created: the home the
 * Sandbox made for the runner when it lists one, the Sandbox user's home otherwise.
 */
async function plantInSandbox(client, runner, kind, nonce, controlRef, terminalRunId) {
  if (controlRef === undefined)
    throw new CellFailure(
      'error',
      'SANDBOX_WORKSPACE_UNREADABLE',
      'the first turn exposed no Sandbox identity, so no fixture could be planted',
      { layer: 'instrument' },
    )
  const box = await exactBox(client, controlRef, terminalRunId, 'Capability matrix fixture')
  const inSession = { sessionId: controlRef.sessionId }
  const userHome = stdout(await box.exec('printf %s "$HOME"', inSession)).trim()
  const node = stdout(await box.exec('command -v node || true', inSession)).trim() || 'node'
  if (!userHome.startsWith('/'))
    throw new CellFailure(
      'error',
      'SANDBOX_HOME_UNKNOWN',
      'the Sandbox session did not report a home directory',
      { layer: 'instrument' },
    )
  const runtime = await runnerHomes(box, inSession, runner)
  const targets = runtime.own.length > 0 ? runtime.own : [userHome]
  const homes = {
    sandboxUser: userHome,
    runnerOwn: runtime.own,
    listedFor: [...new Set(runtime.listed.map((path) => posix.basename(posix.dirname(path))))],
  }
  let fixture
  for (const home of targets) {
    fixture = await plantInHome(box, inSession, runner, kind, nonce, { home, node })
    if (fixture.token === undefined) return fixture
  }
  return { ...fixture, runnerHome: targets.join(', '), homes }
}

/** Write one fixture's files under `home` in the Sandbox, keeping what the runner already has there. */
async function plantInHome(box, inSession, runner, kind, nonce, { home, node }) {
  const staging = await mkdtemp(join(tmpdir(), 'braid-capability-home-'))
  try {
    await writeFile(join(staging, PROOF_HOME_MARKER), '')
    for (const path of EDITED_IN_PLACE[runner] ?? []) {
      const current = stdout(
        await box.exec(`base64 -w0 ${shellQuote(posix.join(home, path))} 2>/dev/null || true`),
      ).trim()
      if (current.length === 0) continue
      await mkdir(dirname(join(staging, path)), { recursive: true })
      await writeFile(join(staging, path), Buffer.from(current, 'base64'))
    }
    const fixture = await plantFixture(
      runner,
      kind,
      nonce,
      { BRAID_CAPABILITY_RUNNER_HOME: staging },
      { runnerHome: home, node },
    )
    if (fixture.token === undefined) return fixture
    const planted = await stagedFiles(staging)
    for (const path of planted) {
      const target = posix.join(home, path.split('\\').join('/'))
      const encoded = (await readFile(join(staging, path))).toString('base64')
      const written = await box.exec(
        `mkdir -p ${shellQuote(posix.dirname(target))} && printf %s ${shellQuote(encoded)} | base64 -d > ${shellQuote(target)}`,
        inSession,
      )
      if ((written?.exitCode ?? written?.code) !== 0)
        throw new CellFailure(
          'error',
          'SANDBOX_FIXTURE_NOT_WRITTEN',
          `could not write ${path} in the runner's home in the Sandbox`,
          {
            layer: 'instrument',
            observed: { home, stderr: String(written?.stderr ?? '').slice(0, 300) },
          },
        )
    }
    return {
      ...fixture,
      planted,
      runnerHome: home,
      cleanup: async () => ({ restored: true, errors: [] }),
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

/** A retained Tangle Sandbox as a place for one cell (see `withCellSession`). */
/**
 * The one cell that keeps the release form of the model id. The key allows a single model, so the only
 * model choice a Sandbox offers to test is whether the id Braid ships is accepted for each runner.
 */
export function keepsReleaseModelId(cell) {
  return cell.capability === '16-switch' && cell.runner !== 'opencode'
}

export function sandboxPlace({ root, cell }, environment = process.env) {
  const settings = sandboxSettings(cell.runner, environment, {
    releaseModelId: keepsReleaseModelId(cell),
  })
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
    files: ({ session, result }) =>
      sandboxFiles(client, () => controlRefs(session.responses, result.runIds)[0]),
    plantFixture: (runner, kind, nonce, cellSession) =>
      plantSandboxFixture(client, runner, kind, nonce, cellSession),
    // The terminal route knows the Sandbox from Braid's recorded state, before any rpc process exists.
    filesAt: (controlRef, terminalRunId) => sandboxFiles(client, () => controlRef, terminalRunId),
    plantAt: (controlRef, runner, kind, nonce, terminalRunId) =>
      plantInSandbox(client, runner, kind, nonce, controlRef, terminalRunId),
    release: ({ result, responses }) => releaseSandboxes(client, result, responses),
  }
}
