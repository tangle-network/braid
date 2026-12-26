/**
 * Records that can no longer change, with what was already worked out about them.
 *
 * One event changes a few records of a conversation that may hold thousands. Freezing each record
 * once it is reduced makes its validation and its digest facts that stay true, so an event costs
 * what it changed and not what the conversation has become.
 */
const settled = new WeakSet<object>()
const checked = new WeakMap<object, WeakSet<object>>()

/** Freezes a plain value and everything in it; parts that are already settled are not visited. */
export function settle<T>(value: T): T {
  if (value === null || typeof value !== 'object' || settled.has(value)) return value
  settled.add(value)
  for (const child of Object.values(value)) settle(child)
  Object.freeze(value)
  return value
}

export function isSettled(value: object): boolean {
  return settled.has(value)
}

/** Runs a check that throws on a bad value, once for each settled value and always for others. */
export function checkOnce<T extends object>(value: T, check: (value: T) => void): void {
  if (!settled.has(value)) {
    check(value)
    return
  }
  let passed = checked.get(check)
  if (passed === undefined) {
    passed = new WeakSet()
    checked.set(check, passed)
  }
  if (passed.has(value)) return
  check(value)
  passed.add(value)
}

/** The same for every record of a list, and for the list as a whole when it did not change. */
export function checkEachOnce<T extends object>(
  records: readonly T[],
  check: (record: T) => void,
): void {
  if (settled.has(records) && checked.get(check)?.has(records)) return
  for (const record of records) checkOnce(record, check)
  if (settled.has(records)) checked.get(check)?.add(records)
}
