import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CoordinationControlAccess } from '@tangle-network/agent-runtime/kernel'
import { canonicalDigest } from '../../domain/canonical.js'

/**
 * Client for a Discovery run's handle socket (braid-parity I4). The run's own supervisor holds Runtime's read and
 * owned-worker control capabilities in memory and answers one owner-only Unix socket per run. Braid asks by run id;
 * it never shells out to disco, reads a run directory, or parses disco output. Both handles stay in this process.
 */

const REQUEST_TIMEOUT_MS = 5_000
const MAX_REPLY_BYTES = 256 * 1024
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u

export interface DiscoveryReadHandle {
  readonly url: string
  readonly protectedHeaders: Record<string, string>
  readonly fingerprint: string
}

export interface DiscoveryRunHandles {
  readonly runId: string
  readonly read: DiscoveryReadHandle
  readonly control?: CoordinationControlAccess & { readonly fingerprint: string }
}

export function assertDiscoveryRunId(runId: string): void {
  if (!RUN_ID.test(runId))
    throw new Error('Name a Discovery run id (letters, digits, dot, dash, underscore)')
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** The same directories disco's runner/run-handles.mjs derives: the user runtime directory, then the temp root. */
function candidates(runId: string, environment: NodeJS.ProcessEnv): string[] {
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error('Discovery run handles need a Unix socket on this device')
  const file = `${createHash('sha256').update(runId).digest('hex').slice(0, 32)}.sock`
  const directories = [
    ...(environment.XDG_RUNTIME_DIR
      ? [join(environment.XDG_RUNTIME_DIR, 'disco', 'run-handles')]
      : []),
    join(tmpdir(), `disco-${uid}`, 'run-handles'),
  ]
  return directories.map((directory) => join(directory, file))
}

/** Only a socket this user owns, in a directory no other user can enter, may hand over a control capability. */
function ownedSocket(path: string): boolean {
  const uid = process.getuid?.()
  try {
    const socket = lstatSync(path)
    const directory = lstatSync(dirname(path))
    return (
      socket.isSocket() &&
      socket.uid === uid &&
      directory.isDirectory() &&
      directory.uid === uid &&
      (directory.mode & 0o077) === 0
    )
  } catch {
    return false
  }
}

function endpoint(value: unknown, label: string): { url: string; headers: Record<string, string> } {
  const handle = record(value)
  const headers = record(handle.headers)
  if (
    typeof handle.url !== 'string' ||
    Object.keys(headers).length === 0 ||
    Object.values(headers).some((header) => typeof header !== 'string' || header.length === 0)
  )
    throw new Error(`The Discovery run's ${label} handle requires a URL and protected headers`)
  let url: URL
  try {
    url = new URL(handle.url)
  } catch {
    throw new Error(`The Discovery run's ${label} handle URL is invalid`)
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))
  )
    throw new Error(
      `The Discovery run's ${label} handle requires HTTPS or loopback HTTP without URL credentials`,
    )
  return { url: url.href, headers: headers as Record<string, string> }
}

function ask(path: string, runId: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let reply = ''
    const socket = createConnection(path)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`Discovery run ${runId} did not answer its handle socket in time`))
    }, REQUEST_TIMEOUT_MS)
    socket.setEncoding('utf8')
    socket.once('connect', () => socket.write(`${JSON.stringify({ verb: 'handles', runId })}\n`))
    socket.on('data', (chunk: string) => {
      reply += chunk
      if (reply.length > MAX_REPLY_BYTES) socket.destroy(new Error('reply too large'))
    })
    socket.once('error', () => {
      clearTimeout(timer)
      // Socket errors name paths only; the reply is never quoted because it carries credentials.
      reject(
        new Error(`Discovery run ${runId} has no live supervisor serving handles on this device`),
      )
    })
    socket.once('end', () => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(reply))
      } catch {
        reject(new Error(`Discovery run ${runId} answered its handle socket with invalid JSON`))
      }
    })
  })
}

/** Ask the run's live supervisor for its handles; the first actor is the run's root manager. */
export async function requestDiscoveryRunHandles(
  runId: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<DiscoveryRunHandles> {
  assertDiscoveryRunId(runId)
  const path = candidates(runId, environment).find(ownedSocket)
  if (path === undefined)
    throw new Error(`Discovery run ${runId} has no live supervisor serving handles on this device`)
  const answer = record(await ask(path, runId))
  if (typeof answer.error === 'string')
    throw new Error(`Discovery run ${runId} refused its handles: ${answer.error.slice(0, 200)}`)
  if (answer.runId !== runId || !Array.isArray(answer.handles))
    throw new Error(`Discovery run ${runId} answered for another run`)
  const root = answer.handles.map(record).find((entry) => entry.read !== undefined)
  if (root === undefined)
    throw new Error(`Discovery run ${runId} has not published its read handle yet`)
  const read = endpoint(root.read, 'read')
  const control =
    root.control === undefined
      ? undefined
      : (() => {
          const access = endpoint(root.control, 'control')
          const fields = record(root.control)
          if (typeof fields.runId !== 'string' || typeof fields.actorId !== 'string')
            throw new Error(`The Discovery run's control handle lacks its Runtime identity`)
          return {
            ...access,
            runId: fields.runId,
            actorId: fields.actorId,
            fingerprint: canonicalDigest({ url: access.url, headers: access.headers }),
          }
        })()
  return {
    runId,
    read: {
      url: read.url,
      protectedHeaders: read.headers,
      fingerprint: canonicalDigest({ url: read.url, headers: read.headers }),
    },
    ...(control === undefined ? {} : { control }),
  }
}
