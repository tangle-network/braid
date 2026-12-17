import { constants, accessSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

export function installed(command: string): boolean {
  return (process.env.PATH ?? '').split(delimiter).some((directory) => {
    if (!isAbsolute(directory)) return false
    try {
      accessSync(join(directory, command), constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}
