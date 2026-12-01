import type { SkillEvalReport } from '@tangle-network/agent-eval'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { type ReplayHost, type TaskReplay, replayTask } from './learning-replay.js'
import type {
  ArmSummary,
  CandidateMeasurement,
  FamilyPass,
  LearningCandidate,
  LearningTask,
} from './learning-types.js'

export const ADDITION_RULE =
  'Addition: promote only when the skill eval keeps the unit and no family falls: ' +
  'over the tasks of a family both profiles finished, the candidate may fail at most one more ' +
  'the active profile passed than it passes the active profile failed.' +
  ' The paired gain, the candidate pass rate minus the active pass rate on tasks both finished, ' +
  'must have a 95% Wald interval whose lower bound is above 0.'
export const COMPRESSION_RULE =
  'Compression: promote only when no family falls (as for an addition) at equal or fewer loaded tokens, ' +
  'and the skill eval does not keep what was removed. The paired-gain interval lower bound must be above ' +
  'the non-inferiority margin. A compression may tie when that bound is above the margin.'

/**
 * The noise rule a family is judged by. Each task replays once under each
 * profile, so one task can flip on run noise alone; the gate has, per family,
 * the paired outcomes of the tasks both profiles finished. A family falls when
 * the candidate fails at least this many more of them that the active profile
 * passed than it passes of those the active profile failed: the smallest fall
 * one flipped replay cannot make. A significance test cannot fire at the
 * family sizes measures have (three to ten tasks): a sign test calls even
 * 3 of 3 falling to 0 of 3 p = 0.125.
 */
export const FAMILY_FALL_TASKS = 2

/** One family's paired outcomes: the tasks both profiles finished, and which way they moved. */
export interface FamilyChange {
  readonly family: string
  /** Tasks of the family both profiles finished. */
  readonly paired: number
  readonly basePassed: number
  readonly candidatePassed: number
  /** Passed under the active profile and failed under the candidate. */
  readonly lost: number
  /** Failed under the active profile and passed under the candidate. */
  readonly gained: number
}

/** Each family's paired outcomes between the active profile and a candidate. */
export function familyChanges(
  tasks: readonly LearningTask[],
  replays: ReadonlyMap<string, TaskReplay>,
  baseDigest: string,
  candidateDigest: string,
): FamilyChange[] {
  const byFamily = new Map<
    string,
    { paired: number; base: number; candidate: number; lost: number; gained: number }
  >()
  for (const task of tasks) {
    const before = replays.get(`${baseDigest}:${task.id}`)?.pass
    const after = replays.get(`${candidateDigest}:${task.id}`)?.pass
    if (typeof before !== 'boolean' || typeof after !== 'boolean') continue
    const family = byFamily.get(task.family) ?? {
      paired: 0,
      base: 0,
      candidate: 0,
      lost: 0,
      gained: 0,
    }
    family.paired++
    if (before) family.base++
    if (after) family.candidate++
    if (before && !after) family.lost++
    if (!before && after) family.gained++
    byFamily.set(task.family, family)
  }
  return [...byFamily.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([family, value]) => ({
      family,
      paired: value.paired,
      basePassed: value.base,
      candidatePassed: value.candidate,
      lost: value.lost,
      gained: value.gained,
    }))
}

function fallen(changes: readonly FamilyChange[]): FamilyChange[] {
  return changes.filter((change) => change.lost - change.gained >= FAMILY_FALL_TASKS)
}

/**
 * Exact two-sided McNemar p and the 95% Wald interval of the paired pass-rate
 * difference. z is 1.96, the rounding that produced learn.1's published
 * interval of +0.205 [+0.060, +0.350] on 9 gained and 1 lost of 39.
 * One flipped replay cannot put that lower bound above 0 at the sizes a
 * measure holds out.
 */
const WALD_Z = 1.96

/**
 * Non-inferiority margin for a compression. One flipped replay is noise, and the
 * Wald interval of a tie is widest when every pair is discordant and the flips
 * split evenly: half-width z/sqrt(n). At the 39 paired tasks of the measure that
 * published learn.1's interval, that half-width is z/sqrt(39) = 0.31385, which
 * this gate states at its 3-decimal rounding, 0.314. A compression promotes only
 * when its lower bound is above -0.314. A rate above the margin whose interval
 * is not names the paired count that rate would need; a rate already below the
 * margin cannot be cleared by a larger measure.
 */
const NONINFERIORITY_REFERENCE = 39
export const NONINFERIORITY_MARGIN = -Number(
  (WALD_Z / Math.sqrt(NONINFERIORITY_REFERENCE)).toFixed(3),
)

export interface PairedGain {
  readonly paired: number
  readonly gained: number
  readonly lost: number
  readonly difference: number
  readonly p: number
  readonly low: number
  readonly high: number
}

export function pairedGain(changes: readonly FamilyChange[]): PairedGain {
  let paired = 0
  let gained = 0
  let lost = 0
  for (const change of changes) {
    paired += change.paired
    gained += change.gained
    lost += change.lost
  }
  const difference = paired === 0 ? 0 : (gained - lost) / paired
  const discordant = gained + lost
  const shift = gained - lost
  const variance = paired === 0 ? 0 : (discordant - (shift * shift) / paired) / (paired * paired)
  const margin = WALD_Z * Math.sqrt(Math.max(0, variance))
  return {
    paired,
    gained,
    lost,
    difference,
    p: mcnemarP(gained, lost),
    low: difference - margin,
    high: difference + margin,
  }
}

function mcnemarP(gained: number, lost: number): number {
  const discordant = gained + lost
  if (discordant === 0) return 1
  const smaller = Math.min(gained, lost)
  let term = 1
  for (let bit = 0; bit < discordant; bit++) term /= 2
  let tail = term
  for (let count = 0; count < smaller; count++) {
    term = (term * (discordant - count)) / (count + 1)
    tail += term
  }
  return Math.min(1, 2 * tail)
}

function signed(value: number): string {
  const text = Math.abs(value).toFixed(3)
  return `${value < 0 && text !== '0.000' ? '-' : '+'}${text}`
}

function gainText(gain: PairedGain): string {
  const interval = `[${signed(gain.low)}, ${signed(gain.high)}]`
  const counts = `${gain.gained} gained, ${gain.lost} lost of ${gain.paired}`
  return (
    `paired gain ${signed(gain.difference)} interval ${interval} ` +
    `(McNemar p=${gain.p.toFixed(3)}; ${counts})`
  )
}

function described(change: FamilyChange): string {
  return `${change.family} ${change.basePassed}/${change.paired} to ${change.candidatePassed}/${change.paired} (${change.lost} lost, ${change.gained} gained)`
}

function displayed(value: number): number {
  return Number(value.toFixed(3))
}

function aboveMargin(low: number): boolean {
  return displayed(low) > displayed(NONINFERIORITY_MARGIN)
}

/** Paired tasks a rate above the margin needs before its lower bound clears it. Null when no larger n can. */
function pairedTasksToClear(gain: PairedGain): number | null {
  const margin = displayed(NONINFERIORITY_MARGIN)
  if (gain.difference <= margin || gain.paired === 0) return null
  const discordantRate = (gain.gained + gain.lost) / gain.paired
  const variance = discordantRate - gain.difference * gain.difference
  if (variance <= 0) return null
  const gap = gain.difference - margin
  return Math.ceil((WALD_Z * WALD_Z * variance) / (gap * gap) - 1e-9)
}

function familyReport(changes: readonly FamilyChange[]): {
  readonly falls: FamilyChange[]
  readonly text: string
} {
  const applicable = changes.filter((change) => change.paired >= FAMILY_FALL_TASKS)
  const falls = fallen(applicable)
  if (applicable.length === 0) {
    const largest = changes.reduce((size, change) => Math.max(size, change.paired), 0)
    const noun = largest === 1 ? 'task' : 'tasks'
    return {
      falls,
      text:
        `family check not applicable (a family falls at ${FAMILY_FALL_TASKS} net losses; ` +
        `largest family has ${largest} paired ${noun})`,
    }
  }
  const held = `no family falls (${applicable.map(described).join('; ')})`
  const skipped = changes.filter((change) => change.paired < FAMILY_FALL_TASKS)
  if (skipped.length === 0) return { falls, text: held }
  return {
    falls,
    text: `${held}; family check not applicable for ${skipped.map((change) => change.family).join(', ')}`,
  }
}

export interface MeasureInput {
  readonly host: ReplayHost
  readonly base: AgentProfile
  readonly baseDigest: string
  readonly baseLoadedTokens: number
  readonly candidates: readonly LearningCandidate[]
  readonly tasks: readonly LearningTask[]
  readonly replayRoot: string
  readonly timeoutMs: number
  readonly seed: number
  readonly concurrency: number
  readonly onProgress?: (text: string) => void
  /** Replays shared with other measurements in the same round, keyed by profile digest and task. */
  readonly replayer?: Replayer
}

export interface MeasureOutput {
  readonly results: CandidateMeasurement[]
  readonly selected: string | null
  readonly replays: Map<string, TaskReplay>
}

const VERDICT = /^check (passed|failed)\n/u

function familiesOf(tasks: readonly LearningTask[], results: readonly TaskReplay[]): FamilyPass[] {
  const names = [...new Set(tasks.map((task) => task.family))].sort()
  return names.map((family) => {
    const known = results.filter((result) => result.family === family && result.pass !== null)
    const passed = known.filter((result) => result.pass === true).length
    return {
      family,
      passed,
      known: known.length,
      rate: known.length === 0 ? null : passed / known.length,
    }
  })
}

export function armSummary(
  profileDigest: string,
  loadedTokens: number,
  tasks: readonly LearningTask[],
  replays: ReadonlyMap<string, TaskReplay>,
): ArmSummary {
  const results = tasks.flatMap((task) => {
    const result = replays.get(`${profileDigest}:${task.id}`)
    return result === undefined ? [] : [result]
  })
  const families = familiesOf(tasks, results)
  const measured = families.filter((family) => family.rate !== null)
  const worstFamily =
    measured.length === 0
      ? null
      : measured.reduce((worst, family) =>
          (family.rate as number) < (worst.rate as number) ? family : worst,
        )
  let costUsd: number | null = results.length === 0 ? null : 0
  for (const result of results)
    costUsd =
      costUsd === null || result.trace.costUsd === null ? null : costUsd + result.trace.costUsd
  return {
    profileDigest,
    loadedTokens,
    passed: results.filter((result) => result.pass === true).length,
    known: results.filter((result) => result.pass !== null).length,
    errored: results.filter((result) => result.pass === null).length,
    worstFamily,
    families,
    costUsd,
  }
}

/** The promotion gate: the skill eval's decision, then every shared family's paired outcomes at the candidate's cost. */
export function promotionGate(
  candidate: LearningCandidate,
  report: Pick<SkillEvalReport, 'decision'>,
  base: ArmSummary,
  measured: ArmSummary,
  tasks: number,
  changes: readonly FamilyChange[],
): CandidateMeasurement['gate'] {
  const compression = candidate.kind === 'removal' || measured.loadedTokens <= base.loadedTokens
  const rule = compression ? COMPRESSION_RULE : ADDITION_RULE
  const refuse = (reason: string) => ({ promotable: false, rule, reason })
  if (measured.known < tasks)
    return refuse(`${tasks - measured.known} of ${tasks} candidate replays have no check result`)
  if (changes.length === 0) return refuse('no family has a task both profiles finished')
  const family = familyReport(changes)
  const fallWord =
    family.falls.length === 1 ? 'a family falls' : `${family.falls.length} families fall`
  const fell = `${fallWord}: ${family.falls.map(described).join('; ')}`
  const gain = pairedGain(changes)
  const shown = gainText(gain)
  const clears = signed(gain.low).startsWith('+') && signed(gain.low) !== '+0.000'
  const margin = signed(NONINFERIORITY_MARGIN)
  if (compression) {
    if (candidate.kind === 'removal' && report.decision === 'keep')
      return refuse(`the skill eval keeps ${candidate.name}: removing it loses answers`)
    if (candidate.kind !== 'removal' && report.decision === 'cut')
      return refuse('the skill eval cuts the unit')
    if (family.falls.length > 0) return refuse(fell)
    if (!aboveMargin(gain.low)) {
      const needed = pairedTasksToClear(gain)
      const short =
        needed === null
          ? `the paired gain ${signed(gain.difference)} is below margin ${margin}; a larger measure cannot clear it`
          : `${shown} is not above margin ${margin}; this rate needs ${needed} paired tasks`
      return refuse(`${family.text}; ${short}`)
    }
    return {
      promotable: true,
      rule,
      reason: `${family.text} at ${measured.loadedTokens} loaded tokens against ${base.loadedTokens}; ${shown}`,
    }
  }
  if (family.falls.length > 0) return refuse(fell)
  if (!clears) return refuse(shown)
  if (report.decision !== 'keep') return refuse(`the skill eval is ${report.decision}; ${shown}`)
  return {
    promotable: true,
    rule,
    reason: `kept by the skill eval; ${family.text}; ${measured.loadedTokens - base.loadedTokens} more loaded tokens; ${shown}`,
  }
}

export async function mapLimit<T>(
  items: readonly T[],
  limit: number,
  each: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++] as T
        await each(item)
      }
    }),
  )
}

export interface Replayer {
  readonly replays: Map<string, TaskReplay>
  replay(profile: AgentProfile, digest: string, task: LearningTask): Promise<TaskReplay>
}

/** Replays each profile on each task at most once, however many measurements ask for it. */
export function createReplayer(
  input: Pick<MeasureInput, 'host' | 'replayRoot' | 'timeoutMs' | 'onProgress'>,
): Replayer {
  const replays = new Map<string, TaskReplay>()
  const pending = new Map<string, Promise<TaskReplay>>()
  return {
    replays,
    replay(profile, digest, task) {
      const key = `${digest}:${task.id}`
      let result = pending.get(key)
      if (result === undefined) {
        result = replayTask({
          host: input.host,
          profile,
          task,
          replayRoot: input.replayRoot,
          timeoutMs: input.timeoutMs,
        }).then((value) => {
          replays.set(key, value)
          input.onProgress?.(
            `Replayed ${task.id} under ${digest.slice(7, 19)}: ${value.pass === null ? `no result (${value.error})` : value.pass ? 'passed' : 'failed'}`,
          )
          return value
        })
        pending.set(key, result)
      }
      return result
    },
  }
}

/**
 * Measure every candidate against the base profile on the held-out tasks with
 * agent-eval's skill eval. The base replays once per task and is shared by every
 * candidate. Each replay's check decides pass or fail; the blind judge prefers a
 * passing answer to a failing one and otherwise calls a tie.
 */
export async function measureCandidates(input: MeasureInput): Promise<MeasureOutput> {
  const { runSkillEval } = await import('@tangle-network/agent-eval')
  const replayer = input.replayer ?? createReplayer(input)
  const { replays } = replayer
  const replay = replayer.replay

  input.onProgress?.(`Replaying ${input.tasks.length} tasks under the active profile`)
  await mapLimit(input.tasks, input.concurrency, async (task) => {
    await replay(input.base, input.baseDigest, task)
  })
  const base = armSummary(input.baseDigest, input.baseLoadedTokens, input.tasks, replays)

  const results: CandidateMeasurement[] = []
  for (const candidate of input.candidates) {
    input.onProgress?.(`Measuring ${candidate.kind} ${candidate.name}`)
    const removal = candidate.kind === 'removal'
    const withArm = removal
      ? { profile: input.base, digest: input.baseDigest }
      : { profile: candidate.profile, digest: candidate.profileDigest }
    const withoutArm = removal
      ? { profile: candidate.profile, digest: candidate.profileDigest }
      : { profile: input.base, digest: input.baseDigest }
    const report = await runSkillEval({
      unit: { name: candidate.name, text: candidate.unitText },
      cases: input.tasks,
      seed: input.seed,
      concurrency: input.concurrency,
      run: async (task, arm) => {
        const chosen = arm.arm === 'with' ? withArm : withoutArm
        const result = await replay(chosen.profile, chosen.digest, task)
        if (result.pass === null) throw new Error(result.error ?? 'the replay has no result')
        return {
          answer: `check ${result.pass ? 'passed' : 'failed'}\n${result.answer}`,
          pass: result.pass,
          trace: result.trace,
        }
      },
      judge: async ({ first, second }) => {
        const left = VERDICT.exec(first)?.[1]
        const right = VERDICT.exec(second)?.[1]
        if (left === right) return 'tie'
        return left === 'passed' ? 'first' : 'second'
      },
    })
    const measured = armSummary(
      candidate.profileDigest,
      candidate.loadedTokens,
      input.tasks,
      replays,
    )
    const comparison = report.comparisons.find((item) => item.against === 'without')
    results.push({
      candidateId: candidate.id,
      kind: candidate.kind,
      name: candidate.name,
      decision: report.decision,
      reason: report.reason,
      headroom: `${report.headroom.verdict}: the arm without the unit passes ${report.headroom.passed} of ${report.headroom.passed + report.headroom.failed} known`,
      wins: comparison?.preference.wins ?? 0,
      losses: comparison?.preference.losses ?? 0,
      ties: comparison?.preference.ties ?? 0,
      notJudged: comparison?.preference.notJudged ?? 0,
      base,
      candidate: measured,
      gate: promotionGate(
        candidate,
        report,
        base,
        measured,
        input.tasks.length,
        familyChanges(input.tasks, replays, input.baseDigest, candidate.profileDigest),
      ),
      failures: report.failures.map(
        (failure) =>
          `${failure.caseId} ${'run' in failure.step ? `run ${failure.step.run}` : `judge ${failure.step.judge}`}: ${failure.error}`,
      ),
    })
  }
  const promotable = results
    .filter((result) => result.gate.promotable)
    .sort(
      (left, right) =>
        (right.candidate.worstFamily?.rate ?? 0) - (left.candidate.worstFamily?.rate ?? 0) ||
        left.candidate.loadedTokens - right.candidate.loadedTokens,
    )
  return { results, selected: promotable[0]?.candidateId ?? null, replays }
}
