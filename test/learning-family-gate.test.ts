/**
 * A family losing two tasks is not a promotion statistic. The paired decision
 * is agent-eval's decidePairedPromotion. These cases run Braid's measure.
 * Only the replays are scripted.
 *
 * | Case | Expected |
 * |---|---|
 * | 12 tasks rise 0 to 12, one family goes 3/3 to 1/3 | promotable: the paired decision, no family-fall refusal |
 * | the same rise, one family goes 3/3 to 2/3 | promotable: the paired decision |
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { measureCandidates, type Replayer } from '../src/app/learning/learning-measure.js'
import type { TaskReplay } from '../src/app/learning/learning-replay.js'
import type { LearningCandidate, LearningTask } from '../src/app/learning/learning-types.js'

const BASE = 'sha256:base'
const CANDIDATE = 'sha256:candidate'

function task(id: string, family: string): LearningTask {
  return {
    id,
    runId: `run-${id}`,
    recordedAt: '2026-12-01T00:00:00.000Z',
    prompt: `Invented task ${id}`,
    check: { argv: ['true'], timeoutMs: 1_000 },
    family,
    workspace: { kind: 'empty' },
  }
}

/** Scripted replays: each profile passes the tasks its set names, and fails the rest. */
function scripted(passes: Record<string, ReadonlySet<string>>): Replayer {
  const replays = new Map<string, TaskReplay>()
  return {
    replays,
    async replay(_profile, digest, item) {
      const pass = passes[digest]?.has(item.id) ?? false
      const result: TaskReplay = {
        taskId: item.id,
        family: item.family,
        pass,
        error: null,
        answer: pass ? 'done' : 'not done',
        runId: null,
        runner: null,
        model: null,
        trace: { toolCalls: null, toolErrors: null, wallMs: null, costUsd: null },
      } as TaskReplay
      replays.set(`${digest}:${item.id}`, result)
      return result
    },
  }
}

async function measure(fallsTo: number) {
  const rising = Array.from({ length: 12 }, (_, index) => task(`rise-${index}`, 'rising'))
  const falling = ['fall-0', 'fall-1', 'fall-2'].map((id) => task(id, 'falling'))
  const steady = ['steady-0', 'steady-1', 'steady-2'].map((id) => task(id, 'steady'))
  const tasks = [...rising, ...falling, ...steady]
  const base = new Set([...falling, ...steady].map((item) => item.id))
  const candidate = new Set([
    ...rising.map((item) => item.id),
    ...falling.slice(0, fallsTo).map((item) => item.id),
    ...steady.map((item) => item.id),
  ])
  const profile: AgentProfile = { name: 'invented-profile' }
  const unit: LearningCandidate = {
    id: 'instruction-block-invented',
    kind: 'instruction-block',
    name: 'AGENTS.md:7',
    summary: 'An invented rule',
    evidence: [],
    unitText: 'Run the invented check before you answer.',
    unitDigest: 'sha256:unit',
    profile: { name: 'invented-profile', description: 'with the rule' },
    profileDigest: CANDIDATE,
    loadedTokens: 120,
    changes: null,
  }
  const output = await measureCandidates({
    host: undefined as never,
    base: profile,
    baseDigest: BASE,
    baseLoadedTokens: 100,
    candidates: [unit],
    tasks,
    replayRoot: '/nonexistent',
    timeoutMs: 1_000,
    seed: 1,
    concurrency: 1,
    replayer: scripted({ [BASE]: base, [CANDIDATE]: candidate }),
  })
  const [result] = output.results
  assert(result !== undefined)
  return { result, selected: output.selected }
}

test('a family going from 3 of 3 to 1 of 3 does not refuse the candidate', async () => {
  const { result, selected } = await measure(1)
  assert.equal(result.decision, 'keep', result.reason)
  assert.equal(result.gate.promotable, true, result.gate.reason)
  assert.doesNotMatch(result.gate.reason, /family falls/u)
  assert.match(result.gate.reason, /kept by the skill eval/u)
  assert.equal(selected, 'instruction-block-invented')
})

test('one task flipping in a family stays promotable under the paired decision', async () => {
  const { result, selected } = await measure(2)
  assert.equal(result.decision, 'keep', result.reason)
  assert.equal(result.gate.promotable, true, result.gate.reason)
  assert.doesNotMatch(result.gate.reason, /family falls/u)
  assert.match(result.gate.reason, /kept by the skill eval/u)
  assert.equal(selected, 'instruction-block-invented')
})
