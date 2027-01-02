import { createInMemoryOperationFingerprint } from '../../app/operation-fingerprint.js'
import type { StoragePort } from '../../ports/storage.js'
import { MemoryEffectsStorage } from './memory-effects.js'

export class MemoryStorage extends MemoryEffectsStorage implements StoragePort {
  readonly fingerprint = createInMemoryOperationFingerprint().fingerprint
}
