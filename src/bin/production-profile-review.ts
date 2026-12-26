import { canonicalAgentProfileDigest } from '@tangle-network/agent-interface'
import { DEFAULT_CLOUD_AGENT_PROFILE_SECURITY_POLICY } from '@tangle-network/agent-interface/profile-security'
import type { ProfileConnectionDispatchOptions } from '../adapters/tui/profile-connection-dispatch.js'
import type { BraidApplication } from '../app/application.js'
import { connectionExecutionDigest, type ConnectionRegistry } from '../app/connections.js'
import { ProfileActionService } from '../app/profile-actions.js'
import { requestDigest } from '../app/conversation-support.js'
import { selectedRunConfiguration } from '../app/effective-run-configuration.js'
import { createProfileRecord } from '../app/profile-sources.js'
import { AppError } from '../app/errors.js'
import { executableProfileReview } from '../app/profile-executable-trust.js'
import type { ProductionCompositionConfig } from '../app/production-composition.js'
import { activateProductionConnection } from './production-application.js'
import type {
  ProductionApplicationHandle,
  ProductionApplicationSlot,
} from './production-setup-transition.js'
import { loadProductionStartup, type ProductionStartupLoadOptions } from './production-startup.js'

export function profileTrustDispatch(options: {
  readonly startupOptions: ProductionStartupLoadOptions | undefined
  readonly readOnly: boolean
  readonly active: ProductionApplicationSlot
  readonly currentCatalog: () => ConnectionRegistry
  readonly open: (
    options: ProductionStartupLoadOptions,
    config: ProductionCompositionConfig,
  ) => Promise<ProductionApplicationHandle>
  readonly replace: (app: BraidApplication) => Promise<void>
}): Pick<
  ProfileConnectionDispatchOptions,
  'trustProfile' | 'policyForProfile' | 'reviewCandidate'
> {
  const startup = options.startupOptions
  const trust = startup?.profileTrust
  if (!startup || !trust || options.readOnly) return {}
  let opening = false
  const effective = () => {
    const app = options.active.current.app
    return app.state().workspace
      ? selectedRunConfiguration(app.state(), app.runtimeSelection.profile())
      : undefined
  }
  const connection = () => {
    const id =
      options.active.current.pendingProfile?.connectionId ??
      effective()?.connectionId ??
      options.active.current.app.state().selectedConnectionId ??
      startup.connectionId
    if (!id)
      throw new AppError(
        'CONNECTION_REQUIRED',
        'Select a connection before approving this profile.',
      )
    return options.currentCatalog().select({ connectionId: id }).record
  }
  return {
    reviewCandidate() {
      const pending = options.active.current.pendingProfile
      if (pending) return pending.record
      const profile = effective()?.profile
      if (!profile || !executableProfileReview(profile)) return undefined
      return createProfileRecord(
        {
          kind: 'inline',
          reference: 'braid:effective-run-profile',
          label: 'Active run profile',
          writable: false,
          trusted: true,
        },
        profile,
      )
    },
    policyForProfile(profile) {
      if (!executableProfileReview(profile)) return DEFAULT_CLOUD_AGENT_PROFILE_SECURITY_POLICY
      const selected = connection()
      return trust.approved(profile, connectionExecutionDigest(selected))
        ? trust.policy(profile, connectionExecutionDigest(selected))
        : DEFAULT_CLOUD_AGENT_PROFILE_SECURITY_POLICY
    },
    async trustProfile(record, digest, operationId) {
      const selected = connection()
      const connectionDigest = connectionExecutionDigest(selected)
      if (!options.active.current.connections)
        throw new AppError(
          'CONNECTION_REQUIRED',
          'Configure a connection before approving this profile.',
        )
      const previous = options.active.current
      const configuration = previous.app.configuration
      const pending = previous.pendingProfile
      if (!pending) {
        const replayed = await trust.approve(
          configuration,
          record.profile,
          connectionDigest,
          digest,
          operationId,
        )
        return { revision: configuration.state().revision, replayed }
      }
      if (digest !== pending.record.digest)
        throw new AppError('PROFILE_TRUST_MISMATCH', 'Review the currently selected profile.')
      if (opening)
        throw new AppError(
          'PROFILE_REVIEW_BUSY',
          'Profile approval is already in progress. Retry the operation.',
        )
      opening = true
      try {
        const current = await loadProductionStartup(pending.startupOptions)
        const nextConnection = current.connections.find((item) => item.id === current.connectionId)
        if (
          !nextConnection ||
          connectionExecutionDigest(nextConnection) !== connectionDigest ||
          canonicalAgentProfileDigest(current.profile) !== digest
        ) {
          throw new AppError(
            'PROFILE_TRUST_MISMATCH',
            'The profile or connection changed. Reopen Braid and review its current configuration.',
          )
        }
        const replayed = await trust.approve(
          configuration,
          current.profile,
          connectionDigest,
          digest,
          operationId,
        )
        const next = await options.open(pending.startupOptions, current)
        try {
          if (options.active.current !== previous || next.pendingProfile) {
            throw new AppError(
              'PROFILE_TRUST_MISMATCH',
              'The selection changed during approval. Review the active profile.',
            )
          }
          // An earlier saved selection can differ from the configuration just reviewed.
          if (canonicalAgentProfileDigest(next.app.runtimeSelection.profile()) !== digest) {
            await new ProfileActionService({
              host: {
                configuration: next.app.configuration,
                state: () => next.app.state(),
                runtime: next.app.runtimeSelection,
              },
              securityPolicy: trust.policy(record.profile, connectionDigest),
              profiles: [record],
            }).select({
              ref: record.id,
              operationId: `op-select-trusted-${requestDigest('select_profile', { operationId, ref: record.id }).slice(0, 32)}`,
            })
          }
          await activateProductionConnection(next.app, nextConnection.id, current.connections)
          await options.replace(next.app)
        } catch (error) {
          await next.close()
          throw error
        }
        options.active.current = next
        options.active.onReplaced?.()
        await previous.close()
        return { revision: next.app.state().revision, replayed }
      } finally {
        opening = false
      }
    },
  }
}
