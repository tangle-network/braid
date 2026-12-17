import { constants, accessSync, statSync } from 'node:fs'
import { basename, delimiter, isAbsolute, join } from 'node:path'

export function installedPath(command: string): string | undefined {
  if (isAbsolute(command)) return command
  if (basename(command) !== command) return undefined
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) continue
    const candidate = join(directory, command)
    try {
      if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {}
  }
  return undefined
}

export function installed(command: string): boolean {
  return installedPath(command) !== undefined
}
