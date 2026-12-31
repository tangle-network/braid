import type { AgentProfile } from '@tangle-network/agent-interface'
import { canonicalAgentProfileDigestHex } from '../adapters/agent-interface/profile-runtime.js'
import { snapshotAgentProfile } from '@tangle-network/agent-interface/profile-snapshot'
import type { ProfileRecord } from '../domain/entities.js'
import type { BraidState } from '../domain/state.js'
import { exactProfile, profileNotKept } from './exact-profile.js'

export class RuntimeSelection {
  #profile: Readonly<AgentProfile>
  /** The selected profile while Braid has only a masked copy of it. */
  #notKept: ProfileRecord | undefined
  #connectionId: string | undefined

  constructor(profile: Readonly<AgentProfile>, connectionId?: string) {
    this.#profile = snapshotAgentProfile(profile)
    this.#connectionId = connectionId
  }

  /** The profile a run uses, exactly as it was selected. Throws while Braid cannot load it. */
  profile(): Readonly<AgentProfile> {
    if (this.#notKept !== undefined) {
      const exact = exactProfile(this.#notKept)
      if (exact === undefined) throw profileNotKept(this.#notKept)
      this.setProfile(exact)
    }
    return this.#profile
  }

  /**
   * The exact profile this process holds: the startup profile while the selected one cannot be
   * loaded. For a caller that offers or compares a profile and starts no run from it.
   */
  loadedProfile(): Readonly<AgentProfile> {
    return this.#profile
  }

  connectionId(): string | undefined {
    return this.#connectionId
  }

  setProfile(profile: Readonly<AgentProfile>): void {
    this.#profile = snapshotAgentProfile(profile)
    this.#notKept = undefined
  }

  setConnection(connectionId: string): void {
    this.#connectionId = connectionId
  }

  syncFromState(state: BraidState): void {
    if (state.selectedProfileId !== null) {
      const selected = state.profiles.find((candidate) => candidate.id === state.selectedProfileId)
      if (selected !== undefined) {
        const exact =
          selected.executionDigest === canonicalAgentProfileDigestHex(this.#profile)
            ? this.#profile
            : exactProfile(selected)
        if (exact === undefined) this.#notKept = selected
        else this.setProfile(exact)
      }
    }
    this.#connectionId = state.selectedConnectionId ?? undefined
  }
}
