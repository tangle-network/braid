import { chmod, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AgentOperation, AgentOperationStore } from '../../ports/agent-operations.js'

const ID = /^braid-[\w-]{1,120}$/u
/** Fleet keeps a message's receipt for longer than this; an older record can no longer be settled. */
const KEEP_MS = 7 * 86_400_000

function operation(value: unknown): AgentOperation | undefined {
  const v = value as Partial<AgentOperation> | null
  return typeof v?.id === 'string' &&
    ID.test(v.id) &&
    typeof v.source === 'string' &&
    typeof v.row === 'string' &&
    typeof v.title === 'string' &&
    (v.kind === 'answer' || v.kind === 'cancel') &&
    typeof v.at === 'string' &&
    Date.now() - Date.parse(v.at) < KEEP_MS
    ? (v as AgentOperation)
    : undefined
}

/** One owner-only file for each operation, so two open consoles never overwrite each other's. */
export function operationStore(
  directory = join(homedir(), '.local', 'state', 'braid', 'agent-operations'),
): AgentOperationStore {
  const path = (id: string): string => {
    if (!ID.test(id)) throw new Error('Invalid operation ID')
    return join(directory, `${id}.json`)
  }
  return {
    async list() {
      const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      const found = await Promise.all(
        names
          .filter((name) => name.endsWith('.json'))
          .map(async (name) => {
            try {
              const known = operation(JSON.parse(await readFile(join(directory, name), 'utf8')))
              if (known === undefined) await rm(join(directory, name), { force: true })
              return known
            } catch {
              return undefined
            }
          }),
      )
      return found
        .filter((item) => item !== undefined)
        .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
    },
    async save(item) {
      const target = path(item.id)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await chmod(directory, 0o700)
      const temporary = `${target}.${process.pid}.tmp`
      const file = await open(temporary, 'w', 0o600)
      try {
        await file.writeFile(JSON.stringify(item))
        await file.sync()
      } finally {
        await file.close()
      }
      await rename(temporary, target)
    },
    async remove(id) {
      await rm(path(id), { force: true })
    },
  }
}
