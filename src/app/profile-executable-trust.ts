import { canonicalAgentProfileDigest, type AgentProfile } from '@tangle-network/agent-interface'
import {
  DEFAULT_CLOUD_AGENT_PROFILE_SECURITY_POLICY,
  validateAgentProfileSecurity,
} from '@tangle-network/agent-interface/profile-security'
import { stripTerminalControls } from '../domain/terminal-sanitizer.js'
import { redactSensitiveText } from '../domain/secret-sanitizer.js'
import type { ConfigurationActionTransition } from './configuration-action-transition.js'
import {
  acknowledgedOperation,
  operationReplay,
  parseOperation,
  requestDigest,
} from './conversation-support.js'
import type { OperationRecord } from '../domain/entities.js'
import { AppError } from './errors.js'

export function executableProfileReview(
  profile: Readonly<AgentProfile>,
  issues = validateAgentProfileSecurity(
    profile,
    DEFAULT_CLOUD_AGENT_PROFILE_SECURITY_POLICY,
  ).issues,
) {
  const subjects = issues.flatMap((issue) => {
    if (issue.code === 'BLOCKED_LOCAL_MCP') return [issue.path ?? 'local MCP server']
    if (issue.code === 'BLOCKED_HOOKS')
      return Object.keys(profile.hooks ?? {}).map((name) => `hooks.${name}`)
    return []
  })
  if (!subjects.length) return undefined
  const digest = canonicalAgentProfileDigest(profile)
  const names = subjects
    .map((subject) =>
      redactSensitiveText(stripTerminalControls(subject).replace(/\s+/gu, ' '), 160),
    )
    .join(', ')
  return {
    digest,
    detail: `Review ${names} in the selected profile. Approve this version with /profile trust ${digest} or send RPC trust_profile with the same digest.`,
  }
}

/** A grant belongs to the workspace, the selected connection and one canonical snapshot. */
export class ExecutableProfileTrust {
  readonly #approved = new Set<string>()
  constructor(private readonly workspaceIdentity: string) {}

  restore(operations: readonly OperationRecord[]): void {
    this.#approved.clear()
    for (const operation of operations) {
      const grant = operation.result
      if (
        operation.kind === 'profile-trust' &&
        operation.status === 'acknowledged' &&
        grant?.workspaceIdentity === this.workspaceIdentity &&
        typeof grant.connectionDigest === 'string' &&
        typeof grant.profileDigest === 'string' &&
        operation.requestDigest === requestDigest('trust_profile', grant)
      ) {
        this.#approved.add(JSON.stringify([grant.connectionDigest, grant.profileDigest]))
      }
    }
  }

  approved(profile: Readonly<AgentProfile>, connectionDigest: string): boolean {
    return this.#approved.has(
      JSON.stringify([connectionDigest, canonicalAgentProfileDigest(profile)]),
    )
  }

  async approve(
    configuration: ConfigurationActionTransition,
    profile: Readonly<AgentProfile>,
    connectionDigest: string,
    expected: string,
    operationId: string,
  ): Promise<boolean> {
    const review = executableProfileReview(profile)
    if (!review || review.digest !== expected) {
      throw new AppError(
        'PROFILE_TRUST_MISMATCH',
        'The selected profile differs from the reviewed digest. Review its current version.',
      )
    }
    const id = parseOperation(operationId, 'trust_profile')
    const grant = {
      workspaceIdentity: this.workspaceIdentity,
      connectionDigest,
      profileDigest: expected,
    }
    const digest = requestDigest('trust_profile', grant)
    const state = configuration.state()
    const previous = operationReplay(state, id, 'profile-trust', digest)
    if (!previous) {
      const operation = acknowledgedOperation({
        id,
        kind: 'profile-trust',
        digest,
        at: new Date().toISOString(),
        result: grant,
      })
      const next = await configuration.approveProfile(
        { ...operation, kind: 'profile-trust' },
        state.revision,
      )
      this.restore(next.operations)
    } else this.restore(state.operations)
    if (!this.approved(profile, connectionDigest)) {
      throw new AppError('PROFILE_TRUST_REQUIRED', review.detail)
    }
    return previous !== undefined
  }

  policy(profile: Readonly<AgentProfile>, connectionDigest: string) {
    const review = executableProfileReview(profile)
    if (!review) return DEFAULT_CLOUD_AGENT_PROFILE_SECURITY_POLICY
    if (!this.approved(profile, connectionDigest)) {
      throw new AppError('PROFILE_TRUST_REQUIRED', review.detail)
    }
    return { ...DEFAULT_CLOUD_AGENT_PROFILE_SECURITY_POLICY, allowHooks: true, allowLocalMcp: true }
  }
}
