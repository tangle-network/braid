import type { ConfigurationSelection } from '../app/configuration-session.js'
import type {
  ProductionSetupVerification,
  ProductionStartupLoadOptions,
} from './production-setup-types.js'
import {
  productionValidationKey,
  validateProductionSelection,
} from './production-setup-validation.js'

type Validate = (
  options: ProductionStartupLoadOptions,
  selection: ConfigurationSelection,
  abandoned?: AbortSignal,
) => Promise<ProductionSetupVerification>

export interface ProductionSetupValidations {
  /**
   * Starts validating a selection nobody has confirmed, while a person reads the review screen.
   * Its outcome, a failure included, waits for the `validate` that asks for the same key.
   */
  readonly begin: (options: ProductionStartupLoadOptions, selection: ConfigurationSelection) => void
  /**
   * The transition's validator. It joins or reuses the validation of the same key and otherwise
   * runs its own, so a selection is applied only on a pass for exactly what it will run with.
   */
  readonly validate: (
    options: ProductionStartupLoadOptions,
    selection: ConfigurationSelection,
  ) => Promise<ProductionSetupVerification>
  /** Forgets failures nobody was shown, once discovery says the machine may have changed. */
  readonly forgetFailures: () => void
  /** Ends requests still in flight; their answers have no reader. */
  readonly close: () => void
}

interface Attempt {
  readonly outcome: Promise<ProductionSetupVerification>
  settled?: 'verified' | 'failed'
}

/**
 * One model validation per key in a process (`productionValidationKey`): a pass is kept, so the
 * confirm after a read, or a retry after a later step failed, costs no second model turn. A
 * failure is told to the one confirm that asks and then forgotten, because the person's next
 * confirm follows a fix (a sign-in, a restarted Bridge) and must run a new turn. A selection
 * without a key is validated on every call.
 */
export function createProductionSetupValidations(
  run: Validate = validateProductionSelection,
): ProductionSetupValidations {
  const attempts = new Map<string, Attempt>()
  const abandoned = new AbortController()

  const start = (
    key: string,
    options: ProductionStartupLoadOptions,
    selection: ConfigurationSelection,
  ): Attempt => {
    const attempt: Attempt = { outcome: run(options, selection, abandoned.signal) }
    attempts.set(key, attempt)
    attempt.outcome.then(
      (verification) => {
        // Only a verified result is proof worth keeping; anything else is asked again.
        if (verification.status === 'verified') attempt.settled = 'verified'
        else if (attempts.get(key) === attempt) attempts.delete(key)
      },
      () => {
        attempt.settled = 'failed'
      },
    )
    return attempt
  }

  return {
    begin: (options, selection) => {
      const key = productionValidationKey(options, selection)
      if (key !== undefined && !attempts.has(key) && !abandoned.signal.aborted)
        start(key, options, selection)
    },
    validate: async (options, selection) => {
      const key = productionValidationKey(options, selection)
      if (key === undefined || abandoned.signal.aborted) return run(options, selection)
      const attempt = attempts.get(key) ?? start(key, options, selection)
      try {
        return await attempt.outcome
      } catch (error) {
        if (attempts.get(key) === attempt) attempts.delete(key)
        throw error
      }
    },
    forgetFailures: () => {
      for (const [key, attempt] of attempts) if (attempt.settled === 'failed') attempts.delete(key)
    },
    close: () => {
      abandoned.abort()
      attempts.clear()
    },
  }
}
