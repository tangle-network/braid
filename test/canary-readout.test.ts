/**
 * The canary readout calls agent-eval's decideRandomizedCanary. Two sealed
 * assignments are a complete cohort and still below the 40-cluster minimum, so
 * the decision refuses and leaves the interval empty.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { hashCanonical } from '@tangle-network/agent-eval/ledger-core'
import { canaryDigest } from '../src/app/canary/canary-ledger.js'
import {
  armFor,
  assignTask,
  type CanaryProtocolInput,
  readCanaryConfig,
  sealCanary,
} from '../src/app/canary/canary-protocol.js'
import { type CanaryCheckedOutcome, readCanaryDecision } from '../src/app/canary/canary-readout.js'

const HOUR = 3_600_000

function outcome(
  assignmentId: string,
  rule: {
    readonly controlProfileDigest: string
    readonly candidateProfileDigest: string
    readonly servedCodeRevisionDigest: string
    readonly outcomeCheckerDigest: string
  },
  arm: 'control' | 'candidate',
): CanaryCheckedOutcome {
  return {
    assignmentId,
    checkedOutcome: 1,
    outcomeSourceId: `checked:${assignmentId}`,
    billedCostUsd: 0,
    billingSourceId: `bill:${assignmentId}`,
    traceSourceId: `trace:${assignmentId}`,
    noExecutionSourceId: null,
    servedProfileDigest:
      arm === 'control' ? rule.controlProfileDigest : rule.candidateProfileDigest,
    servedCodeRevisionDigest: rule.servedCodeRevisionDigest,
    outcomeCheckerDigest: rule.outcomeCheckerDigest,
    turns: 1,
  }
}

test('a two-assignment canary is refused by decideRandomizedCanary, with no interval', async () => {
  const root = mkdtempSync(join(tmpdir(), 'canary-readout-'))
  const packs = join(root, 'packs')
  const text = 'Name the receipt before merging.\n'
  mkdirSync(packs)
  writeFileSync(join(packs, 'tidy.md'), text)
  writeFileSync(
    join(packs, 'manifest.json'),
    JSON.stringify({ skills: { tidy: { file: 'tidy.md', digest: canaryDigest(text) } } }),
  )
  const seed = Buffer.alloc(32, 7)
  writeFileSync(join(root, 'seed'), seed, { mode: 0o600 })
  const ledger = join(root, 'ledger.jsonl')
  const configPath = join(root, 'config.json')
  writeFileSync(configPath, JSON.stringify({ ledger, seed: join(root, 'seed'), packs }))
  const cutoff = new Date(Date.now() + 24 * HOUR).toISOString()
  const protocol: CanaryProtocolInput = {
    experimentId: 'fixture-canary',
    question: 'Does the pack raise checked success?',
    eligibility: { unit: 'a task brief', repositoryCap: 2 },
    served: { braidVersion: '0.0.0-fixture', braidCommit: 'a'.repeat(40) },
    outcome: { checkerDigest: `sha256:${'c'.repeat(64)}` },
    readoutAt: new Date(Date.parse(cutoff) + 2 * HOUR).toISOString(),
    analysis: {
      populationId: 'fixture-briefs',
      randomizationSourceId: 'fixture-ledger',
      assignmentLedgerAuthorityId: 'fixture-remote',
      confirmatoryFamilyId: 'fixture-family',
      confirmatoryFamilySize: 1,
      confirmatoryIndex: 1,
      familyReservationSourceId: 'fixture-family-slot',
      stoppingRule: 'fixed-time',
      analysisCutoff: cutoff,
      outcomeMaturityMs: HOUR,
      minimumLift: 0,
      minimumClusters: 40,
    },
  }
  const config = readCanaryConfig(configPath)
  await sealCanary(config, protocol)
  const first = JSON.parse(readFileSync(ledger, 'utf8').split('\n')[0] as string) as {
    digest: string
  }
  const { digest: chainDigest, ...material } = first
  assert.equal(chainDigest, hashCanonical(material))
  const tasks: Record<'control' | 'candidate', string | null> = { control: null, candidate: null }
  for (let index = 0; index < 40; index++) {
    const taskId = `task-${index}`
    const arm = armFor(seed, 'fixture-canary', taskId)
    if (tasks[arm] === null) tasks[arm] = taskId
  }
  const control = tasks.control
  const candidate = tasks.candidate
  assert.ok(control !== null && candidate !== null)
  const controlResult = assignTask(config, {
    taskId: control,
    skill: 'tidy',
    repository: 'example/one',
  })
  const candidateResult = assignTask(config, {
    taskId: candidate,
    skill: 'tidy',
    repository: 'example/two',
  })
  assert.equal(controlResult.arm, 'control')
  assert.equal(candidateResult.arm, 'candidate')
  const stored = JSON.parse(readFileSync(ledger, 'utf8').split('\n')[0] as string) as {
    protocol: { rule: Parameters<typeof outcome>[1] }
  }
  const witnessAt = Date.parse(cutoff)
  assert.ok(controlResult.assignmentId !== null && candidateResult.assignmentId !== null)
  const outcomes = [
    outcome(controlResult.assignmentId, stored.protocol.rule, 'control'),
    outcome(candidateResult.assignmentId, stored.protocol.rule, 'candidate'),
  ]
  const witness = {
    assignmentLedgerSourceId: 'ledger:fixture',
    outcomeLedgerSourceId: 'outcomes:fixture',
    billingLedgerSourceId: 'billing:fixture',
    attestationSourceId: 'attestation:fixture',
    closedAt: new Date(witnessAt + 1_000).toISOString(),
    attestedAt: new Date(witnessAt + HOUR + 1_000).toISOString(),
    familySlotReservedBeforeTraffic: true,
  }
  const decision = readCanaryDecision(config, outcomes, witness)
  assert.throws(
    () =>
      readCanaryDecision(config, outcomes, { ...witness, familySlotReservedBeforeTraffic: false }),
    /family slot/u,
  )
  assert.equal(decision.method, 'cluster-robust-t')
  assert.equal(decision.assignments, 2)
  assert.equal(decision.clusters, 2)
  assert.equal(decision.refusal, 'insufficient-clusters')
  assert.equal(decision.nominal95Interval, null)
  assert.equal(decision.successCriterionMet, false)
})
