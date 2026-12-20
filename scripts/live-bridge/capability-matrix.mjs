// The live capability matrix: one command that proves, through the packed Braid binary, which of the 17
// capabilities work for each runner in each place on each route, and prints the matrix.
//
//   BRAID_LIVE_CAPABILITIES=1 pnpm test:live:capabilities -- --cell '09-permissions/*/bridge/structured'
//
// Every selected cell ends green, red (with its failing assertion and owner lane) or blocked; none is skipped.
import { refuseConnectedAutomation } from '../release/connected-usage.mjs'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { discoverBridge } from './bridge.mjs'
import { CELLS, capabilityOf, ownerFor, selectCells } from './capability-catalog.mjs'
import {
  seedWorkspace,
  structuredNotDrivable,
  structuredProbe,
  terminalNotDrivable,
} from './capability-probes.mjs'
import { renderMarkdown, summarize } from './capability-report.mjs'
import {
  bridgePlace,
  CellFailure,
  stopTerminalRuns,
  withCellSession,
} from './capability-session.mjs'
import { runCommand } from './command.mjs'
import { loadProviderCapabilities } from './config.mjs'
import {
  defaultTimeoutMs,
  exitCodes,
  repository,
  targetDefinitions,
  releaseRunnerTargetDefinitions,
} from './constants.mjs'
import {
  bridgeAuthToken,
  endpointForEvidence,
  healthBackendsReady,
  isLoopback,
  modelIds,
  safeEndpoint,
} from './endpoint.mjs'
import { errorEvidence, removeTemp } from './evidence.mjs'
import { buildPackedBinary } from './pack.mjs'
import { evidenceValue } from './redaction.mjs'

export const CAPABILITY_MATRIX_SCHEMA = 'braid.capability-matrix.v1'

const DIRECTORY_OPTIONS = Object.freeze({
  '--out': 'out',
  '--prepare-install': 'prepareInstall',
  '--compose': 'compose',
})

export function parseArguments(argv) {
  const options = { selectors: [], list: false }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--') continue
    if (argument === '--list') options.list = true
    else if (argument === '--cell') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error('--cell needs a selector')
      options.selectors.push(value)
      index += 1
    } else if (DIRECTORY_OPTIONS[argument] !== undefined) {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`${argument} needs a directory`)
      options[DIRECTORY_OPTIONS[argument]] = value
      index += 1
    } else throw new Error(`unknown argument ${argument}`)
  }
  return options
}

/**
 * Cells an operator declared blocked for this run, for a cause outside every lane (a seat at its limit):
 * `BRAID_CAPABILITY_BLOCKED='codex/bridge=seat limit until 2026-12-19T04:01Z;pi/sandbox=...'`.
 */
export function blockedGroups(raw) {
  const blocked = new Map()
  for (const entry of (raw ?? '').split(';')) {
    const separator = entry.indexOf('=')
    if (separator <= 0) continue
    blocked.set(entry.slice(0, separator).trim(), entry.slice(separator + 1).trim())
  }
  return blocked
}

function redCell(cell, reason, failure, { layer, observed, durationMs, cleanup } = {}) {
  return {
    ...cell,
    status: 'red',
    reason,
    failure,
    layer,
    owner: ownerFor(cell, layer),
    ...(observed === undefined ? {} : { observed: evidenceValue(observed) }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(cleanup === undefined ? {} : { cleanup }),
  }
}

/** The frames of an error's stack that lie in this repository's scripts, as repository paths. */
function scriptFrames(error) {
  return String(error?.stack ?? '')
    .split('\n')
    .map((line) => /\/(scripts\/[^)\s]+)/u.exec(line)?.[1])
    .filter((frame) => frame !== undefined)
    .slice(0, 6)
}

function cellFromFailure(cell, error, durationMs) {
  if (error instanceof CellFailure) {
    return redCell(
      cell,
      error.reason,
      { code: error.code, message: error.message },
      {
        // With no layer named, the place itself lacks the capability: the Bridge, or the Sandbox service.
        layer: error.layer ?? (cell.place === 'sandbox' ? 'place' : 'bridge'),
        observed: error.observed,
        durationMs,
        cleanup: error.cleanup,
      },
    )
  }
  const evidence = errorEvidence(error)
  // A request that ran into its own time limit carries a number as its code; name it instead.
  const timedOut = error?.name === 'TimeoutError'
  return redCell(
    cell,
    evidence.exitCode === exitCodes.unavailable ? 'unavailable' : 'error',
    { code: timedOut ? 'REQUEST_TIMED_OUT' : evidence.code, message: evidence.message },
    {
      layer: 'instrument',
      observed: {
        details: evidence.details,
        stderrTail: error?.stderrTail,
        ...(timedOut ? { at: scriptFrames(error) } : {}),
      },
      durationMs,
      cleanup: error?.cleanup,
    },
  )
}

function environmentName(runner) {
  return runner.toUpperCase().replaceAll('-', '_')
}

function runnerTarget(runner, advertised) {
  const models = advertised.filter((modelId) => modelId.startsWith(`${runner}/`))
  const requested = process.env[`BRAID_CAPABILITY_MODEL_${environmentName(runner)}`]
  const preferred = [...targetDefinitions, ...releaseRunnerTargetDefinitions]
    .filter((definition) => definition.backend === runner)
    .map((definition) => definition.modelId)
  const modelId =
    [requested, ...preferred].find(
      (candidate) => candidate !== undefined && models.includes(candidate),
    ) ?? models[0]
  if (modelId === undefined) return { models }
  const definition = {
    key: `cap-${runner}`,
    label: `${runner} capability matrix`,
    modelId,
    backend: runner,
  }
  // The override names a model inside the profile's provider, so the alternate shares the route prefix.
  const prefix = modelId.slice(0, modelId.lastIndexOf('/') + 1)
  const requestedOther = process.env[`BRAID_CAPABILITY_ALT_MODEL_${environmentName(runner)}`]
  const other = [requestedOther, ...models].find(
    (candidate) =>
      candidate !== undefined &&
      candidate !== modelId &&
      candidate.startsWith(prefix) &&
      models.includes(candidate),
  )
  const modelName = (id) => id.split('/').at(-1)
  return {
    models,
    target: { definition, key: definition.key, modelId, backend: runner, bridgeModelId: modelId },
    alternateTarget:
      other === undefined
        ? undefined
        : { modelId: other, overrideModel: modelName(other), modelNames: [modelName(other)] },
  }
}

async function prepareBridge(evidence) {
  const rawEndpoint =
    process.env.BRAID_CLI_BRIDGE_URL ??
    process.env.CLI_BRIDGE_URL ??
    `http://127.0.0.1:${process.env.BRIDGE_PORT ?? '3344'}`
  const endpoint = safeEndpoint(rawEndpoint)
  const token = bridgeAuthToken()
  if (!isLoopback(endpoint) && token === undefined)
    throw Object.assign(
      new Error('a non-loopback CLI Bridge endpoint needs BRAID_CLI_BRIDGE_BEARER'),
      {
        code: 'BRIDGE_CREDENTIAL_REQUIRED',
        exitCode: exitCodes.unavailable,
      },
    )
  const bridgeEvidence = {}
  const bridge = await discoverBridge(endpoint, token, bridgeEvidence, repository, [], {
    launchDefinitions: ['claude-code', 'codex', 'pi', 'opencode'].map((backend) => ({
      key: `cap-${backend}`,
      label: backend,
      backend,
    })),
    requireDefinitions: false,
  })
  evidence.bridge = {
    endpoint: endpointForEvidence(endpoint),
    identity:
      `${bridgeEvidence.runtimeContract?.body?.name ?? 'cli-bridge'} ${bridgeEvidence.runtimeContract?.body?.version ?? ''}`.trim(),
    capabilities: evidenceValue(bridgeEvidence.runtimeContract?.body?.capabilities),
    backends: evidenceValue(
      (bridge.health?.body?.backends ?? []).map(({ name, state, version }) => ({
        name,
        state,
        version,
      })),
    ),
    models: modelIds(bridgeEvidence.models),
  }
  return {
    endpoint,
    token,
    health: bridge.health,
    cleanup: bridge.cleanup,
    advertised: evidence.bridge.models,
  }
}

/** The red cell for a terminal capability the driver has no script for; undefined when it has one. */
function unscriptedTerminalCell(cell) {
  const missing = cell.route === 'terminal' ? terminalNotDrivable(cell.capability) : undefined
  return missing === undefined
    ? undefined
    : redCell(
        cell,
        'not-drivable',
        { code: 'TERMINAL_NOT_SCRIPTED', message: missing.message },
        { layer: missing.layer },
      )
}

/** The terminal route's driver, or the red cell that says why it cannot load on this host. */
async function terminalDriver(cell) {
  try {
    // Loaded on demand: the pseudo-terminal modules are development dependencies of this repository.
    return { driver: await import('../live-required/capability-terminal.mjs') }
  } catch (error) {
    return {
      red: redCell(
        cell,
        'unavailable',
        {
          code: 'TERMINAL_HARNESS_MISSING',
          message: `the pseudo-terminal harness did not load here: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
        },
        { layer: 'instrument' },
      ),
    }
  }
}

async function runCell(cell, shared) {
  let probe
  let terminal
  if (cell.route === 'terminal') {
    const loaded = await terminalDriver(cell)
    if (loaded.red !== undefined) return loaded.red
    terminal = loaded.driver
  } else {
    probe = structuredProbe(cell.capability)
    if (probe === undefined) {
      const missing = structuredNotDrivable(cell.capability)
      return redCell(
        cell,
        'not-drivable',
        {
          code: 'NOT_DRIVABLE',
          message: missing?.message ?? 'no probe exists for this capability',
        },
        { layer: missing?.layer ?? 'instrument' },
      )
    }
  }
  const startedAt = Date.now()
  const context = {
    cell,
    nonce: randomBytes(4).toString('hex').toUpperCase(),
    binary: shared.packed.binary,
    installRoot: shared.packed.installRoot,
    root: shared.root,
    timeoutMs: shared.timeoutMs,
  }
  try {
    let place
    if (cell.place === 'bridge') {
      const runner = shared.runners[cell.runner]
      if (runner.target === undefined)
        return redCell(
          cell,
          'unavailable',
          { code: runner.code, message: runner.message },
          { layer: 'instrument', observed: runner.observed },
        )
      Object.assign(context, {
        endpoint: shared.bridge.endpoint,
        token: shared.bridge.token,
        target: runner.target,
        alternateTarget: runner.alternateTarget,
        runnerModels: runner.models,
        providerCapabilities: runner.providerCapabilities,
      })
      place = bridgePlace(context)
    } else {
      // Loaded on demand: the Sandbox proofs' module graph is not needed to run Bridge cells.
      const sandbox = await import('../live-required/capability-sandbox.mjs')
      const settings = sandbox.sandboxSettings(cell.runner, process.env, {
        releaseModelId: sandbox.keepsReleaseModelId(cell),
      })
      context.runnerModels = [settings.model]
      place = sandbox.sandboxPlace(context)
    }
    const { observed, cleanup } =
      terminal === undefined
        ? await withCellSession(context, place, async (session) => {
            if (cell.place === 'bridge') await seedWorkspace(session.workspace)
            return await probe(context, session)
          })
        : await withCellSession(context, place, stopTerminalRuns, {
            beforeSession: async (prepared) => {
              if (cell.place === 'bridge') await seedWorkspace(prepared.config.workspace)
              return await terminal.runTerminalProbe(context, prepared)
            },
          })
    return {
      ...cell,
      status: 'green',
      reason: 'passed',
      observed: evidenceValue(observed),
      durationMs: Date.now() - startedAt,
      cleanup,
    }
  } catch (error) {
    return cellFromFailure(cell, error, Date.now() - startedAt)
  }
}

/** Packed Braid that is already installed, so a host that may not build can still run the matrix. */
async function installedBraid(installRoot) {
  const packageRoot = join(installRoot, 'node_modules', '@tangle-network', 'braid')
  const metadata = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
  const entry = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.braid
  if (typeof entry !== 'string')
    throw new Error(`no braid executable is declared in ${packageRoot}`)
  return { installRoot, binary: resolve(packageRoot, entry) }
}

/**
 * Build, pack and install Braid under `directory` and stop. Copy that directory to the host that runs the
 * matrix and name its install root in BRAID_CAPABILITY_INSTALL_ROOT.
 */
async function prepareInstall(directory, sha) {
  await mkdir(directory, { recursive: true })
  process.env.TMPDIR = directory
  const evidence = {}
  const packed = await buildPackedBinary(evidence, repository, () => {})
  const record = {
    sha,
    installRoot: relative(directory, packed.installRoot),
    artifact: evidence.artifact,
    version: await packageVersion(packed.installRoot, '@tangle-network/braid'),
  }
  await writeFile(
    join(directory, 'capability-install.json'),
    `${JSON.stringify(record, null, 2)}\n`,
  )
  process.stdout.write(`${JSON.stringify(record)}\n`)
}

async function shortSha() {
  if (process.env.BRAID_CAPABILITY_SHA) return process.env.BRAID_CAPABILITY_SHA.slice(0, 12)
  const result = await runCommand('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: repository })
  return result.code === 0 ? result.stdout.trim() : 'unknown'
}

function runStamp(date) {
  return date
    .toISOString()
    .replaceAll(/[-:]/gu, '')
    .replace(/\.\d+Z$/u, 'Z')
}

async function packageVersion(installRoot, name) {
  try {
    return JSON.parse(
      await readFile(join(installRoot, 'node_modules', ...name.split('/'), 'package.json'), 'utf8'),
    ).version
  } catch {
    return undefined
  }
}

/**
 * One matrix from many runs: the newest result of every selected cell across the results files in
 * `directory`. Lanes land changes one capability at a time, so a rerun covers a few cells; this is the
 * whole matrix as it stands. A structured cell no run covered is red, never left out.
 */
export async function composeRuns(directory, cells, now = new Date()) {
  const newest = new Map()
  const sources = []
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith('.json')).sort()) {
    let source
    try {
      source = JSON.parse(await readFile(join(directory, name), 'utf8'))
    } catch {
      continue
    }
    if (source?.schema !== CAPABILITY_MATRIX_SCHEMA || source.composed === true) continue
    sources.push({ runId: source.runId, startedAt: source.startedAt, braid: source.braid })
    for (const cell of source.cells ?? []) {
      const prior = newest.get(cell.id)
      if (prior === undefined || source.startedAt >= prior.startedAt)
        newest.set(cell.id, { startedAt: source.startedAt, cell: { ...cell, runId: source.runId } })
    }
  }
  const composed = cells.map((cell) => {
    const found = newest.get(cell.id)?.cell
    // Name a red cell's owner from its layer with today's table, so runs made before an ownership
    // change read the same as runs made after it.
    if (found !== undefined)
      return found.status === 'red' && typeof found.layer === 'string'
        ? { ...found, owner: ownerFor(cell, found.layer) }
        : found
    const unscripted = unscriptedTerminalCell(cell)
    if (unscripted !== undefined) return unscripted
    return redCell(
      cell,
      'error',
      { code: 'NOT_RUN', message: 'no run in the composed set covered this cell' },
      { layer: 'instrument' },
    )
  })
  const latest = sources.at(-1)
  return {
    schema: CAPABILITY_MATRIX_SCHEMA,
    composed: true,
    runId: `${runStamp(now)}-composed`,
    startedAt: sources[0]?.startedAt,
    finishedAt: now.toISOString(),
    braid: latest?.braid,
    sources,
    cells: composed.map((cell) => ({ ...cell, assertion: capabilityOf(cell).assertion })),
  }
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArguments(argv)
  const cells = selectCells(options.selectors)
  if (options.list) {
    process.stdout.write(`${cells.map((cell) => cell.id).join('\n')}\n`)
    return
  }
  if (options.prepareInstall !== undefined) {
    await prepareInstall(resolve(options.prepareInstall), await shortSha())
    return
  }
  if (options.compose !== undefined) {
    const directory = resolve(options.compose)
    const composed = await composeRuns(directory, cells)
    composed.counts = summarize(composed.cells)
    const target = resolve(options.out ?? directory)
    await mkdir(target, { recursive: true })
    const markdown = renderMarkdown(composed)
    await writeFile(
      join(target, `${composed.runId}.json`),
      `${JSON.stringify(evidenceValue(composed), null, 2)}\n`,
    )
    await writeFile(join(target, `${composed.runId}.md`), markdown)
    process.stdout.write(markdown)
    return
  }
  refuseConnectedAutomation()
  if (process.env.BRAID_LIVE_CAPABILITIES !== '1') {
    process.stderr.write(
      'The live capability matrix is opt-in; set BRAID_LIVE_CAPABILITIES=1 to run it.\n',
    )
    process.exitCode = exitCodes.unavailable
    return
  }
  const started = new Date()
  const sha = await shortSha()
  const run = {
    schema: CAPABILITY_MATRIX_SCHEMA,
    // Two runs started in the same second from one commit would otherwise write the same results file.
    runId: `${runStamp(started)}-${sha}-${randomBytes(2).toString('hex')}`,
    startedAt: started.toISOString(),
    command: 'pnpm test:live:capabilities',
    selectors: options.selectors,
    braid: { sha },
    cells: [],
  }
  const tempPaths = []
  const blocked = blockedGroups(process.env.BRAID_CAPABILITY_BLOCKED)
  // Groups the operator could not make reachable for this run, in the same `runner/place=reason` form:
  // their cells are red `unavailable` against the instrument, not a verdict on the capability.
  const unreachable = blockedGroups(process.env.BRAID_CAPABILITY_UNAVAILABLE)
  const timeoutMs = Number(
    process.env.BRAID_CAPABILITY_TIMEOUT_MS ?? Math.max(defaultTimeoutMs, 180_000),
  )
  const results = new Map()
  const outDirectory = resolve(
    options.out ??
      process.env.BRAID_CAPABILITY_MATRIX_OUT ??
      join(repository, 'artifacts', 'verification', 'capability-matrix'),
  )
  await mkdir(outDirectory, { recursive: true })
  // Written after every cell, so a long run that is interrupted still leaves what it proved.
  async function writeResults(complete) {
    run.cells = cells
      .filter((cell) => results.has(cell.id))
      .map((cell) => ({ ...results.get(cell.id), assertion: capabilityOf(cell).assertion }))
    run.complete = complete
    run.counts = summarize(run.cells)
    // Written beside the file and renamed over it: a process ended during this write must not empty
    // the record of the cells it has already run.
    const target = join(outDirectory, `${run.runId}.json`)
    await writeFile(`${target}.tmp`, `${JSON.stringify(evidenceValue(run), null, 2)}\n`)
    await rename(`${target}.tmp`, target)
  }
  let bridgeCleanup
  try {
    // The instrument's own gap comes first: a cell it cannot type is not-drivable whatever else holds.
    const unscripted = new Map(
      cells.flatMap((cell) => {
        const red = unscriptedTerminalCell(cell)
        return red === undefined ? [] : [[cell.id, red]]
      }),
    )
    const live = cells.filter(
      (cell) =>
        !unscripted.has(cell.id) &&
        !blocked.has(`${cell.runner}/${cell.place}`) &&
        !unreachable.has(`${cell.runner}/${cell.place}`),
    )
    const bridgeRunners = new Set(
      live.filter((cell) => cell.place === 'bridge').map((cell) => cell.runner),
    )
    for (const cell of cells) {
      const reason = blocked.get(`${cell.runner}/${cell.place}`)
      const unreached = unreachable.get(`${cell.runner}/${cell.place}`)
      if (unscripted.has(cell.id)) results.set(cell.id, unscripted.get(cell.id))
      else if (reason !== undefined)
        results.set(cell.id, { ...cell, status: 'blocked', reason, owner: 'lead' })
      else if (unreached !== undefined)
        results.set(
          cell.id,
          redCell(
            cell,
            'unavailable',
            { code: 'RUNNER_NOT_REACHABLE', message: unreached },
            { layer: 'instrument' },
          ),
        )
    }
    if (live.length > 0) {
      const shared = { timeoutMs, runners: {} }
      shared.root = await mkdtemp(
        join(process.env.BRAID_CAPABILITY_WORK_ROOT ?? tmpdir(), 'braid-capability-'),
      )
      tempPaths.push(shared.root)
      let unavailable
      try {
        const packEvidence = {}
        shared.packed =
          process.env.BRAID_CAPABILITY_INSTALL_ROOT === undefined
            ? await buildPackedBinary(packEvidence, repository, (path) => tempPaths.push(path))
            : await installedBraid(resolve(process.env.BRAID_CAPABILITY_INSTALL_ROOT))
        run.braid = {
          sha,
          version: await packageVersion(shared.packed.installRoot, '@tangle-network/braid'),
          artifact: packEvidence.artifact,
        }
        run.provider = {
          package: '@tangle-network/agent-provider-cli-bridge',
          version: await packageVersion(
            shared.packed.installRoot,
            '@tangle-network/agent-provider-cli-bridge',
          ),
        }
        if (bridgeRunners.size > 0) {
          shared.bridge = await prepareBridge(run)
          bridgeCleanup = shared.bridge.cleanup
        }
      } catch (error) {
        unavailable = errorEvidence(error)
      }
      for (const runner of bridgeRunners) {
        if (unavailable !== undefined) {
          shared.runners[runner] = { code: unavailable.code, message: unavailable.message }
          continue
        }
        const ready = healthBackendsReady(shared.bridge.health, [runner])
        const selected = runnerTarget(runner, shared.bridge.advertised)
        if (!ready || selected.target === undefined) {
          shared.runners[runner] = {
            code: ready ? 'RUNNER_MODEL_NOT_ADVERTISED' : 'RUNNER_NOT_READY',
            message: ready
              ? `the Bridge advertises no model for ${runner}`
              : `the Bridge does not report ${runner} ready (not installed or not signed in)`,
            observed: { backends: run.bridge.backends, models: selected.models },
          }
          continue
        }
        shared.runners[runner] = {
          ...selected,
          providerCapabilities: await loadProviderCapabilities(shared.packed.installRoot, runner),
        }
      }
      run.provider = {
        ...run.provider,
        capabilitiesByRunner: evidenceValue(
          Object.fromEntries(
            Object.entries(shared.runners).map(([runner, entry]) => [
              runner,
              entry.providerCapabilities ?? null,
            ]),
          ),
        ),
      }
      // One turn at a time: the cells share runner seats and, on the build host, a compute budget.
      for (const cell of live) {
        const result =
          shared.packed === undefined
            ? redCell(
                cell,
                'unavailable',
                { code: unavailable.code, message: unavailable.message },
                { layer: 'instrument' },
              )
            : await runCell(cell, shared)
        results.set(cell.id, result)
        // The record first, the line second: whoever acts on the line finds the cell in the file.
        await writeResults(false)
        process.stderr.write(
          `${result.status.padEnd(7)} ${cell.id} ${result.failure?.code ?? ''}\n`,
        )
      }
    }
  } finally {
    if (bridgeCleanup !== undefined) {
      try {
        await bridgeCleanup()
      } catch (error) {
        process.stderr.write(
          `Bridge cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`,
        )
      }
    }
    run.tempCleanup = evidenceValue(await removeTemp(tempPaths))
  }
  run.finishedAt = new Date().toISOString()
  await writeResults(true)
  const markdown = renderMarkdown(run)
  await writeFile(join(outDirectory, `${run.runId}.md`), markdown)
  process.stdout.write(markdown)
  process.stdout.write(
    `${JSON.stringify({ runId: run.runId, results: join(outDirectory, `${run.runId}.json`), counts: run.counts.all, cells: CELLS.length })}\n`,
  )
  process.exitCode =
    run.counts.all.green === run.counts.all.total ? exitCodes.passed : exitCodes.failed
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
