import type { ProfileSourceSpec } from '../app/profile-types.js'
import { importProfileValue } from '../app/profiles.js'
import codingAgent from '../profiles/coding-agent.js'
import discoveryOperator from '../profiles/discovery-operator.js'
import routerChat from '../profiles/router-chat.js'

const catalog: Readonly<Record<string, unknown>> = {
  'coding-agent': codingAgent,
  'discovery-operator': discoveryOperator,
  'router-chat': routerChat,
}

/** Resolve bundled bytes through the existing immutable package source, without filesystem writes. */
export function publishedProfileSource(
  reference: string | undefined,
): ProfileSourceSpec | undefined {
  if (reference === undefined || !Object.hasOwn(catalog, reference)) return undefined
  const imported = importProfileValue(catalog[reference])
  return {
    kind: 'package',
    reference: `@tangle-network/braid/profiles/${reference}`,
    label: reference,
    revision: imported.digest,
    writable: false,
    trusted: true,
    resolve: async () => ({ profile: imported.profile, revision: imported.digest }),
  }
}
