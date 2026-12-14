// The live capability matrix: one command that proves, through the packed Braid binary, which of the 17
// capabilities work for each runner in each place on each route, and prints the matrix.
//
//   BRAID_LIVE_CAPABILITIES=1 pnpm test:live:capabilities -- --cell '09-permissions/*/bridge/structured'
//
// Every selected cell ends green, red (with its failing assertion and owner lane) or blocked; none is skipped.
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { discoverBridge } from './bridge.mjs'
import { CELLS, capabilityOf, ownerFor, selectCells } from './capability-catalog.mjs'
import { seedWorkspace, structuredNotDrivable, structuredProbe } from './capability-probes.mjs'
import { renderMarkdown, summarize } from './capability-report.mjs'
import { CellFailure, withBridgeCellSession } from './capability-session.mjs'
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
    } else if (argument === '--out' || argument === '--prepare-install') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`${argument} needs a directory`)
      options[argument === '--out' ? 'out' : 'prepareInstall'] = value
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

function cellFromFailure(cell, error, durationMs) {
  if (error instanceof CellFailure) {
    return redCell(
      cell,
      error.reason,
      { code: error.code, message: error.message },
      {
        layer: error.layer ?? 'bridge',
        observed: error.observed,
        durationMs,
        cleanup: error.cleanup,
      },
    )
  }
  const evidence = errorEvidence(error)
  return redCell(
    cell,
    evidence.exitCode === exitCodes.unavailable ? 'unavailable' : 'error',
    { code: evidence.code, message: evidence.message },
    {
      layer: 'instrument',
      observed: { details: evidence.details, stderrTail: error?.stderrTail },
      durationMs,
      cleanup: error?.cleanup,
    },
  )
}

function runnerTarget(runner, advertised) {
  const models = advertised.filter((modelId) => modelId.startsWith(`${runner}/`))
  const requested =
    process.env[`BRAID_CAPABILITY_MODEL_${runner.toUpperCase().replaceAll('-', '_')}`]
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
  const other = models.find((candidate) => candidate !== modelId)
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

async function prepareBridge(evidence, tempPaths) {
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
  const root = await mkdtemp(
    join(process.env.BRAID_CAPABILITY_WORK_ROOT ?? tmpdir(), 'braid-capability-'),
  )
  tempPaths.push(root)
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
    root,
    advertised: evidence.bridge.models,
  }
}

async function runBridgeStructuredCell(cell, shared) {
  const probe = structuredProbe(cell.capability)
  if (probe === undefined) {
    const missing = structuredNotDrivable(cell.capability)
    return redCell(
      cell,
      'not-drivable',
      { code: 'NOT_DRIVABLE', message: missing?.message ?? 'no probe exists for this capability' },
      { layer: missing?.layer ?? 'instrument' },
    )
  }
  const runner = shared.runners[cell.runner]
  if (runner.target === undefined) {
    return redCell(
      cell,
      'unavailable',
      { code: runner.code, message: runner.message },
      { layer: 'instrument', observed: runner.observed },
    )
  }
  const startedAt = Date.now()
  const nonce = randomBytes(4).toString('hex').toUpperCase()
  const context = {
    cell,
    nonce,
    binary: shared.packed.binary,
    installRoot: shared.packed.installRoot,
    root: shared.bridge.root,
    endpoint: shared.bridge.endpoint,
    token: shared.bridge.token,
    target: runner.target,
    alternateTarget: runner.alternateTarget,
    runnerModels: runner.models,
    providerCapabilities: runner.providerCapabilities,
    timeoutMs: shared.timeoutMs,
  }
  try {
    const { observed, cleanup } = await withBridgeCellSession(context, async (session) => {
      await seedWorkspace(session.workspace)
      return await probe(context, session)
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

function notDrivableElsewhere(cell) {
  if (cell.route === 'terminal' && cell.place === 'bridge')
    return redCell(
      cell,
      'not-drivable',
      {
        code: 'NO_TERMINAL_ON_BRIDGE',
        message:
          "a CLI Bridge connection offers no terminal session; Braid's /interactive exists only on a retained Tangle Sandbox connection",
      },
      { layer: 'bridge' },
    )
  if (cell.route === 'terminal')
    return redCell(
      cell,
      'not-drivable',
      {
        code: 'NO_TERMINAL_CAPABILITY_DRIVER',
        message: 'the instrument has no per-capability PTY driver for the Sandbox terminal yet',
      },
      { layer: 'instrument' },
    )
  return redCell(
    cell,
    'not-drivable',
    {
      code: 'NO_SANDBOX_DRIVER',
      message:
        'the instrument does not drive the structured route on a retained Tangle Sandbox yet',
    },
    { layer: 'instrument' },
  )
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
    runId: `${runStamp(started)}-${sha}`,
    startedAt: started.toISOString(),
    command: 'pnpm test:live:capabilities',
    selectors: options.selectors,
    braid: { sha },
    cells: [],
  }
  const tempPaths = []
  const blocked = blockedGroups(process.env.BRAID_CAPABILITY_BLOCKED)
  const timeoutMs = Number(
    process.env.BRAID_CAPABILITY_TIMEOUT_MS ?? Math.max(defaultTimeoutMs, 180_000),
  )
  const results = new Map()
  let bridgeCleanup
  try {
    const live = cells.filter(
      (cell) =>
        cell.place === 'bridge' &&
        cell.route === 'structured' &&
        !blocked.has(`${cell.runner}/${cell.place}`),
    )
    for (const cell of cells) {
      const reason = blocked.get(`${cell.runner}/${cell.place}`)
      if (reason !== undefined)
        results.set(cell.id, { ...cell, status: 'blocked', reason, owner: 'lead' })
      else if (!live.includes(cell)) results.set(cell.id, notDrivableElsewhere(cell))
    }
    if (live.length > 0) {
      const shared = { timeoutMs, runners: {} }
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
        shared.bridge = await prepareBridge(run, tempPaths)
        bridgeCleanup = shared.bridge.cleanup
      } catch (error) {
        unavailable = errorEvidence(error)
      }
      for (const runner of new Set(live.map((cell) => cell.runner))) {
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
        const result = await runBridgeStructuredCell(cell, shared)
        results.set(cell.id, result)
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
  run.cells = cells.map((cell) => ({
    ...results.get(cell.id),
    assertion: capabilityOf(cell).assertion,
  }))
  run.finishedAt = new Date().toISOString()
  run.counts = summarize(run.cells)
  const outDirectory = resolve(
    options.out ??
      process.env.BRAID_CAPABILITY_MATRIX_OUT ??
      join(repository, 'artifacts', 'verification', 'capability-matrix'),
  )
  await mkdir(outDirectory, { recursive: true })
  const markdown = renderMarkdown(run)
  await writeFile(
    join(outDirectory, `${run.runId}.json`),
    `${JSON.stringify(evidenceValue(run), null, 2)}\n`,
  )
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
