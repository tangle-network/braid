import type { AgentProfile } from '@tangle-network/agent-interface'
import { canonicalAgentProfileDigestHex } from '../adapters/agent-interface/profile-runtime.js'
import type { ProfileRecord } from '../domain/entities.js'
import { redactSensitiveText } from '../domain/redaction.js'
import { AppError } from './errors.js'
import { readProfileFile } from './profile-persistence.js'

/**
 * True when the journal's copy of a profile is the profile itself. The record keeps the digest of
 * both, so masking shows as two digests. A record older than the second digest says nothing about
 * it, so there a mask in the copy decides.
 */
function keptExactly(record: ProfileRecord): boolean {
  return record.executionDigest === undefined
    ? !JSON.stringify(record.profile).includes('[redacted')
    : record.executionDigest === record.digest
}

/**
 * The profile as the person selected it: the journal's copy when masking left it alone, else its
 * file while that still holds the same profile. Undefined when neither has it.
 */
export function exactProfile(record: ProfileRecord): Readonly<AgentProfile> | undefined {
  if (keptExactly(record)) return record.profile
  if (record.source.kind !== 'file') return undefined
  try {
    const { profile } = readProfileFile(record.source.reference).imported
    return canonicalAgentProfileDigestHex(profile) === record.executionDigest ? profile : undefined
  } catch {
    // A missing, unreadable or invalid file does not hold the profile.
    return undefined
  }
}

/** The refusal of a profile of which Braid has only a masked copy. */
export function profileNotKept(record: {
  readonly profile: Readonly<AgentProfile>
  readonly source: { readonly kind: string; readonly reference: string }
}): AppError {
  const name = redactSensitiveText(record.profile.name ?? 'without a name', 512)
  const { kind, reference } = record.source
  const cause =
    kind === 'file'
      ? `${reference} is missing or holds a different profile now`
      : 'Braid cannot load it again by itself'
  const fix =
    kind === 'file'
      ? `Put the file back, run /profile ${reference} to use the file as it is now`
      : 'Start Braid with --profile and that profile'
  return new AppError(
    'PROFILE_NOT_KEPT',
    `Profile ${name} cannot run: its saved copy has parts masked as possible secrets, and ${cause}. ${fix}, or choose another from /profile list.`,
  )
}
