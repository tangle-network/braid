import { hashCanonical } from '@tangle-network/agent-eval/ledger-core'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { AppError } from '../errors.js'
import type { LearnerSettings, LearningCandidateKind } from './learning-types.js'

/**
 * How Braid learns, as settings on an AgentProfile. `/learn propose` and
 * `/learn measure` read them, and every ledger names them.
 */
export const LEARNER_PROFILE_NAME = 'braid-learner'
const EXTENSION = 'braid'

/** Every candidate kind, in the order a proposal lists them. */
export const CANDIDATE_KINDS: readonly LearningCandidateKind[] = [
  'skill',
  'workflow',
  'instructions',
  'removal',
  'subagent',
  'instruction-block',
]

export const DEFAULT_LEARNER_SETTINGS: LearnerSettings = Object.freeze({
  sources: Object.freeze([
    'braid-feedback',
    'braid-task-checks',
    'claude-code-sessions',
    'codex-sessions',
    'change-ledger',
  ]),
  changes:
    'per session, with the sessions that spawned it: changed; none when the change ledger observed it; otherwise unknown',
  candidates: Object.freeze({
    kinds: Object.freeze([...CANDIDATE_KINDS]),
    maxSkills: 2,
    maxRemovals: 2,
    rowsTried: 8,
    workflowMinSessions: 2,
    maxSubagents: 2,
    maxInstructionBlocks: 2,
  }),
  measure: 'agent-eval runSkillEval; judge: check pass beats fail, otherwise tie',
  gate:
    'addition: the skill eval keeps the unit and the paired decision clears 0; ' +
    'compression: the removal is not kept and the paired decision clears the margin',
  seed: 1,
  concurrency: 1,
})

export function learnerProfile(settings: LearnerSettings, version?: string): AgentProfile {
  return {
    name: LEARNER_PROFILE_NAME,
    description:
      'How Braid learns: what it reads, what it proposes, how it measures and what it promotes',
    ...(version === undefined ? {} : { version }),
    extensions: { [EXTENSION]: { learning: settings as unknown as Record<string, unknown> } },
  }
}

function count(value: unknown, name: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max)
    throw new AppError(
      'LEARNER_PROFILE_INVALID',
      `The learner's ${name} must be a whole number from ${min} to ${max}`,
    )
  return value as number
}

/** The settings a learner profile carries, refused when any is missing or out of range. */
export function learnerSettings(profile: AgentProfile): LearnerSettings {
  const raw = profile.extensions?.[EXTENSION]?.learning as Record<string, unknown> | undefined
  if (profile.name !== LEARNER_PROFILE_NAME || raw === undefined)
    throw new AppError('LEARNER_PROFILE_INVALID', `Not a ${LEARNER_PROFILE_NAME} profile`)
  const candidates = (raw.candidates ?? {}) as Record<string, unknown>
  const kinds = candidates.kinds
  if (
    !Array.isArray(kinds) ||
    kinds.length === 0 ||
    new Set(kinds).size !== kinds.length ||
    !kinds.every((kind) => CANDIDATE_KINDS.includes(kind))
  )
    throw new AppError(
      'LEARNER_PROFILE_INVALID',
      `The learner's candidate kinds must be distinct values from ${CANDIDATE_KINDS.join(', ')}`,
    )
  const text = (value: unknown, name: string) => {
    if (typeof value !== 'string' || value === '')
      throw new AppError('LEARNER_PROFILE_INVALID', `The learner's ${name} must be text`)
    return value
  }
  const sources = raw.sources
  if (!Array.isArray(sources) || !sources.every((source) => typeof source === 'string'))
    throw new AppError('LEARNER_PROFILE_INVALID', "The learner's sources must be names")
  return {
    sources: [...sources],
    changes: text(raw.changes, 'changes'),
    candidates: {
      kinds: CANDIDATE_KINDS.filter((kind) => kinds.includes(kind)),
      maxSkills: count(candidates.maxSkills, 'maxSkills', 0, 16),
      maxRemovals: count(candidates.maxRemovals, 'maxRemovals', 0, 16),
      rowsTried: count(candidates.rowsTried, 'rowsTried', 1, 64),
      workflowMinSessions: count(candidates.workflowMinSessions, 'workflowMinSessions', 1, 100),
      maxSubagents: count(candidates.maxSubagents, 'maxSubagents', 0, 16),
      // A learner saved before this setting existed takes the default; it proposes blocks only when its kinds name them.
      maxInstructionBlocks: count(
        candidates.maxInstructionBlocks ?? DEFAULT_LEARNER_SETTINGS.candidates.maxInstructionBlocks,
        'maxInstructionBlocks',
        0,
        16,
      ),
    },
    measure: text(raw.measure, 'measure'),
    gate: text(raw.gate, 'gate'),
    seed: count(raw.seed, 'seed', 0, 2 ** 31),
    concurrency: count(raw.concurrency, 'concurrency', 1, 16),
  }
}

/**
 * The procedure revision every ledger names: what the learner does, not what
 * it is called. The settings are read back through the canonical encoder, so
 * the digest does not depend on key order.
 */
export function learnerDigest(settings: LearnerSettings): `sha256:${string}` {
  return hashCanonical(learnerSettings(learnerProfile(settings)))
}

