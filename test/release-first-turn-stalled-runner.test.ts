/**
 * The release first-turn check against a runner that never answers its first turn. The check's
 * own attempt loop (scripts/release/first-turn-attempts.mjs) drives the built `braid rpc` as a
 * child process with its durable journal, over the CLI Bridge stand-in the provider tests use.
 * The stand-in holds the first turn open forever and answers every later turn at once, as the
 * keyless OpenCode model did when it stalled a release check. No model is called.
 *
 * The stalled attempt must be ended through Braid, and the retry must run in a project of its own
 * and pass on its own; before this, the retry found the first run still active and could not send.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
// @ts-expect-error The first-turn check is a JavaScript release script without a declaration.
import { firstTurn } from '../scripts/release/first-turn-attempts.mjs'
import {
  type RuntimeBridgeServerOptions,
  startRuntimeBridgeServer,
} from './support/runtime-bridge-server.js'

/** The release's deadlines, shortened: a turn gets 10 s, `braid rpc` 20 s per answer. */
const LIMITS = { answerMs: 10_000, replyMs: 20_000, cancelMs: 3_000 }
const MARKER = /FIRST_TURN_[0-9A-F]+_OK/u

interface TriedTurn {
  readonly attempt: number
  readonly workspace: string
  readonly configPath: string
  readonly runId?: string
  readonly status?: string
  readonly stopped?: {
    readonly acknowledgement?: string
    readonly ended?: string
    readonly killed?: { readonly pid: number; readonly cause: string }
  }
}

interface FirstTurnOutcome {
  readonly result?: { readonly runId: string; readonly status: string }
  readonly failures: readonly string[]
  readonly tried?: readonly TriedTurn[]
}

async function frozenFirstTurn(cancellation?: RuntimeBridgeServerOptions['cancellation']) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'braid-first-turn-stalled-')))
  const home = join(root, 'home')
  await mkdir(home, { mode: 0o700 })
  const keyPath = join(root, 'database.key')
  await writeFile(keyPath, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 })
  let turns = 0
  const bridge = await startRuntimeBridgeServer({
    advertisedModels: [{ id: 'opencode/opencode/big-pickle', backend: 'opencode' }],
    holdStreams: true,
    // The frozen first turn streams nothing; a later turn echoes the marker it was asked for.
    responseText: (body) => {
      turns += 1
      return turns === 1 ? '' : (MARKER.exec(JSON.stringify(body))?.[0] ?? '')
    },
    ...(cancellation === undefined ? {} : { cancellation }),
  })
  // Every turn but the first ends as soon as it starts.
  const answering = setInterval(() => {
    const frozen = bridge.requests[0]?.runId
    for (const { runId } of bridge.requests) if (runId !== frozen) bridge.complete(runId)
  }, 50)
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    NO_COLOR: '1',
    NODE_NO_WARNINGS: '1',
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
  }
  for (const name of ['FORCE_COLOR', 'BRAID_STATE_PATH', 'BRAID_CLI_BRIDGE_ENDPOINT'])
    delete environment[name]
  try {
    const outcome: FirstTurnOutcome = await firstTurn({
      root,
      braid: [process.execPath, resolve('dist/bin/braid.js')],
      environment,
      keyPath,
      endpoint: bridge.endpoint,
      profile: {
        name: 'Braid first turn',
        version: '1.0.0',
        harness: 'opencode',
        model: { provider: 'opencode', default: 'big-pickle' },
      },
      limits: LIMITS,
    })
    return { outcome, bridge }
  } finally {
    clearInterval(answering)
    await bridge.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}

function assertRetryPassedAlone(outcome: FirstTurnOutcome): readonly [TriedTurn, TriedTurn] {
  assert.ok(outcome.result, `the retry did not pass on its own:\n${outcome.failures.join('\n')}`)
  assert.equal(outcome.result.status, 'completed')
  assert.equal(outcome.failures.length, 1, outcome.failures.join('\n'))
  const [stalled, retry] = outcome.tried ?? []
  assert.ok(stalled && retry, JSON.stringify(outcome.tried))
  assert.equal(retry.runId, outcome.result.runId)
  assert.notEqual(retry.workspace, stalled.workspace, 'the retry reused the stalled project')
  assert.notEqual(
    retry.configPath,
    stalled.configPath,
    'the retry reused the stalled configuration',
  )
  return [stalled, retry]
}

test('a first turn that never answers is cancelled through braid rpc and the retry passes in a project of its own', {
  timeout: 180_000,
}, async () => {
  const { outcome, bridge } = await frozenFirstTurn()
  const [stalled] = assertRetryPassedAlone(outcome)
  assert.equal(stalled.stopped?.acknowledgement, 'accepted', JSON.stringify(stalled))
  assert.equal(stalled.stopped?.ended, 'cancelled', JSON.stringify(stalled))
  assert.equal(stalled.stopped?.killed, undefined, JSON.stringify(stalled))
  // The cancel reached the frozen turn on the Bridge, and only that one.
  assert.deepEqual(
    bridge.cancellations.map((cancellation) => cancellation.runId),
    [bridge.requests[0]?.runId],
  )
  assert.match(outcome.failures[0] ?? '', /cancelled it through braid rpc/u)
})

test('a first turn whose cancel is never answered ends braid rpc, says so, and the retry passes in a project of its own', {
  timeout: 180_000,
}, async () => {
  // The Bridge holds the cancel far past the check's bound for an answer to it.
  const { outcome } = await frozenFirstTurn({ delayMs: LIMITS.cancelMs + 7_000 })
  const [stalled] = assertRetryPassedAlone(outcome)
  const killed = stalled.stopped?.killed
  assert.ok(killed, JSON.stringify(stalled))
  assert.match(killed.cause, /gave no answer to cancel/u)
  assert.throws(() => process.kill(killed.pid, 0), { code: 'ESRCH' }, 'braid rpc still runs')
  const record = outcome.failures[0] ?? ''
  assert.ok(record.includes(`killed braid rpc (pid ${killed.pid})`), record)
})
