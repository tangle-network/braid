// DEBUG ONLY (never merged): look for the storage failure "Invalid replay cursor" that latched in
// release evidence run 46220216785 after one of two concurrent runs was cancelled.
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { createDurableBraidApplication, DETERMINISTIC_PROFILE } from '../src/app/composition.js'
import type { BraidRuntimeEvent, RuntimeEventEnvelope } from '../src/domain/runtime-events.js'
import { DEFAULT_RUN_CAPABILITIES } from '../src/ports/execution.js'
import { SequenceIds } from '../src/ports/ids.js'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function stream(runId: string, signal: AbortSignal, trial: number): AsyncIterable<RuntimeEventEnvelope> {
  return (async function* () {
    let sequence = 0
    let text = ''
    const receivedAt = new Date().toISOString()
    const envelope = (event: BraidRuntimeEvent): RuntimeEventEnvelope => {
      sequence += 1
      return { runId, eventId: `evt-${sequence}`, sequence, receivedAt, cursor: `cur-${sequence}`, event }
    }
    for (let burst = 0; burst < 6; burst += 1) {
      for (let i = 0; i < 300; i += 1) {
        if (signal.aborted) return
        text += `${burst}-${i} `
        yield envelope({ type: 'model-processing', phase: 'thinking' } as unknown as BraidRuntimeEvent)
        yield envelope({
          type: 'message.part.updated',
          part: { id: `part-r-${burst}`, sessionID: 's', messageID: 'm', type: 'reasoning', text },
          delta: `${burst}-${i} `,
        } as unknown as BraidRuntimeEvent)
      }
      yield envelope({
        type: 'tool_call',
        toolName: 'bash',
        toolCallId: `call-${burst}`,
        args: { command: `sleep ${burst}` },
      } as unknown as BraidRuntimeEvent)
      text = ''
      await pause(50 + ((trial * 37 + burst * 11) % 200))
    }
    if (signal.aborted) return
    yield envelope({
      type: 'final',
      status: 'completed',
      reason: 'completed',
      text: `done ${runId}`,
      metadata: { tokenUsage: { input: 1, output: 1 } },
      task: { id: runId, intent: 'repro' },
      timestamp: receivedAt,
    } as BraidRuntimeEvent)
  })()
}

for (let trial = 1; trial <= 8; trial += 1) {
  test(`trial ${trial}: two concurrent runs, one cancelled, keep storage healthy`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'braid-repro-cursor-'))
    const aborts = new Map<string, AbortController>()
    const { app } = await createDurableBraidApplication({
      path: join(root, 'braid.sqlite'),
      workspaceRoot: root,
      credentialStore: new MemoryCredentialStore(),
      profile: DETERMINISTIC_PROFILE,
      ids: new SequenceIds(),
      execution: {
        capabilities: () => ({
          ...DEFAULT_RUN_CAPABILITIES,
          events: { stableIdentity: true, sequence: true, cursor: true },
        }),
        streamTurn: (input: { readonly runId: string; readonly signal: AbortSignal }) => {
          const abort = new AbortController()
          input.signal.addEventListener('abort', () => abort.abort(), { once: true })
          aborts.set(input.runId, abort)
          return stream(input.runId, abort.signal, trial)
        },
        cancelRun: async (input: { readonly operationId: string; readonly runId: string }) => {
          aborts.get(input.runId)?.abort()
          return { operationId: input.operationId, outcome: 'accepted' as const }
        },
      } as never,
    })
    app.initialize(root)
    await app.whenDurable()
    const a = app.send({ operationId: `op-a-${trial}`, text: 'run a' })
    await a.admissionReady
    await app.conversations.lifecycle.create({ operationId: `op-b-conv-${trial}`, title: 'B' })
    const b = app.send({ operationId: `op-b-${trial}`, text: 'run b' })
    await b.admissionReady
    await pause(150 + trial * 40)
    app.focusRun({ operationId: `op-focus-a-${trial}`, runId: a.runId })
    app.focusRun({ operationId: `op-focus-b-${trial}`, runId: b.runId })
    const cancelled = await app.cancelRun({
      operationId: `op-cancel-b-${trial}`,
      runId: b.runId,
      terminalStatus: 'aborted',
    })
    await Promise.race([cancelled.completion, pause(20_000)])
    await Promise.race([a.completion, pause(60_000)])
    const failure = app.storageFailure()
    const runA = app.state().runs.find((run) => run.id === a.runId)
    const runB = app.state().runs.find((run) => run.id === b.runId)
    console.log(
      `REPRO trial=${trial} a=${runA?.status} b=${runB?.status} aSeq=${runA?.lastProviderSequence} failure=${failure ?? 'none'}`,
    )
    await app.close().catch(() => {})
    assert.equal(failure, undefined, `storage failure: ${failure}`)
  })
}
