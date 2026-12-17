import { existsSync, readFileSync } from 'node:fs'
import { findPackageJSON } from 'node:module'
import { dirname, resolve } from 'node:path'
import { AgentSourceUnavailable } from '../../ports/agent-attention.js'
import { runSourceCommand, type AgentHost } from './commands.js'
import { installed } from './installed.js'

const repairBraid = 'npm i -g @tangle-network/braid'

/** Resolve the installed dependency's declared CLI. The operator's PATH can contain an older reader. */
function bundledReader(): string {
  const manifest = findPackageJSON('@tangle-network/harness-sessions', import.meta.url)
  if (manifest) {
    const { bin } = JSON.parse(readFileSync(manifest, 'utf8'))
    const cli = typeof bin === 'string' ? bin : bin?.['harness-sessions']
    if (typeof cli === 'string') {
      const path = resolve(dirname(manifest), cli)
      if (existsSync(path)) return path
    }
  }
  throw new Error('Missing bundled reader')
}

export async function readAttentionProgram(
  host: AgentHost,
  fleet: boolean,
  signal: AbortSignal,
): Promise<string> {
  const command = fleet ? 'fleet' : 'harness-sessions'
  const subcommand = fleet ? 'attention' : 'live'
  const bundled = !fleet && !host.ssh
  const repair = bundled
    ? repairBraid
    : fleet
      ? 'tangle-tools-deploy install'
      : 'npm i -g @tangle-network/harness-sessions'
  const missing = () => new AgentSourceUnavailable(command + ' not installed', repair)
  let program = command
  let args = [subcommand, '--json']
  if (bundled) {
    try {
      args = [bundledReader(), ...args]
    } catch {
      throw new AgentSourceUnavailable("Braid's bundled harness-sessions is missing", repair)
    }
    program = process.execPath
  } else if (!host.ssh && !installed(command)) {
    throw missing()
  } else if (host.ssh && !installed('ssh')) {
    throw new AgentSourceUnavailable('Local SSH client is unavailable')
  }
  const result = await runSourceCommand(host, program, args, { signal })
  if (result.code === 0) return result.output
  if (host.ssh && result.code === 255)
    throw new AgentSourceUnavailable(
      'SSH connection failed; check locally',
      'ssh -o BatchMode=yes ' + host.ssh + ' true',
    )
  if (result.code === 127) throw missing()
  if (result.unsupported)
    throw new AgentSourceUnavailable(command + ' has no ' + subcommand + ' command', repair)
  throw new AgentSourceUnavailable(command + ' ' + subcommand + ' exited ' + result.code)
}
