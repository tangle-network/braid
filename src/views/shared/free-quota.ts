/**
 * OpenCode's keyless route answers a spent free quota with this refusal, and CLI Bridge and a
 * sandbox pass its text through. The text names OpenCode's subscription, never the Tangle account
 * the user may already have, so Braid adds the step that leads there.
 */
const FREE_QUOTA_REFUSAL = /free usage exceeded/iu

const TANGLE_KEY_SOURCE = 'key from https://sandbox.tangle.tools/'

export function isFreeQuotaRefusal(text: string | undefined): boolean {
  return text !== undefined && FREE_QUOTA_REFUSAL.test(text)
}

/** The step after a refused task: setup opens from the switcher, at the profile step. */
export const FREE_QUOTA_SESSION_STEP = `The keyless route's free quota is spent. To run on your Tangle account: Ctrl+K → Setup, choose coding-agent, then Tangle Sandbox (${TANGLE_KEY_SOURCE}).`

/**
 * The step after a refused setup check, from the review. It names the profile first: a profile the
 * user chose holds when the connection changes, so the connection alone may keep the keyless route.
 */
export const FREE_QUOTA_SETUP_STEP = `The keyless route's free quota is spent. To run on your Tangle account: ← change AgentProfile, choose coding-agent, then Tangle Sandbox (${TANGLE_KEY_SOURCE}).`
