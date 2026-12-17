#!/usr/bin/env node

// Static imports link before any code runs, so this entry imports nothing that only a newer Node
// provides: an older Node reaches the version check below instead of a link-time SyntaxError.
import { readFileSync } from 'node:fs'
import { installed } from '../adapters/attention/installed.js'

const FALLBACK_NODE_FLOOR = '22.19.0'

/** The installed package's `engines.node` floor, so the check never drifts from package.json. */
function nodeFloor(): string {
  try {
    const manifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { readonly engines?: { readonly node?: unknown } }
    const floor = /\d+\.\d+\.\d+/u.exec(String(manifest.engines?.node ?? ''))?.[0]
    return floor ?? FALLBACK_NODE_FLOOR
  } catch {
    return FALLBACK_NODE_FLOOR
  }
}

/** The message for a Node older than the floor, naming the fix; undefined otherwise. */
function nodeTooOld(): string | undefined {
  const floor = nodeFloor()
  const wanted = floor.split('.').map(Number)
  const running = process.versions.node.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    const have = running[index] ?? 0
    const need = wanted[index] ?? 0
    if (have > need) return undefined
    if (have < need)
      return `Braid needs Node.js ${floor} or newer; this is Node.js ${process.versions.node}. Install a current Node.js (https://nodejs.org/en/download), then run braid again.`
  }
  return undefined
}

async function launch(): Promise<number> {
  const command = process.argv[2]
  const agents = command === 'agents'
  const json = agents && process.argv.slice(3).includes('--json')
  if (command === 'assign' || command === 'canary') {
    const { runCanaryCommand } = await import('./canary-command.js')
    return runCanaryCommand(process.argv.slice(2))
  }
  const { CliUsageError, HELP, parseArgs } = await import('./args.js')
  let options: ReturnType<typeof parseArgs>
  try {
    options = parseArgs(
      agents ? process.argv.slice(3).filter((arg) => arg !== '--json') : process.argv.slice(2),
      process.cwd(),
    )
  } catch (error) {
    const message =
      error instanceof CliUsageError
        ? error.message
        : await import('../domain/redaction.js').then(({ redactProviderError }) =>
            redactProviderError(error),
          )
    process.stderr.write(`error: ${message}\n\n${HELP}`)
    return 2
  }
  if (options.help) {
    process.stdout.write(HELP)
    return 0
  }
  if (options.version) {
    const { BRAID_VERSION } = await import('../version.js')
    process.stdout.write(`${BRAID_VERSION}\n`)
    return 0
  }
  const { enableCompileCache } = await import('node:module')
  enableCompileCache()
  if (agents || (command === undefined && process.stdin.isTTY && process.stdout.isTTY)) {
    const configured = Boolean(
      process.env.BRAID_AGENT_HOSTS?.trim() || process.env.BRAID_DISCOVERY_RUNS?.trim(),
    )
    if (agents || configured || installed('fleet') || installed('harness-sessions')) {
      if (
        options.fixture ||
        options.mode !== 'tui' ||
        options.prompt ||
        options.plain ||
        options.reauthenticate ||
        options.conversation ||
        options.remoteEndpointEnv ||
        options.profile ||
        options.runner ||
        options.model ||
        options.connection ||
        options.effort ||
        options.recordState
      ) {
        process.stderr.write(
          'Use braid agents with terminal appearance, workspace, configuration or read-only options.\n',
        )
        return 2
      }
      const { runAgents } = await import('./agents.js')
      const result = await runAgents(options, json, !agents && !configured)
      if (result !== undefined) return result
    }
  }
  const runtime = import('./braid-runtime.js')
  // First-run setup waits seconds for the local Bridge; start it before loading the application.
  await import('./first-run-bridge.js')
    .then(({ beginFirstRunBridge }) => beginFirstRunBridge(options))
    .catch(() => undefined)
  const { runBraid } = await runtime
  return runBraid(options)
}

const tooOld = nodeTooOld()
if (tooOld !== undefined) {
  process.stderr.write(`${tooOld}\n`)
  process.exitCode = 1
} else {
  launch()
    .then((exitCode) => {
      process.exitCode = exitCode
    })
    .catch(async (error: unknown) => {
      const [{ formatProductionStartupError }, { EXIT_STORAGE_FAILURE }] = await Promise.all([
        import('./production-startup.js'),
        import('./storage-failure-exit.js'),
      ])
      process.stderr.write(`${formatProductionStartupError(error)}\n`)
      // A latched store already set its exit; an error while closing must not replace it.
      if (process.exitCode !== EXIT_STORAGE_FAILURE) process.exitCode = 1
    })
}
