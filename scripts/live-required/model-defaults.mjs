export const DEFAULT_TANGLE_ROUTER_MODEL_ID = 'glm-5.3'
export const DEFAULT_TANGLE_ROUTER_MODEL = `tangle-router/${DEFAULT_TANGLE_ROUTER_MODEL_ID}`

/** A model id as the Router reads it, without Braid's `tangle-router/` profile prefix. */
const routerModelId = (model) =>
  String(model ?? '')
    .trim()
    .replace(/^tangle-router\//u, '')

// The Router's synthetic model (tangle-router lib/synthetic-models.ts). The Router writes its
// answer before any routing, pricing or provider call and charges nothing. "Reply with exactly
// <text>" is answered with <text>, and "Report usage <prompt> <completion>" makes the answer
// report those token counts. A direct turn on it exercises Braid's whole model-call path
// (profile, connection, Router auth, streaming, usage, receipt) with no provider to wobble.
export const SYNTHETIC_ROUTER_MODEL_ID = 'tangle/canary-echo'
export const SYNTHETIC_ROUTER_PROVIDER = 'tangle-synthetic'
// Counts no real reply to a one-line prompt has, so an adapter that drops or rewrites usage fails.
export const SYNTHETIC_USAGE = Object.freeze({ input: 1717, output: 29 })

export function isSyntheticRouterModel(model) {
  return typeof model === 'string' && routerModelId(model) === SYNTHETIC_ROUTER_MODEL_ID
}

/** The prompt line that scripts the synthetic answer's usage; it must sit on its own line. */
export function syntheticUsageInstruction() {
  return `Report usage ${SYNTHETIC_USAGE.input} ${SYNTHETIC_USAGE.output}`
}

// Release seats must receive only deterministic tool calls from the Router.
export const RELEASE_SANDBOX_MODEL_ID = SYNTHETIC_ROUTER_MODEL_ID
export const RELEASE_SANDBOX_MODEL = `tangle-router/${RELEASE_SANDBOX_MODEL_ID}`

function pinProvider(provider) {
  return { routing: { only: [provider], allowFallbacks: false, requireModel: true } }
}

// Managed Sandbox routing is accepted only by Router-backed OpenCode. A host-qualified Fireworks
// id is pinned to Fireworks, and a bare GLM id keeps its Z.ai pin. The synthetic model is
// answered before routing, so no provider is pinned for it.
export function releaseProofRouting(runner, model) {
  if (runner !== 'opencode' || isSyntheticRouterModel(model)) return {}
  return pinProvider(routerModelId(model).startsWith('fireworks/') ? 'fireworks' : 'zai')
}

// The Router prices a qualified :free variant under its own exact id on OpenRouter.
// A provider shortcut, chained variant or dynamic picker cannot identify that price.
// The synthetic model has no provider to pin: the Router answers it before routing.
export function directProofRouting(model) {
  if (isSyntheticRouterModel(model)) return {}
  if (/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*:free$/u.test(model))
    return pinProvider('openrouter')
  if (model.toLowerCase().includes(':free') || /^(?:openrouter\/)?(?:free|auto)$/iu.test(model))
    throw new Error('Direct Router proof needs an exact catalog model for the free lane')
  return pinProvider('zai')
}

// The Sandbox key determines the child Router key's scope. Check that scope before a runner
// can start. Null means unrestricted, and a mixed list would allow fallback to a real provider.
export async function verifyScriptedKey(kind, key) {
  if (!['router', 'sandbox'].includes(kind) || typeof key !== 'string' || !key.trim())
    throw new Error('A scoped release key is required')
  const url =
    kind === 'sandbox'
      ? 'https://id.tangle.tools/v1/keys/sandbox-router-models'
      : 'https://router.tangle.tools/v1/key'
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${key}` },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  })
  const data = response.ok ? (await response.json())?.data : undefined
  const allowed = kind === 'sandbox' ? data?.allowedModels : data?.allowed_models
  if (!Array.isArray(allowed) || allowed.length !== 1 || allowed[0] !== SYNTHETIC_ROUTER_MODEL_ID)
    throw new Error(`${kind} proof requires a key restricted to the scripted model`)
}
