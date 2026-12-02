/**
 * The canary readout. The sealed ledger supplies the assignments and the
 * registered rule. The checker's file supplies each assignment's outcome.
 * The interval, the refusal and the success criterion are agent-eval's
 * `decideRandomizedCanary`; this module does not estimate them.
 */

import {
  type CanaryCohortReceipt,
  type CanaryObservation,
  type RandomizedCanaryDecision,
  type RandomizedCanaryRule,
  decideRandomizedCanary,
  randomizedCanaryObservationDigest,
  randomizedCanaryRosterDigest,
  sealRandomizedCanaryRule,
} from '@tangle-network/agent-eval/experiment'
import { AppError } from '../errors.js'
import { type AssignmentEntry, type LedgerEntry, readLedger } from './canary-ledger.js'
import {
  type CanaryConfig,
  armFor,
  readCanarySeed,
} from './canary-protocol.js'

/** One assignment's checked outcome, as the checker named in the protocol recorded it. */
export interface CanaryCheckedOutcome {
  readonly assignmentId: string
  readonly checkedOutcome: 0 | 1 | null
  readonly outcomeSourceId: string | null
  readonly billedCostUsd: number | null
  readonly billingSourceId: string | null
  readonly billingBasis?: 'measured' | 'subscription'
  readonly traceSourceId: string | null
  readonly noExecutionSourceId: string | null
  readonly servedProfileDigest: string | null
  readonly servedCodeRevisionDigest: string | null
  readonly outcomeCheckerDigest: string | null
  readonly turns: number | null
}

/** Facts the ledger does not hold: where the checker closed, and the family-slot witness. */
export interface CanaryReadoutWitness {
  readonly assignmentLedgerSourceId: string
  readonly outcomeLedgerSourceId: string
  readonly billingLedgerSourceId: string
  readonly attestationSourceId: string
  readonly closedAt: string
  readonly attestedAt: string
  readonly familySlotReservedBeforeTraffic: boolean
}

interface Eligibility {
  readonly skills: Readonly<Record<string, string>>
  readonly repositoryCap: number
}

function ruleOf(entries: readonly LedgerEntry[]): RandomizedCanaryRule {
  const first = entries[0]
  if (first === undefined || first.kind !== 'protocol')
    throw new AppError('CANARY_NOT_SEALED', 'The ledger holds no sealed protocol')
  const rule = (first.protocol as { rule?: RandomizedCanaryRule }).rule
  if (rule === undefined)
    throw new AppError('CANARY_NOT_SEALED', 'The protocol holds no analysis rule')
  const sealed = sealRandomizedCanaryRule(rule)
  if (sealed.digest !== first.protocolDigest)
    throw new AppError('CANARY_RULE_CHANGED', 'The stored analysis rule does not match its seal')
  return sealed.rule
}

function atOrBeforeCutoff(entry: AssignmentEntry, cutoff: string): boolean {
  return Date.parse(entry.at) <= Date.parse(cutoff)
}

/** Assignments the registered cutoff still includes, in ledger order. */
function cohortAssignments(
  entries: readonly LedgerEntry[],
  cutoff: string,
): AssignmentEntry[] {
  return entries.filter(
    (entry): entry is AssignmentEntry =>
      entry.kind === 'assignment' && atOrBeforeCutoff(entry, cutoff),
  )
}

function outcomeById(outcomes: readonly CanaryCheckedOutcome[]): Map<string, CanaryCheckedOutcome> {
  const byId = new Map<string, CanaryCheckedOutcome>()
  for (const outcome of outcomes) {
    if (byId.has(outcome.assignmentId))
      throw new AppError('CANARY_OUTCOME_DUPLICATE', `Two outcomes name ${outcome.assignmentId}`)
    byId.set(outcome.assignmentId, outcome)
  }
  return byId
}

function rowFor(entry: AssignmentEntry, outcome: CanaryCheckedOutcome): CanaryObservation {
  return {
    assignmentId: entry.assignmentId,
    assignmentSourceId: entry.digest,
    clusterId: entry.repository,
    arm: entry.arm,
    checkedOutcome: outcome.checkedOutcome,
    outcomeSourceId: outcome.outcomeSourceId,
    billedCostUsd: outcome.billedCostUsd,
    billingSourceId: outcome.billingSourceId,
    ...(outcome.billingBasis === undefined ? {} : { billingBasis: outcome.billingBasis }),
    traceSourceId: outcome.traceSourceId,
    noExecutionSourceId: outcome.noExecutionSourceId,
    servedProfileDigest: outcome.servedProfileDigest,
    servedCodeRevisionDigest: outcome.servedCodeRevisionDigest,
    outcomeCheckerDigest: outcome.outcomeCheckerDigest,
    turns: outcome.turns,
  }
}

function rowsFromLedger(
  assignments: readonly AssignmentEntry[],
  outcomes: readonly CanaryCheckedOutcome[],
): CanaryObservation[] {
  const byId = outcomeById(outcomes)
  const known = new Set(assignments.map((entry) => entry.assignmentId))
  for (const id of byId.keys())
    if (!known.has(id))
      throw new AppError('CANARY_OUTCOME_UNKNOWN', `${id} is not an assignment in the cohort`)
  return assignments.map((entry) => {
    const outcome = byId.get(entry.assignmentId)
    if (outcome === undefined)
      throw new AppError('CANARY_OUTCOME_MISSING', `${entry.assignmentId} has no checked outcome`)
    return rowFor(entry, outcome)
  })
}

/** Why the ledger itself cannot attest the cohort; null when its own checks hold. */
function ledgerRefusal(
  entries: readonly LedgerEntry[],
  assignments: readonly AssignmentEntry[],
  eligibility: Eligibility,
  seed: Buffer,
  experimentId: string,
): string | null {
  const protocol = entries[0]
  if (protocol === undefined) return 'the ledger holds no protocol'
  const opened = Date.parse(protocol.at)
  if (assignments.some((entry) => Date.parse(entry.at) <= opened))
    return 'an assignment is not after the seal'
  for (const entry of assignments) {
    if (armFor(seed, experimentId, entry.taskId) !== entry.arm)
      return `${entry.assignmentId} is not the arm the seed assigns`
    if (eligibility.skills[entry.skill] === undefined)
      return `${entry.assignmentId} names a skill the seal does not pack`
  }
  const perRepository = new Map<string, number>()
  for (const entry of assignments)
    perRepository.set(entry.repository, (perRepository.get(entry.repository) ?? 0) + 1)
  for (const [repository, count] of perRepository)
    if (count > eligibility.repositoryCap)
      return `${repository} holds ${count} assignments, above the cap ${eligibility.repositoryCap}`
  return null
}

function cohortReceipt(
  sealedDigest: string,
  rows: readonly CanaryObservation[],
  tip: string,
  rule: RandomizedCanaryRule,
  witness: CanaryReadoutWitness,
): CanaryCohortReceipt {
  const frozen = new Date(Date.parse(rule.analysisCutoff) + rule.outcomeMaturityMs).toISOString()
  return {
    protocolDigest: sealedDigest,
    assignmentRosterDigest: randomizedCanaryRosterDigest(rows),
    assignmentCount: rows.length,
    assignmentLedgerSourceId: witness.assignmentLedgerSourceId,
    assignmentLedgerTipDigest: tip,
    outcomeLedgerSourceId: witness.outcomeLedgerSourceId,
    billingLedgerSourceId: witness.billingLedgerSourceId,
    observationSnapshotDigest: randomizedCanaryObservationDigest(rows),
    observationFrozenAt: frozen,
    authorityId: rule.assignmentLedgerAuthorityId,
    attestationSourceId: witness.attestationSourceId,
    closedAt: witness.closedAt,
    attestedAt: witness.attestedAt,
  }
}

/**
 * Decide the sealed canary. The ledger fixes the roster and the rule. The
 * witness may say the family slot was reserved; it cannot move the freeze time
 * or an arm.
 */
export function readCanaryDecision(
  config: CanaryConfig,
  outcomes: readonly CanaryCheckedOutcome[],
  witness: CanaryReadoutWitness,
): RandomizedCanaryDecision {
  const entries = readLedger(config.ledger)
  const first = entries[0]
  if (first === undefined || first.kind !== 'protocol')
    throw new AppError('CANARY_NOT_SEALED', 'The ledger holds no sealed protocol')
  const rule = ruleOf(entries)
  const assignments = cohortAssignments(entries, rule.analysisCutoff)
  if (assignments.length === 0)
    throw new AppError('CANARY_NOTHING_TO_READ', 'No assignment was made at or before the cutoff')
  const rows = rowsFromLedger(assignments, outcomes)
  const eligibility = first.protocol.eligibility as Eligibility
  const refusal = ledgerRefusal(
    entries,
    assignments,
    eligibility,
    readCanarySeed(config.seed),
    first.experimentId,
  )
  const tip = entries.at(-1)?.digest
  if (tip === undefined)
    throw new AppError('CANARY_NOT_SEALED', 'The ledger holds no sealed protocol')
  const sealed = sealRandomizedCanaryRule(rule)
  const cohort = cohortReceipt(sealed.digest, rows, tip, rule, witness)
  return decideRandomizedCanary(sealed, cohort, rows, () =>
    refusal !== null
      ? { verified: false, reason: refusal }
      : witness.familySlotReservedBeforeTraffic
        ? {
            verified: true,
            authorityId: cohort.authorityId,
            protocolWitnessedBeforeTraffic: true,
            familySlotReservedBeforeTraffic: true,
            eligibilityAndDispositionVerified: true,
            randomizationVerified: true,
            rosterCompleteAtCutoff: true,
            outcomeAndBillingSnapshotFrozen: true,
            sourceJoinsVerified: true,
            armIsolationVerified: true,
          }
        : { verified: false, reason: 'the family slot was not reserved before traffic' },
  )
}
