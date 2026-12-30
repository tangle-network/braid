import assert from 'node:assert/strict'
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
import type { ExecutionPort } from '../src/ports/execution.js'
import type { LaneState } from '../src/views/shared/attention-reports.js'
import { heldFixtureExecution } from './support/held-fixture.js'
import { interactionResponseRunCapabilities } from './support/run-capabilities.js'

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
