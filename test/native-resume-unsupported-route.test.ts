/**
 * A conversation opened on a session the runner already holds runs only where the route can
 * continue that session. Through the application and the production composition, a connection
 * that cannot (direct inference, a retained Sandbox) refuses the turn before anything is
 * started or billed, and says which kind of connection can.
 *
 * Without the refusal the turn ran as an ordinary first turn: a new session, under a notice
 * that said the runner's session would continue.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { type AgentProfile, defineAgentProfile } from '@tangle-network/agent-interface'
import { bindCredentialToOrigin } from '../src/adapters/connections/production-connection-credentials.js'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { createBraidApplication } from '../src/app/composition.js'
import { MemoryJournal } from '../src/app/journal.js'
import type { ProductionCompositionConfig } from '../src/app/production-composition.js'
import type { ConnectionKind, ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId, createCredentialRefId } from '../src/domain/ids.js'
import { FixedClock } from '../src/ports/clock.js'
import { credentialRef } from '../src/ports/credentials.js'
import { SequenceIds } from '../src/ports/ids.js'
import { FakeTangleRetainedSandbox } from './support/tangle-retained-sandbox.js'

const at = '2026-08-03T12:00:00.000Z'

function connection(kind: ConnectionKind, id: string, endpoint: string): ConnectionRecord {
  return {
    id: createConnectionId(`connection-${id}`),
    kind,
    name: `${kind} ${id}`,
    endpoint,
    credentialRef: createCredentialRefId(`credential-${id}`),
    providerOptions: { transport: 'https' },
    createdAt: at,
    updatedAt: at,
    lastHealth: { status: 'unknown' },
  }
}

/** A turn that is not refused starts work this test does not finish; bound every wait on it. */
const WAIT_MS = 5_000

/** The work's value, or undefined when it is still pending after the wait. */
function within<T>(work: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), WAIT_MS)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/** Open a conversation on a runner session, send one turn, and return what the user is told. */
async function turnOnRunnerSession(config: ProductionCompositionConfig): Promise<string> {
  const clock = new FixedClock()
  const journal = new MemoryJournal(clock)
  const app = createBraidApplication({
    production: config,
    clock,
    ids: new SequenceIds(),
    journal,
    effectStorage: journal,
  })
  try {
    app.initialize('/workspace')
    await app.conversations.lifecycle.create({
      operationId: 'op-open-on-runner-session',
      nativeSessionId: 'thread-started-outside-braid',
    })
    const told: string[] = []
    try {
      const receipt = app.send({ operationId: 'op-turn-on-runner-session', text: 'Continue.' })
      const settled = await within(
        Promise.allSettled([receipt.admissionReady, receipt.completion]),
      )
      if (settled === undefined) told.push('the turn was admitted and is still running')
      for (const outcome of settled ?? []) {
        if (outcome.status === 'rejected') told.push(String(outcome.reason))
      }
    } catch (error) {
      told.push(String(error))
    }
    const state = app.state()
    return [...told, JSON.stringify(state.runs), JSON.stringify(state.lastError)].join('\n')
  } finally {
    await within(app.close())
  }
}

function config(
  record: ConnectionRecord,
  options: NonNullable<ProductionCompositionConfig['connectionOptions']>,
  profile: Readonly<AgentProfile>,
): ProductionCompositionConfig {
  return { profile, connections: [record], connectionId: record.id, connectionOptions: options }
}

test('direct inference refuses a turn that asks to continue a runner session', async () => {
  const record = connection('tangle-inference', 'cloud', 'https://router.test')
  const credentials = new MemoryCredentialStore()
  const ref = credentialRef('cred:v1:credential-cloud')
  await credentials.store({
    ref,
    value: bindCredentialToOrigin(Buffer.from('test-only-provider-secret'), 'https://router.test'),
  })
  let modelCalls = 0
  const told = await turnOnRunnerSession(
    config(
      record,
      {
        credentials,
        credentialRefResolver: () => ref,
        routerComplete: async () => {
          modelCalls += 1
          return {
            model: 'openai/gpt-5',
            choices: [{ message: { content: 'a new session answered' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2, completion_tokens: 3 },
          }
        },
      },
      defineAgentProfile({
        name: 'direct inference profile',
        harness: 'cli-base',
        model: { default: 'openai/gpt-5', provider: 'openai' },
      }),
    ),
  )
  assert.equal(modelCalls, 0, told)
  assert.match(told, /cannot resume a runner session; open it on a CLI Bridge connection/u)
})

test('a retained Sandbox refuses a turn that asks to continue a runner session', async () => {
  const sandbox = new FakeTangleRetainedSandbox()
  const record: ConnectionRecord = {
    ...connection('tangle-sandbox', 'retained', 'https://sandbox.tangle.tools'),
    providerOptions: { transport: 'https', lifecycle: 'retained', idleTtlSeconds: 1_800 },
  }
  const credentials = new MemoryCredentialStore()
  await credentials.store({
    ref: credentialRef('cred:v1:credential-retained'),
    value: Buffer.from('test-only-sandbox-key'),
  })
  const told = await turnOnRunnerSession(
    config(
      record,
      { credentials, sandboxClient: sandbox.client() },
      defineAgentProfile({
        name: 'retained sandbox profile',
        harness: 'opencode',
        model: { default: 'openai/gpt-5', provider: 'openai' },
      }),
    ),
  )
  assert.equal(sandbox.createCalls.length, 0, told)
  assert.match(told, /cannot resume a runner session; open it on a CLI Bridge connection/u)
})
