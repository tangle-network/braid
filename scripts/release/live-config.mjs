import {
  RELEASE_SANDBOX_MODEL_ID,
  SYNTHETIC_ROUTER_MODEL_ID,
} from '../live-required/model-defaults.mjs'

// The protected release's public configuration. It is committed so a release proves the route
// its source names. The `release-live` secret and the operator's key files hold only the two keys.
//
// Both keys admit only the Router's built-in deterministic stream. The Sandbox proofs drive
// real tools and check their effects independently. Neither key can select a provider.
export const RELEASE_LIVE_CONFIG = Object.freeze({
  BRAID_TANGLE_ENDPOINT: 'https://router.tangle.tools/v1',
  BRAID_TANGLE_MODEL: SYNTHETIC_ROUTER_MODEL_ID,
  BRAID_TANGLE_SANDBOX_ENDPOINT: 'https://sandbox.tangle.tools',
  BRAID_TANGLE_SANDBOX_MODEL: `tangle-router/${RELEASE_SANDBOX_MODEL_ID}`,
  BRAID_TANGLE_SANDBOX_RUNNER: 'opencode',
})

// The Router key runs LIVE-06. The Sandbox key creates the release Sandboxes, whose own Router
// keys Platform mints from it.
export const RELEASE_CREDENTIALS = Object.freeze({
  router: 'BRAID_TANGLE_API_KEY',
  sandbox: 'TANGLE_API_KEY',
})

// The keys a release mints for itself (proof-keys.mjs): one pair per run on the release-proof
// account, each with a hard spending cap and only the models its proofs call. A Sandbox key
// passes its model list to the Router key Platform mints for each Sandbox, so a Sandbox key
// without one leaves the runner refused (`model_not_allowed`). Widening either list is an
// approval, not an edit.
export const RELEASE_PROOF_KEYS = Object.freeze({
  router: Object.freeze({
    product: 'router',
    capUsd: 2,
    rpm: 60,
    models: Object.freeze([SYNTHETIC_ROUTER_MODEL_ID]),
  }),
  sandbox: Object.freeze({
    product: 'sandbox',
    capUsd: 2,
    models: Object.freeze([RELEASE_SANDBOX_MODEL_ID]),
  }),
})

/** The protected secret's two keys, refused when it holds anything else. */
export function releaseCredentials(source) {
  let parsed
  try {
    parsed = JSON.parse(source)
  } catch (error) {
    throw new Error('The release credentials are not valid JSON', { cause: error })
  }
  const expected = Object.values(RELEASE_CREDENTIALS).sort()
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    JSON.stringify(Object.keys(parsed).sort()) !== JSON.stringify(expected)
  )
    throw new Error(
      `The release credentials must hold exactly ${expected.join(' and ')}; public configuration lives in scripts/release/live-config.mjs`,
    )
  for (const name of expected)
    if (typeof parsed[name] !== 'string' || parsed[name].trim() !== parsed[name] || !parsed[name])
      throw new Error(`The release credential ${name} must be a nonempty key without whitespace`)
  return parsed
}

/** The release secret's JSON built from the two key values. */
export function releaseCredentialsJson({ router, sandbox }) {
  return JSON.stringify(
    releaseCredentials(
      JSON.stringify({
        [RELEASE_CREDENTIALS.router]: router,
        [RELEASE_CREDENTIALS.sandbox]: sandbox,
      }),
    ),
  )
}

export function releaseEnvironment(environment, credentials) {
  const clean = Object.fromEntries(
    Object.entries(environment).filter(
      ([name]) =>
        !/^(?:BRAID_(?:LIVE_|SCRIPTED_)?TANGLE|TANGLE_)/u.test(name) ||
        /^(?:BRAID_LIVE_TANGLE_RECEIPTS|BRAID_TANGLE_CONFIDENTIAL_[A-Z_]+)$/u.test(name),
    ),
  )
  return { ...clean, ...RELEASE_LIVE_CONFIG, ...credentials }
}
