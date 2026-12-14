import type { CostWording, UsageView } from './models.js'

/**
 * What every reader says beside an estimated cost. A runner signed in with a subscription
 * reports what its tokens would cost at list price; nobody is billed that amount.
 */
export const ESTIMATE_NOTE = 'estimate, not a bill; a subscription seat is not billed per token'
/** The same statement where a status row has room for a few words. */
export const ESTIMATE_NOTE_SHORT = 'not billed on a seat'
const FLOOR_NOTE = 'at least this much; part of the cost was not reported'

type CostFields = Pick<UsageView, 'costUsd' | 'estimatedCostUsd' | 'costStatus'>

/** The wording for one run's usage; undefined when the run cost nothing that is known. */
export function costWording(usage: CostFields | undefined): CostWording | undefined {
  return usage === undefined ? undefined : totalCostWording([usage])
}

/**
 * The wording for several runs counted together. One estimate makes the total an estimate; a
 * run with no amount, or with a floor, makes a reported total a floor.
 */
export function totalCostWording(usages: readonly CostFields[]): CostWording | undefined {
  let amount: number | undefined
  let estimated = false
  let partial = false
  for (const usage of usages) {
    const status = usage.costStatus ?? 'unknown'
    if (status === 'reported' && usage.costUsd !== undefined) {
      amount = (amount ?? 0) + usage.costUsd
    } else if (status === 'observed-floor' && usage.costUsd !== undefined) {
      amount = (amount ?? 0) + usage.costUsd
      partial = true
    } else if (status === 'estimated' && usage.estimatedCostUsd !== undefined) {
      amount = (amount ?? 0) + usage.estimatedCostUsd
      estimated = true
    } else {
      partial = true
    }
  }
  // Nothing spent is nothing to show; rpc still carries the zero and its status.
  if (amount === undefined || amount === 0) return undefined
  if (estimated) {
    return {
      label: `~${usd(amount)} est.`,
      note: partial ? `${ESTIMATE_NOTE}; part of the cost was not reported` : ESTIMATE_NOTE,
      shortNote: ESTIMATE_NOTE_SHORT,
    }
  }
  return partial ? { label: `≥${usd(amount)}`, note: FLOOR_NOTE } : { label: usd(amount) }
}

/** Cents for an amount a person budgets by; four places below one cent so it never reads $0.00. */
function usd(value: number): string {
  return `$${value.toFixed(value >= 0.01 ? 2 : 4)}`
}
