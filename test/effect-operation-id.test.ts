import assert from 'node:assert/strict'
import test from 'node:test'
import { MemoryStorage } from '../src/adapters/storage/memory.js'
import {
  EffectCoordinatorError,
  type EffectHandler,
  SerializedEffectCoordinator,
} from '../src/app/effect-coordinator.js'
import { FixedClock } from '../src/ports/clock.js'

const handler: EffectHandler<{ readonly value: string }> = {
  dispatch: async () => ({ status: 'acknowledged' }),
}

/** A refused identifier is reported as its own code, with the reason and no id text. */
test('an identifier the check refuses is not reported as a durability failure', () => {
  const coordinator = new SerializedEffectCoordinator(new MemoryStorage(), new FixedClock())
  const operationId = 'operation-sk-aaaaaaaaaaaaaaaaaaaaaaaa'
  let refusal: unknown
  try {
    coordinator.start({ operationId, effectKind: 'send', request: { value: 'x' } }, handler)
  } catch (error) {
    refusal = error
  }
  assert.ok(refusal instanceof EffectCoordinatorError)
  assert.equal(refusal.code, 'INVALID_OPERATION_ID')
  assert.equal(refusal.message, 'Effect operationId is not valid: Invalid operation identifier')
  assert.equal(refusal.message.includes(operationId), false)
  assert.equal(refusal.message.includes('sk-'), false)
})

class UnavailableStorage extends MemoryStorage {
  override reserveEffect(): never {
    throw new Error('storage is unavailable')
  }
}

/** A real storage failure keeps the durability code. */
test('a genuine storage failure keeps EFFECT_INTENT_NOT_DURABLE', () => {
  const coordinator = new SerializedEffectCoordinator(new UnavailableStorage(), new FixedClock())
  let refusal: unknown
  try {
    coordinator.start(
      { operationId: 'operation-recall', effectKind: 'send', request: { value: 'x' } },
      handler,
    )
  } catch (error) {
    refusal = error
  }
  assert.ok(refusal instanceof EffectCoordinatorError)
  assert.equal(refusal.code, 'EFFECT_INTENT_NOT_DURABLE')
})
