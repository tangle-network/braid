import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { safeJson } from './contracts.mjs'

const CONTROL_FIELDS = ['environmentId', 'sessionId', 'executionId', 'runId']

function text(value, limit) {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, limit) : undefined
}

function controlIdentity(value) {
  if (value === null || typeof value !== 'object') return undefined
  const identity = {}
  for (const field of CONTROL_FIELDS) {
    const recorded = text(value[field], 200)
    if (recorded !== undefined) identity[field] = recorded
  }
  return Object.keys(identity).length > 0 ? identity : undefined
}

function sandboxIds(proof) {
  const progress = proof?.progress
  const providerEnvironmentId = text(progress?.providerEnvironmentId, 200)
  const firstControlRef = controlIdentity(progress?.firstControlRef)
  const freshControlRef = controlIdentity(progress?.freshControlRef)
  if (
    providerEnvironmentId === undefined &&
    firstControlRef === undefined &&
    freshControlRef === undefined
  ) {
    return undefined
  }
  return {
    ...(providerEnvironmentId === undefined ? {} : { providerEnvironmentId }),
    ...(firstControlRef === undefined ? {} : { firstControlRef }),
    ...(freshControlRef === undefined ? {} : { freshControlRef }),
  }
}

function interactionError(error) {
  const code = text(error?.code, 80)
  const message = text(error?.message, 400)
  const requestId = text(error?.requestId, 200)
  if (code === undefined && message === undefined && requestId === undefined) return undefined
  return {
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message }),
    ...(requestId === undefined ? {} : { requestId }),
  }
}

function interactionFrames(proof) {
  const diagnostics = proof?.diagnostics
  if (diagnostics === null || typeof diagnostics !== 'object') return undefined
  const frames = []
  for (const [processName, record] of Object.entries(diagnostics)) {
    const timeline = Array.isArray(record?.interactionTimeline) ? record.interactionTimeline : []
    const errors = Array.isArray(record?.errors)
      ? record.errors
          .map(interactionError)
          .filter((error) => error !== undefined)
          .slice(0, 8)
      : []
    if (timeline.length === 0 && errors.length === 0) continue
    frames.push({
      process: processName,
      ...(timeline.length === 0 ? {} : { timeline: timeline.slice(-32) }),
      ...(errors.length === 0 ? {} : { errors }),
    })
  }
  return frames.length > 0 ? frames : undefined
}

// A gate reclaims its checkout. The record has to live in state, never under that tree.
export function liveFailureDirectory(environment = process.env, repository) {
  const stateHome =
    typeof environment.XDG_STATE_HOME === 'string' && environment.XDG_STATE_HOME.trim() !== ''
      ? resolve(environment.XDG_STATE_HOME)
      : join(homedir(), '.local', 'state')
  const fallback = join(stateHome, 'braid-live-failures')
  const requested = environment.BRAID_LIVE_FAILURE_DIR
  if (typeof requested !== 'string' || requested.trim() === '') return fallback
  const directory = resolve(requested)
  if (repository === undefined) return directory
  const fromRoot = relative(resolve(repository), directory)
  const insideCheckout =
    fromRoot === '' ||
    (!fromRoot.startsWith(`..${sep}`) && fromRoot !== '..' && !isAbsolute(fromRoot))
  return insideCheckout ? fallback : directory
}

// An integration error's details name what was missing (for example which identity field and
// what the wait saw). Kept whole when small; the record is redacted by safeJson on write.
function boundedDetails(details) {
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return undefined
  let encoded
  try {
    encoded = JSON.stringify(details)
  } catch {
    return undefined
  }
  return encoded.length <= 4000 ? JSON.parse(encoded) : { truncated: encoded.slice(0, 4000) }
}

export function liveFailureRecord(cohort) {
  return {
    schema: 'braid.live-failure-record.v1',
    recordedAt: new Date().toISOString(),
    status: typeof cohort?.status === 'string' ? cohort.status : 'failed',
    attempts: (cohort?.attempts ?? []).map((attempt) => {
      const failed = attempt?.proof?.status !== 'passed'
      const ids = sandboxIds(attempt?.proof)
      const frames = failed ? interactionFrames(attempt?.proof) : undefined
      const failureMessage = text(attempt?.proof?.failure?.message, 400)
      const failureDetails = failed ? boundedDetails(attempt?.proof?.failure?.details) : undefined
      return {
        index: Number.isSafeInteger(attempt?.index) ? attempt.index : null,
        status: typeof attempt?.proof?.status === 'string' ? attempt.proof.status : null,
        ...(failureMessage === undefined ? {} : { failureMessage }),
        ...(failureDetails === undefined ? {} : { failureDetails }),
        ...(ids === undefined ? {} : { sandboxIds: ids }),
        ...(frames === undefined ? {} : { interactionFrames: frames }),
      }
    }),
  }
}

export async function retainLiveFailureRecord(cohort, environment = process.env, repository) {
  if (cohort?.status === 'passed') return undefined
  const directory = liveFailureDirectory(environment, repository)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const stamp = `${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomBytes(3).toString('hex')}`
  const path = join(directory, `live-failure-${stamp}.json`)
  await writeFile(path, `${safeJson(liveFailureRecord(cohort), environment)}\n`, { mode: 0o600 })
  return path
}
