/**
 * What Braid keeps of a request that holds a person's own words. The journal masks a secret in
 * them, so no digest beside the masked copy may be one that a reader can compute for a guess.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { ExactAnalystRunEvent, ExactAnalystRunResult } from '@tangle-network/agent-eval'
import { canonicalAgentProfileDigestHex } from '../src/adapters/agent-interface/profile-runtime.js'
import type { EvalAnalystRequest } from '../src/adapters/analysis/eval-analyst.js'
import { openSqliteStorage } from '../src/adapters/storage/sqlite.js'
import type { AnalysisAnalyst } from '../src/app/analysis-execution-session.js'
import { analysisIdentity, keyedAnalysisIdentity } from '../src/app/analysis-operation.js'
import type { AnalysisRequest } from '../src/app/analysis-types.js'
import type { ControlEffectRequest } from '../src/app/application-ports.js'
import { createBraidApplication, DETERMINISTIC_PROFILE } from '../src/app/composition.js'
import { executeControlEffect } from '../src/app/control-effects.js'
import { exportedRun } from '../src/app/conversation-export-digests.js'
import { effectRequestDigest, SerializedEffectCoordinator } from '../src/app/effect-coordinator.js'
import { cancelRequestDigest } from '../src/app/operation-ledger.js'
import { StorageJournal } from '../src/app/storage-journal.js'
import { createRunId } from '../src/domain/ids.js'
import { redactSensitiveText } from '../src/domain/redaction.js'
import type { BraidRuntimeEvent } from '../src/domain/runtime-events.js'
import { FixedClock } from '../src/ports/clock.js'
import { credentialRef } from '../src/ports/credentials.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import { FileCredentialStore } from './support/file-credentials.js'
import { interactionResponseRunCapabilities } from './support/run-capabilities.js'

const NOW = '2026-12-31T00:00:00.000Z'
const WORDS = 'password: 4821'

/** Answers every question at once, and keeps what it was asked. */
class CountingAnalyst implements AnalysisAnalyst {
  readonly questions: (string | undefined)[] = []
  readonly findings: Readonly<Record<string, unknown>>[] = []
  list() {
    return [
      {
        id: 'counter',
        description: 'Counts questions',
        version: 'test',
        cost: { kind: 'deterministic' as const },
      },
    ]
  }
  resolveAnalystIds() {
    return ['counter']
  }
  async *stream(request: EvalAnalystRequest) {
    this.questions.push(request.question)
    const result = {
      run_id: request.runId,
      correlation_id: 'counter',
      started_at: NOW,
      ended_at: NOW,
      findings: this.findings,
      per_analyst: [],
      total_cost_usd: 0,
      execution_plan: {},
      completion: { status: 'complete' },
    } as unknown as ExactAnalystRunResult
    yield { event: { type: 'run-completed', result } as unknown as ExactAnalystRunEvent, result }
  }
}

/** One Braid over the store in `root`. Its runner answers at once, or waits for a stop. */
async function openBraid(root: string, { answers = true, profile = DETERMINISTIC_PROFILE } = {}) {
  const storage = await openSqliteStorage({
    path: join(root, 'braid.sqlite'),
    workspaceRoot: root,
    credentialStore: new FileCredentialStore(join(root, 'credentials')),
    databaseKeyRef: credentialRef('cred:v1:request-digest-test'),
  })
  const journal = await StorageJournal.fromStorage(storage, new FixedClock(NOW))
  const analyst = new CountingAnalyst()
  const stops: (string | undefined)[] = []
  const execution: ExecutionPort = {
    capabilities: () => interactionResponseRunCapabilities(),
    async *streamTurn(input): AsyncIterable<BraidRuntimeEvent> {
      if (!answers && !input.signal.aborted)
        await new Promise<void>((resolve) =>
          input.signal.addEventListener('abort', () => resolve()),
        )
      yield {
        type: 'final',
        task: { id: input.runId, intent: 'answer' },
        status: 'completed',
        reason: 'completed',
        text: 'done',
        timestamp: NOW,
      }
    },
    cancelRun: async ({ operationId, reason }) => {
      stops.push(reason)
      return { operationId, outcome: 'accepted' as const }
    },
  }
  const app = createBraidApplication({
    fixture: 'deterministic',
    execution,
    journal,
    profile,
    clock: new FixedClock(NOW),
    intelligence: { analyst },
  })
  app.initialize('/workspace')
  await app.whenDurable()
  return { app, journal, storage, analyst, stops }
}

type Braid = Awaited<ReturnType<typeof openBraid>>

type Options = Parameters<typeof openBraid>[1]

/** Sends one message and waits until its run is recorded. */
async function sent({ app }: Braid, text: string) {
  const send = app.send({ operationId: 'operation-send', text })
  const deadline = performance.now() + 30_000
  while (app.state().runs.length === 0) {
    if (performance.now() >= deadline) throw new Error('The run was never recorded')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return send
}

async function withStore(run: (open: (options?: Options) => Promise<Braid>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'braid-request-digest-'))
  const opened: Braid[] = []
  try {
    await run(async (options) => {
      await opened.at(-1)?.app.close()
      const braid = await openBraid(root, options)
      opened.push(braid)
      return braid
    })
  } finally {
    await opened.at(-1)?.app.close()
    await rm(root, { recursive: true, force: true })
  }
}

/** A digest that a person, an agent or a tool may write, which is none of Braid's own. */
const image = `sha256:${'c5'.repeat(32)}`
const question = `Why was ${WORDS} refused?`

test(
  'the digest of an analysis request is keyed by the store, and its repeat after a restart is recognized',
  {
    timeout: 120_000,
  },
  () =>
    withStore(async (open) => {
      let braid = await open()
      const send = await sent(braid, 'open the door')
      await send.completion
      const request: AnalysisRequest = {
        operationId: 'operation-question',
        question,
        runId: createRunId(send.runId),
      }
      const first = await braid.app.intelligence.analysis.run(request)
      assert.equal(first.status, 'completed', String(first.analysis.error))
      assert.deepEqual(braid.analyst.questions, [question])

      braid = await open()
      const repeat = await braid.app.intelligence.analysis.run(request)
      assert.equal(repeat.replayed, true)
      assert.equal(repeat.analysis.id, first.analysis.id)
      assert.deepEqual(braid.analyst.questions, [])
      await assert.rejects(
        braid.app.intelligence.analysis.run({ ...request, question: 'Why was it refused?' }),
        { code: 'ANALYSIS_OPERATION_CONFLICT' },
      )
    }),
)

test('an analysis identity is keyed unless its plain form was recorded before', () => {
  const app = createBraidApplication({ fixture: 'deterministic' })
  const state = app.state()
  const input = {
    kind: 'analysis' as const,
    operationId: 'operation-question',
    sourceDigests: ['a'.repeat(64)],
    request: { question },
  }
  const plain = analysisIdentity(input)
  const host = { currentState: () => state, fingerprint: () => 'b'.repeat(64) }
  const keyed = keyedAnalysisIdentity(host, input)
  assert.equal(keyed.operationId, plain.operationId)
  assert.equal(String(keyed.requestDigest), 'b'.repeat(64))
  assert.notEqual(keyed.analysisId, plain.analysisId)
  const operation = {
    id: plain.operationId,
    kind: 'analysis' as const,
    requestDigest: plain.requestDigest,
    status: 'pending' as const,
    createdAt: NOW,
    updatedAt: NOW,
  }
  const older = { ...host, currentState: () => ({ ...state, operations: [operation] }) }
  assert.deepEqual(keyedAnalysisIdentity(older, input), plain)
  assert.deepEqual(
    keyedAnalysisIdentity(older, { ...input, request: { question: 'Another one' } }).operationId,
    plain.operationId,
  )
})

test(
  'the digests of a stop cover its masked reason, and its repeat is recognized',
  {
    timeout: 120_000,
  },
  () =>
    withStore(async (open) => {
      const braid = await open({ answers: false })
      const { app, journal, storage, stops } = braid
      const send = await sent(braid, 'wait')
      const stop = { operationId: 'operation-stop', runId: String(send.runId), reason: WORDS }
      const receipt = await app.cancelRun(stop)
      assert.equal(receipt.acknowledgement.outcome, 'accepted')
      const repeat = await app.cancelRun(stop)
      assert.equal(repeat.replayed, true)
      await send.completion
      assert.deepEqual(stops, [WORDS])

      const requested = journal
        .all()
        .map(({ event }) => event)
        .find((event) => event.kind === 'run.control.requested')
      assert.ok(requested)
      const session = requested.binding?.providerSessionId
      assert.equal(
        requested.digest,
        cancelRequestDigest(stop.runId, redactSensitiveText(WORDS), session),
      )
      const [recorded] = storage.history(stop.operationId)
      assert.ok(recorded)
      const guess = {
        operationId: stop.operationId,
        runId: stop.runId,
        control: 'cancel',
        providerSessionId: session ?? null,
        reason: WORDS,
        text: null,
        cursor: null,
      }
      const digestOf = (request: typeof guess) =>
        effectRequestDigest({ effectKind: recorded.effectKind, request })
      assert.equal(
        recorded.requestDigest,
        digestOf({ ...guess, reason: redactSensitiveText(WORDS) }),
      )
      assert.notEqual(recorded.requestDigest, digestOf(guess))
    }),
)

test(
  'a stop recorded with the digest of its reason as given is still recognized',
  {
    timeout: 120_000,
  },
  () =>
    withStore(async (open) => {
      const { storage } = await open()
      const request: ControlEffectRequest = {
        operationId: 'operation-older-stop',
        runId: 'run-older',
        control: 'cancel',
        reason: WORDS,
      }
      const effectKind = 'run.control.cancel'
      const requestDigest = effectRequestDigest({
        effectKind,
        request: { ...request, providerSessionId: null, text: null, cursor: null },
      })
      storage.reserveEffect({
        operationId: request.operationId,
        effectKind,
        requestDigest,
        status: 'pending',
        attempt: 1,
        createdAt: NOW,
        updatedAt: NOW,
        metadata: {},
      })
      const effects = new SerializedEffectCoordinator(storage, new FixedClock(NOW))
      effects.settle(request.operationId, requestDigest, { status: 'acknowledged' })
      const stop = (reason: string) =>
        executeControlEffect({
          effects,
          execution: {
            cancelRun: async () => assert.fail('a repeated stop was sent again'),
          } as unknown as ExecutionPort,
          request: { ...request, reason },
          owner: 'test',
          timeoutMs: 1_000,
          whenDurable: async () => {},
        })
      assert.equal((await stop(WORDS)).outcome, 'accepted')
      assert.equal((await stop('password: 4822')).outcome, 'unknown')
    }),
)

test(
  'an export holds no digest of the exact profile or request, and imports each quoted one again',
  {
    timeout: 120_000,
  },
  () =>
    withStore(async (open) => {
      const profile = {
        ...DETERMINISTIC_PROFILE,
        prompt: { systemPrompt: `Start ${image}. Sign in with ${WORDS}` },
      }
      const braid = await open({ profile })
      const { app } = braid
      const finding = {
        text: `The image ${image} is pinned`,
        metadata: { imageDigest: image, seen: [{ digest: image }] },
      }
      braid.analyst.findings.push({
        finding_id: 'finding-image',
        claim: finding.text,
        metadata: finding.metadata,
        evidence_refs: [],
      })
      const send = await sent(braid, `Start ${image}. ${WORDS}`)
      await send.completion
      const second = app.send({ operationId: 'operation-second', text: WORDS })
      await second.completion
      const analysis = await app.intelligence.analysis.run({
        operationId: 'operation-question',
        question,
        runId: createRunId(send.runId),
      })
      assert.equal(analysis.status, 'completed', String(analysis.analysis.error))
      await app.intelligence.comparison.compareAndStore({
        operationId: 'operation-comparison',
        baseline: { runId: createRunId(send.runId) },
        candidate: { runId: createRunId(second.runId) },
      })
      const reason = `It did not start ${image}`
      await app.feedback.record({
        operationId: 'operation-feedback',
        runId: send.runId,
        outcome: 'reject',
        reason,
      })
      const before = app.state()
      const receipts = before.runs.map(({ receipt }) => receipt)
      assert.equal(receipts.length, 2)
      const { content } = await app.conversations.exports.export({
        operationId: 'operation-export',
      })
      assert.ok(content)
      for (const digest of [
        ...receipts.flatMap((receipt) => [
          receipt.profileDigest,
          receipt.requestDigest,
          receipt.digest,
        ]),
        canonicalAgentProfileDigestHex(profile),
      ])
        assert.ok(!content.includes(digest))
      // Whatever else looks like a digest must be named here, so that a new place fails this test.
      const named = JSON.stringify([
        image,
        (JSON.parse(content) as { contentDigest: string }).contentDigest,
        receipts.map(({ capabilitiesDigest }) => capabilitiesDigest),
        before.analyses.map(({ source, comparison }) => [
          source,
          comparison?.baseline,
          comparison?.candidate,
          // The key of a pair is made from its two run IDs and source digests.
          comparison?.rows,
        ]),
      ])
      const unnamed = [...content.matchAll(/[0-9a-f]{64}/gu)]
        .filter(([digest]) => !named.includes(digest))
        .map(({ 0: digest, index }) => content.slice(Math.max(0, index - 80), index) + digest)
      assert.deepEqual(unnamed, [])
      assert.ok(!content.includes('4821'))
      const document = JSON.parse(content) as {
        content: { analyses: { source: { digest?: string } }[]; runs: unknown[] }
      }
      assert.equal(document.content.runs.length, 2)
      assert.equal(document.content.analyses.length, 2)
      for (const { source } of document.content.analyses)
        assert.match(source.digest ?? '', /^[0-9a-f]{64}$/u)
      const imported = await app.conversations.imports.import({
        operationId: 'operation-import',
        content,
      })
      assert.equal(imported.replayed, false)
      const added = <T extends { readonly id: string }>(
        read: (state: typeof before) => readonly T[],
      ) => {
        const known = new Set(read(before).map(({ id }) => id))
        return read(app.state()).filter(({ id }) => !known.has(id))
      }
      const findings = added((state) => state.analyses).flatMap((record) => record.findings)
      assert.deepEqual(
        findings.map(({ text, metadata }) => ({ text, metadata })),
        [finding],
      )
      const requests = added((state) => state.runs).map(({ receipt }) => receipt.requested)
      assert.equal(requests.length, 2)
      assert.ok(requests.some(({ text }) => text.startsWith(`Start ${image}.`)))
      for (const { profile } of requests)
        assert.ok(profile.prompt?.systemPrompt?.startsWith(`Start ${image}.`))
      assert.deepEqual(
        added((state) => state.feedbackDecisions).map(({ feedback }) => feedback),
        [reason],
      )
    }),
)

test('an exported run drops the digests of an answer, a handoff and a refusal, and keeps every word', () => {
  const own = 'a'.repeat(64)
  const words = { text: image, imageDigest: image }
  const plan = { digest: own, messages: [words] }
  const exported = exportedRun({
    error: image,
    receipt: {
      digest: own,
      materializationReceipt: { portableContext: { requestDigest: own } },
      requested: {
        contextPlanDigest: own,
        portableContextTransferRequest: { profileDigest: own, plan },
        profile: words,
        text: image,
      },
    },
    nativeContinuationRefusal: { next: 'retry', expectedBoundary: { requestDigest: own } },
    activity: [
      { type: 'admission', label: 'admitted', detail: `profile ${own}` },
      { type: 'tool', label: 'pull', detail: image },
    ],
    interactions: [
      {
        request: { title: image, binding: { requestDigest: own } },
        responseBinding: { requestDigest: own },
        responseOperation: {
          dataDigest: own,
          automationRule: { answer: words, matcher: { profileDigest: own, subjectValue: image } },
        },
      },
    ],
  })
  assert.deepEqual(exported, {
    error: image,
    receipt: {
      materializationReceipt: { portableContext: {} },
      requested: {
        portableContextTransferRequest: { plan: { messages: [words] } },
        profile: words,
        text: image,
      },
    },
    nativeContinuationRefusal: { next: 'retry', expectedBoundary: {} },
    activity: [
      { type: 'admission', label: 'admitted' },
      { type: 'tool', label: 'pull', detail: image },
    ],
    interactions: [
      {
        request: { title: image, binding: {} },
        responseBinding: {},
        responseOperation: { automationRule: { answer: words, matcher: { subjectValue: image } } },
      },
    ],
  })
})
