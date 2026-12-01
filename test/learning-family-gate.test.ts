/**
 * The promotion gate judges every family a candidate shares with the active
 * profile, task by task. It used to compare each profile's own worst family, so
 * a family that fell from 3 of 3 to 1 of 3 passed whenever the active profile's
 * worst family was already at 0, as it was when learn.1 was promoted.
 *
 * These cases run Braid's measure: agent-eval's skill eval with Braid's blind
 * judge, then the promotion gate. Only the replays are scripted.
 *
 * | Case | Expected |
 * |---|---|
 * | 12 tasks rise 0 to 12, one family falls 3/3 to 1/3 | refused: the family, both counts and the rule |
 * | the same rise, one family loses one task (3/3 to 2/3) | promotable: one flip is within run noise |
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentProfile } from '@tangle-network/agent-interface'
import {
  ADDITION_RULE,
  measureCandidates,
  type Replayer,
} from '../src/app/learning/learning-measure.js'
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

test('a family that falls from 3 of 3 to 1 of 3 refuses the candidate, naming the family and both counts', async () => {
  const { result, selected } = await measure(1)
  // The skill eval keeps the unit: 12 tasks rose, 2 fell.
  assert.equal(result.decision, 'keep', result.reason)
  assert.deepEqual(result.gate, {
    promotable: false,
    rule: ADDITION_RULE,
    reason: 'a family falls: falling 3/3 to 1/3 (2 lost, 0 gained)',
  })
  assert.equal(selected, null)
})

test('one task flipping in a family is within run noise: the candidate stays promotable', async () => {
  const { result, selected } = await measure(2)
  assert.equal(result.decision, 'keep', result.reason)
  assert.equal(result.gate.promotable, true, result.gate.reason)
  assert.match(result.gate.reason, /^kept by the skill eval; no family falls \(/u)
  assert.match(result.gate.reason, /falling 3\/3 to 2\/3 \(1 lost, 0 gained\)/u)
  assert.match(result.gate.reason, /rising 0\/12 to 12\/12 \(0 lost, 12 gained\)/u)
  assert.equal(selected, 'instruction-block-invented')
})
