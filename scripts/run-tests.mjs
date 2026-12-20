import { spawnSync } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { availableParallelism } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { configuredTestDist } from './test-dist.mjs'

const listOnly = process.argv.includes('--list')
const root = listOnly
  ? fileURLToPath(new URL('../test/', import.meta.url))
  : join(configuredTestDist(), 'test')
const suffix = listOnly ? '.test.ts' : '.test.js'

function testName(path) {
  return relative(root, path).replace(/\.ts$/u, '.js')
}

async function testsUnder(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return testsUnder(path)
      return path.endsWith(suffix) ? [path] : []
    }),
  )
  return nested.flat()
}

const tests = (await testsUnder(root)).sort()
if (tests.length === 0) {
  process.stderr.write('No tests found\n')
  process.exit(1)
}

const scopeIndex = process.argv.indexOf('--scope')
const scope = scopeIndex === -1 ? undefined : process.argv[scopeIndex + 1]
if (scopeIndex !== -1 && !scope) {
  process.stderr.write('--scope requires a test scope\n')
  process.exit(1)
}

const scopeFiles = {
  unit: [
    'analysis-model-call-roundtrip.test.js',
    'conversations.test.js',
    'domain-text.test.js',
    'native-children.test.js',
    'nitro-confidential-attestation.test.js',
    'property.test.js',
    'run-event-mapper-stream-safety.test.js',
  ],
  contract: [
    'analysis-model-call-roundtrip.test.js',
    'cli-bridge-attachments.test.js',
    'cli-bridge-context-transfer.test.js',
    'cli-bridge-cost-estimate.test.js',
    'cli-bridge-model-switch-refusal.test.js',
    'cli-bridge-native-resume.test.js',
    'cli-bridge-native-sessions.test.js',
    'cli-bridge-plan-mode.test.js',
    'cli-bridge-runner-commands.test.js',
    'native-resume-unsupported-route.test.js',
    'cli-bridge-session-close.test.js',
    'cli-bridge-profile-contract.test.js',
    'cli-bridge-retained-restart.test.js',
    'cli-bridge-session-route.test.js',
    'cli-bridge-steer.test.js',
    'conversations.test.js',
    'grok-runner.test.js',
    'nitro-confidential-attestation.test.js',
  ],
  coordination: ['cli-bridge-retained-restart.test.js', 'effect-admission.test.js'],
  'virtual-terminal': [
    'tui-bridge-cost-estimate.test.js',
    'tui-composer-attachments.test.js',
    'tui-cost-estimate.test.js',
    'tui-model-switch-refusal.test.js',
    'tui-native-resume.test.js',
    'tui-native-session-picker.test.js',
    'tui-runner-commands.test.js',
    'tui-steer-flow.test.js',
    'tui.test.js',
  ],
  storage: [
    'conversation-storage.test.js',
    'effect-admission.test.js',
    'storage-crash.test.js',
    'native-children.test.js',
    'storage-snapshots.test.js',
    'storage.test.js',
  ],
  security: [
    'analysis-model-call-roundtrip.test.js',
    'conversations.test.js',
    'profile-save-recovery.test.js',
    'nitro-confidential-attestation.test.js',
    'run-event-mapper-stream-safety.test.js',
    'security.test.js',
    'storage-snapshots.test.js',
    'storage.test.js',
    'tangle-connection-seats.test.js',
  ],
  crash: [
    'cli-bridge-retained-restart.test.js',
    'conversation-storage.test.js',
    'profile-save-recovery.test.js',
    'storage-crash.test.js',
    'storage.test.js',
  ],
  performance: ['storage-performance.test.js'],
  supervision: ['discovery-run-control.test.js', 'remote-supervision.test.js'],
  property: ['property.test.js'],
}
const selectedTests =
  scope === undefined ? tests : tests.filter((path) => scopeFiles[scope]?.includes(testName(path)))
if (scope !== undefined && selectedTests.length === 0) {
  process.stderr.write(`No tests registered for scope ${scope}\n`)
  process.exit(1)
}

if (listOnly) {
  process.stdout.write(`${JSON.stringify(selectedTests.map(testName))}\n`)
  process.exit(0)
}

const nativeStorageRequired = selectedTests.some(
  (path) =>
    path.endsWith('/conversation-storage.test.js') ||
    path.endsWith('/storage.test.js') ||
    path.endsWith('/storage-crash.test.js') ||
    path.endsWith('/storage-performance.test.js') ||
    path.endsWith('/effect-admission.test.js'),
)
if (nativeStorageRequired) {
  try {
    createRequire(import.meta.url).resolve('better-sqlite3-multiple-ciphers')
  } catch {
    process.stderr.write(
      'W5_NATIVE_STORAGE_BLOCKED: better-sqlite3-multiple-ciphers@13.0.3 is not installed; install dependencies with lifecycle scripts before running storage or crash tests\n',
    )
    process.exit(2)
  }
}

const isolatedTestFiles = new Set([
  'cli-bridge-retained-restart.test.js',
  'production-composition.test.js',
  // The RPC seed and retry must start within their original deadlines. Keep them
  // separate from the crash campaign that repeatedly starts and kills SQLite writers.
  'production-connection-setup.test.js',
  'release-first-turn-stalled-runner.test.js',
  // Measures how long braid rpc takes to answer while it replays a backlog.
  'rpc-replay-recovery.test.js',
  'security.test.js',
  'storage-performance.test.js',
])
const isolatedTests = selectedTests.filter((path) => isolatedTestFiles.has(testName(path)))
const concurrentTests = selectedTests.filter((path) => !isolatedTestFiles.has(testName(path)))

// By default node --test runs one file per CPU it sees, and under beelink-gate that is every CPU of the
// host rather than the cores the gate reserved, so the terminal and process tests time out under the load.
// When the gate says how many workers it sized for its cores, run that many files at once.
function testConcurrency() {
  const gate = process.env.BEELINK_GATE_CORES
  if (gate) {
    try {
      const { default_workers: workers, reserved } = JSON.parse(gate)
      for (const count of [workers, reserved])
        if (Number.isSafeInteger(count) && count > 0) return count
    } catch {
      process.stderr.write('BEELINK_GATE_CORES is not JSON; sizing tests from this machine\n')
    }
  }
  return availableParallelism()
}

const concurrency = testConcurrency()
process.stderr.write(`node --test runs ${concurrency} files at once\n`)

function runTestBatch(paths) {
  if (paths.length === 0) return 0
  const result = spawnSync(
    process.execPath,
    ['--test', `--test-concurrency=${concurrency}`, ...paths],
    { stdio: 'inherit' },
  )
  if (result.error) throw result.error
  return result.status ?? 1
}

let status = runTestBatch(concurrentTests)
for (const path of isolatedTests) {
  if (status !== 0) break
  status = runTestBatch([path])
}
process.exit(status)
