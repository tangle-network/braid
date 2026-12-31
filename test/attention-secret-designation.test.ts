import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createBraidApplication } from '../src/app/composition.js'
import {
  createInteractionRequest,
  rebindInteractionRequest,
} from '../src/app/interaction-request.js'
import { laneStatePath, reportAttention } from '../src/bin/attention-reporters.js'
import type { AgentQueue } from '../src/domain/agent-attention.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import type { LaneState } from '../src/views/shared/attention-reports.js'
import {
  type BraidRpcProcess,
  createBraidRpcHome,
  startBraidRpc,
} from './support/braid-rpc-process.js'
import { heldFixtureExecution } from './support/held-fixture.js'
import { interactionResponseRunCapabilities } from './support/run-capabilities.js'
import { startRuntimeBridgeServer } from './support/runtime-bridge-server.js'

// A supervisor learns only from this file that it must not send the answer as a message. The
// field's name and label are ordinary: the provider's `secret` type is the one thing that tells.
test('a question whose provider types its answer secret is marked in the state file a supervisor reads', async () => {
  for (const [type, secret] of [
    ['secret', true],
    ['text', undefined],
  ] as const) {
    const held = heldFixtureExecution()
    const request = createInteractionRequest({
      id: 'interaction-word',
      kind: 'question',
      title: 'Which word?',
      answerSpec: { fields: [{ type, name: 'word', label: 'Word', required: true }] },
      responseScopes: ['interaction'],
      binding: {
        runId: 'run-word',
        provider: 'test-provider',
        environmentId: 'environment-word',
        sessionId: 'session-word',
        executionId: 'run-word',
        interactionId: 'interaction-word',
      },
    })
    const execution: ExecutionPort = {
      ...held.execution,
      capabilities: () => interactionResponseRunCapabilities(),
      async *streamTurn(input) {
        yield {
          type: 'interaction',
          request: rebindInteractionRequest(request, {
            ...request.binding,
            runId: input.runId,
            executionId: input.runId,
          }),
        }
        yield* held.execution.streamTurn(input)
      },
    }
    const app = createBraidApplication({ fixture: 'deterministic', execution })
    app.initialize('/workspace')
    const directory = await mkdtemp(join(tmpdir(), 'braid-secret-designation-'))
    const statePath = laneStatePath(join(directory, 'braid.json'))
    const attention = reportAttention({
      controller: createApplicationUiController(app),
      statePath,
    })
    try {
      const sent = app.send({ operationId: `operation-${type}`, text: 'Ask me.' })
      sent.completion.catch(() => undefined)
      const read = async (): Promise<LaneState | undefined> => {
        try {
          return JSON.parse(await readFile(statePath, 'utf8')) as LaneState
        } catch {
          return undefined
        }
      }
      const deadline = Date.now() + 30_000
      let state = await read()
      while (state?.attention?.kind !== 'question') {
        assert.ok(Date.now() < deadline, `never waited: ${JSON.stringify(state)}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
        state = await read()
      }
      assert.equal(state.attention.secret, secret)
    } finally {
      held.release()
      await attention.dispose()
      await rm(directory, { recursive: true, force: true })
    }
  }
})

// The operator's queue reads a saved conversation from the journal of another live Braid.
test('the agent list marks a conversation that waits for a secret answer, and no other', {
  timeout: 240_000,
}, async () => {
  const harness = 'claude-code'
  const model = 'claude-opus-5-5'
  for (const [type, secret] of [
    ['secret', true],
    ['text', undefined],
  ] as const) {
    const home = await createBraidRpcHome(`agent-list-${type}`)
    const bearer = randomBytes(24).toString('hex')
    const bridge = await startRuntimeBridgeServer({
      expectedBearer: bearer,
      advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
      nativeRetainedBackends: [harness],
      interactionKinds: ['permission', 'question'],
      nativeRunner: (turn) =>
        turn.emit({
          type: 'interaction',
          request: createInteractionRequest({
            id: 'interaction-word',
            kind: 'question',
            title: 'Which word?',
            answerSpec: { fields: [{ type, name: 'word', label: 'Word', required: true }] },
            responseScopes: ['interaction'],
            binding: { ...turn.binding, interactionId: 'interaction-word' },
          }),
        }),
    })
    let rpc: BraidRpcProcess | undefined
    try {
      rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
      const sent = await rpc.request('send', {
        operationId: 'op-send',
        params: { text: 'Ask me.' },
      })
      assert.equal(sent.type, 'ack', JSON.stringify(sent))
      await rpc.until('the question', ({ state }) => state.runs[0]?.status === 'waiting')
      // Without the profile and the runner, which this command refuses.
      const { arguments: launch, environment } = rpc.terminalSetup
      const [binary = '', ...configured] = launch.slice(0, 5)
      const listed = await new Promise<string>((resolve) => {
        // This home has no Fleet, so the list is partial and the command ends with status 1.
        execFile(
          process.execPath,
          [binary, 'agents', '--json', ...configured],
          {
            cwd: home.workspace,
            env: { ...environment, HOME: home.root, PATH: home.root, XDG_RUNTIME_DIR: home.root },
            timeout: 60_000,
          },
          (_error, stdout, stderr) => resolve(stdout || stderr),
        )
      })
      const queue = JSON.parse(listed) as AgentQueue
      const row = queue.rows.find((candidate) => candidate.source === 'braid-conversation')
      assert.ok(row?.state === 'needs-you', listed)
      assert.equal(row.answerSecret, secret, `a ${type} answer`)
    } finally {
      await rpc?.kill()
      await bridge.close()
      await home.remove()
    }
  }
})
