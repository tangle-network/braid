import { constants, accessSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

export function installed(command: string): boolean {
  return (process.env.PATH ?? '').split(delimiter).some((directory) => {
    if (!isAbsolute(directory)) return false
    try {
      const candidate = join(directory, command)
      if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) return false
      accessSync(candidate, constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}
