import { canonicalDigest } from './canonical.js'
import type { Digest } from './ids.js'
import { isSettled } from './settled-records.js'
import type { BraidState } from './state.js'

const digests = new WeakMap<object, string>()

/**
 * Checks only product projections. Journal position and diagnostic counters
 * are deliberately excluded so incremental reduction and replay compare the
 * same durable graph even when they reached it through different batches.
 *
 * Every record in a list enters by its own digest, which is kept once the record is settled. The
 * result is a function of the content alone: whether a digest was kept never changes it.
 */
export function canonicalProjectionChecksum(state: BraidState): Digest {
  const {
    revision: _revision,
    sequence: _sequence,
    appliedEvents: _appliedEvents,
    projectionChecksum: _projectionChecksum,
    health: _health,
    ...projection
  } = state
  return canonicalDigest(withRecordDigests(projection))
}

/** The value with each object that sits in a list replaced by a list of its one digest. */
function withRecordDigests(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value))
    return value.map((child) =>
      child !== null && typeof child === 'object' ? [recordDigest(child)] : child,
    )
  const prototype = Object.getPrototypeOf(value)
  // Left as it is, so the canonical text refuses it as it always did.
  if (prototype !== Object.prototype && prototype !== null) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, withRecordDigests(child)]),
  )
}

function recordDigest(record: object): string {
  const known = digests.get(record)
  if (known !== undefined) return known
  const digest = canonicalDigest(withRecordDigests(record))
  if (isSettled(record)) digests.set(record, digest)
  return digest
}
