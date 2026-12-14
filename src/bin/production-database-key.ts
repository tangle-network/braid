import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createHeadlessKeyFile } from '../adapters/credentials/headless-key.js'
import { createOperatingSystemCredentialStore } from '../adapters/credentials/os.js'
import { CredentialError } from '../ports/credentials.js'
import type { ProductionStartupLoadOptions } from './production-setup-types.js'

/** Where setup keeps the database key on a machine with no keyring: outside every project. */
export function defaultDatabaseKeyPath(environment: NodeJS.ProcessEnv = process.env): string {
  const configured = environment.XDG_CONFIG_HOME?.trim()
  const configHome =
    configured !== undefined && isAbsolute(configured) ? configured : join(homedir(), '.config')
  return join(configHome, 'braid', 'database.key')
}

async function keyringAnswers(): Promise<boolean> {
  try {
    return await createOperatingSystemCredentialStore().available()
  } catch {
    return false
  }
}

/**
 * The key file first-run setup offers to create, or undefined. Only on Linux, only when no keyring
 * answers, and only when the user gave no key file, saved key path or credential store: a machine
 * with a keyring keeps using it, and an explicit key source is never replaced.
 */
export async function plannedDatabaseKeyFile(
  options: ProductionStartupLoadOptions,
  savedKeyFile: string | undefined,
): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined
  if (
    options.databaseKeyFile !== undefined ||
    savedKeyFile !== undefined ||
    options.credentialStore !== undefined ||
    options.credentialContext !== undefined
  )
    return undefined
  if (await keyringAnswers()) return undefined
  return defaultDatabaseKeyPath()
}

/** The review line shown before the one confirm; nothing is written until then. */
export function databaseKeyNotice(path: string): string {
  return `No keyring on this machine: applying creates the database key at ${path}, readable only by you.`
}

const OTHER_KEY_FILE =
  'or start Braid with --database-key-file <a mode-0600 file outside this project>'

/** Each refusal names the command or choice that fixes it. */
function refusal(code: unknown, path: string, workspace: string): string {
  switch (code) {
    case 'HEADLESS_KEY_PERMISSIONS':
      return `${path} can be read by other users. Run: chmod 600 ${path}, then apply again, ${OTHER_KEY_FILE}.`
    case 'HEADLESS_KEY_SYMLINK':
      return `${path} is or passes through a symbolic link, and Braid keeps its key only in a regular file. Remove the link, then apply again, ${OTHER_KEY_FILE}.`
    case 'HEADLESS_KEY_OWNER':
      return `${path} belongs to another user. Remove it, then apply again, ${OTHER_KEY_FILE}.`
    case 'HEADLESS_KEY_IN_WORKSPACE':
      return `${path} is inside this project (${workspace}), where an agent could read it. Start Braid from your project folder instead, ${OTHER_KEY_FILE}.`
    default:
      return `${path} is not a usable Braid key file. Move it aside, then apply again, ${OTHER_KEY_FILE}.`
  }
}

/**
 * Creates (or reuses a valid) database key file for the confirmed setup. A refusal throws an error
 * whose message names its fix; the key value never reaches a message.
 */
export function ensureDatabaseKeyFile(path: string, workspace: string): string {
  const absolute = resolve(path)
  try {
    createHeadlessKeyFile(absolute, resolve(workspace))
    return absolute
  } catch (error) {
    const code = error instanceof CredentialError ? error.code : undefined
    throw new Error(
      `Setup did not create the database key. ${refusal(code, absolute, workspace)}`,
      { cause: error },
    )
  }
}
