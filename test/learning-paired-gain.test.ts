/**
 * The promotion gate decides with agent-eval's decidePairedPromotion.
 * An addition must clear 0. A compression must clear the non-inferiority
 * margin. A measure below the decision's minimum pairs names that n.
 *
 * These cases run Braid's measure. Only the replays are scripted.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { measureCandidates, type Replayer } from '../src/app/learning/learning-measure.js'
import type { TaskReplay } from '../src/app/learning/learning-replay.js'
import type { LearningCandidate, LearningTask } from '../src/app/learning/learning-types.js'

const BASE = 'sha256:base'
const CANDIDATE = 'sha256:candidate'

function task(id: string, family = 'held-out'): LearningTask {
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

async function measure(count: number, baseIds: readonly string[], candidateIds: readonly string[]) {
  const tasks = Array.from({ length: count }, (_, index) => task(`t-${index}`))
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
    replayer: scripted({
      [BASE]: new Set(baseIds),
      [CANDIDATE]: new Set(candidateIds),
    }),
  })
  const [result] = output.results
  assert(result !== undefined)
  return { result, selected: output.selected }
}

test('a kept candidate whose paired-gain interval includes 0 is refused', async () => {
  // The baseline passes 10 of 20, so the skill eval can keep the unit. The candidate gains one task.
  const base = Array.from({ length: 10 }, (_, index) => `t-${index}`)
  const { result, selected } = await measure(20, base, [...base, 't-10'])
  // The skill eval calls one gained task of twenty inconclusive. The gate refuses on its own interval.
  assert.equal(result.decision, 'inconclusive', result.reason)
  assert.equal(result.gate.promotable, false, result.gate.reason)
  assert.match(result.gate.reason, /McNemar veto p=1\.000/u)
  assert.match(result.gate.reason, /interval \[-0\.119, \+0\.236\]/u)
  assert.equal(selected, null)
})

test('learn.1 shape stays promotable and the gate names the interval above 0', async () => {
  // 39 paired tasks: 21 both pass, 8 both fail, 9 only the candidate, 1 only the base.
  const both = Array.from({ length: 21 }, (_, index) => `t-${index}`)
  const lost = ['t-21']
  const gained = Array.from({ length: 9 }, (_, index) => `t-${30 + index}`)
  const base = [...both, ...lost]
  const candidate = [...both, ...gained]
  const { result, selected } = await measure(39, base, candidate)
  assert.equal(result.decision, 'keep', result.reason)
  assert.equal(result.gate.promotable, true, result.gate.reason)
  assert.match(result.gate.reason, /interval \[\+0\.056, \+0\.365\]/u)
  assert.equal(selected, 'instruction-block-invented')
})

test('learn.2 compression is refused: 1 gained and 2 lost of 6', async () => {
  // Six families of one task, the shape that promoted the removal of AGENTS.md:36.
  // Base passes four. The removal passes three: two of those losses and one gain.
  const tasks = Array.from({ length: 6 }, (_, index) => task(`t-${index}`, `family-${index}`))
  const profile: AgentProfile = { name: 'invented-profile' }
  const removal: LearningCandidate = {
    id: 'removal-invented',
    kind: 'removal',
    name: 'AGENTS.md:36',
    summary: 'An invented removal',
    evidence: [],
    unitText: 'The invented block the removal takes out.',
    unitDigest: 'sha256:unit',
    profile: { name: 'invented-profile', description: 'without the block' },
    profileDigest: CANDIDATE,
    loadedTokens: 80,
    changes: null,
  }
  const output = await measureCandidates({
    host: undefined as never,
    base: profile,
    baseDigest: BASE,
    baseLoadedTokens: 100,
    candidates: [removal],
    tasks,
    replayRoot: '/nonexistent',
    timeoutMs: 1_000,
    seed: 1,
    concurrency: 1,
    replayer: scripted({
      [BASE]: new Set(['t-0', 't-1', 't-2', 't-3']),
      [CANDIDATE]: new Set(['t-0', 't-1', 't-5']),
    }),
  })
  const [result] = output.results
  assert(result !== undefined)
  assert.equal(result.gate.promotable, false, result.gate.reason)
  assert.match(result.gate.reason, /family check not applicable/u)
  assert.match(result.gate.reason, /margin -0\.314/u)
  assert.match(result.gate.reason, /interval \[-0\.630, \+0\.398\]/u)
  assert.doesNotMatch(result.gate.reason, /no family falls/u)
  assert.equal(output.selected, null)
})

test('learn.1 compression shape stays promotable above the margin', async () => {
  // 39 paired tasks in one family: 21 both pass, 8 both fail, 9 only the removal, 1 only the base.
  const both = Array.from({ length: 21 }, (_, index) => `t-${index}`)
  const lost = ['t-21']
  const gained = Array.from({ length: 9 }, (_, index) => `t-${30 + index}`)
  const tasks = Array.from({ length: 39 }, (_, index) => task(`t-${index}`))
  const profile: AgentProfile = { name: 'invented-profile' }
  const removal: LearningCandidate = {
    id: 'removal-invented',
    kind: 'removal',
    name: 'AGENTS.md:36',
    summary: 'An invented removal',
    evidence: [],
    unitText: 'The invented block the removal takes out.',
    unitDigest: 'sha256:unit',
    profile: { name: 'invented-profile', description: 'without the block' },
    profileDigest: CANDIDATE,
    loadedTokens: 80,
    changes: null,
  }
  const output = await measureCandidates({
    host: undefined as never,
    base: profile,
    baseDigest: BASE,
    baseLoadedTokens: 100,
    candidates: [removal],
    tasks,
    replayRoot: '/nonexistent',
    timeoutMs: 1_000,
    seed: 1,
    concurrency: 1,
    replayer: scripted({
      [BASE]: new Set([...both, ...lost]),
      [CANDIDATE]: new Set([...both, ...gained]),
    }),
  })
  const [result] = output.results
  assert(result !== undefined)
  assert.equal(result.gate.promotable, true, result.gate.reason)
  assert.match(result.gate.reason, /no family falls/u)
  assert.match(result.gate.reason, /interval \[\+0\.056, \+0\.365\]/u)
  assert.equal(output.selected, 'removal-invented')
})

test('a measure below the paired minimum names the n it needs', async () => {
  // Five pairs, three of them passes on both arms. The baseline is not saturated,
  // so both arms replay, and five is still below the decision's minimum.
  const base = ['t-0', 't-1', 't-2']
  const { result, selected } = await measure(5, base, base)
  assert.equal(result.gate.promotable, false, result.gate.reason)
  assert.match(result.gate.reason, /5 paired tasks is below 6 required/u)
  assert.equal(selected, null)
})
