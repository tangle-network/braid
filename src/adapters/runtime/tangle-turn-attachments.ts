import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import type { TurnAttachment } from '../../domain/turn-input.js'
import { readNoFollow } from '../persistence/safe-file-io.js'

/** A short reference enters the turn digest. Only the provider's transport reads the bytes. */
export function bindTangleTurnAttachments(
  attachments: readonly TurnAttachment[],
  urlForDigest: (sha256: string) => string,
  limit: number,
  saved?: { readonly digests: unknown },
  admissionSignal?: AbortSignal,
) {
  admissionSignal?.throwIfAborted()
  const bytes = new Map<string, Buffer>()
  const reads = new Map<string, number>()
  const paths = new Map<string, string>()
  const digests: (string | null)[] = []
  let remaining = limit
  const parts = attachments.map((part, index) => {
    if (part.url !== undefined || part.path === undefined) {
      digests.push(null)
      // The remote URL takes precedence over any host-local fallback.
      const { path: _path, ...remote } = part
      return remote
    }
    let digest: unknown
    if (saved === undefined) {
      const data = readSelected(part.path, remaining)
      remaining -= data.length
      const sha256 = createHash('sha256').update(data).digest('hex')
      bytes.set(sha256, data)
      reads.set(sha256, (reads.get(sha256) ?? 0) + 1)
      digest = sha256
    } else if (Array.isArray(saved.digests) && saved.digests.length === attachments.length) {
      digest = saved.digests[index]
    }
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/u.test(digest)) {
      digests.push(null)
      return undefined
    }
    digests.push(digest)
    paths.set(digest, part.path)
    return {
      type: part.type,
      filename: part.filename ?? basename(part.path),
      ...(part.mediaType === undefined ? {} : { mediaType: part.mediaType }),
      url: urlForDigest(digest),
    }
  })
  function release() {
    bytes.clear()
    reads.clear()
    admissionSignal?.removeEventListener('abort', release)
  }
  if (bytes.size > 0) admissionSignal?.addEventListener('abort', release, { once: true })
  return {
    digests,
    release,
    parts(): readonly TurnAttachment[] {
      return parts.map((part) => {
        if (!part) throw new Error('The saved Tangle turn has no digest for a selected attachment')
        return part
      })
    },
    read(digest: string, signal?: AbortSignal): Uint8Array {
      signal?.throwIfAborted()
      const path = paths.get(digest)
      if (path === undefined) throw new Error('Unknown Tangle turn attachment')
      const snapshot = bytes.get(digest)
      if (snapshot !== undefined) {
        const uses = reads.get(digest)! - 1
        if (uses > 0) {
          reads.set(digest, uses)
        } else {
          bytes.delete(digest)
          reads.delete(digest)
          if (bytes.size === 0) release()
        }
        return snapshot
      }
      // A restart can reconstruct status or results without re-opening a caller's files.
      // A resend holds only the verified buffer it returns to this transport call.
      const data = readSelected(path, limit)
      if (createHash('sha256').update(data).digest('hex') !== digest)
        throw new Error('The selected Tangle attachment has changed since admission')
      return data
    },
  }
}

function readSelected(path: string, limit: number): Buffer {
  try {
    const bytes = readNoFollow(path, limit)
    if (bytes !== undefined) return bytes
  } catch {
    // The public refusal includes neither filesystem details nor contents.
  }
  throw new Error('The selected Tangle attachment is unavailable or exceeds the turn byte limit')
}
