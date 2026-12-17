import { execFile, spawn } from 'node:child_process'
import { constants, accessSync } from 'node:fs'
import { hostname } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

export interface AgentHost {
  readonly place: string
  readonly ssh?: string
}

export function localAgentHost(): AgentHost {
  return { place: process.platform === 'darwin' ? 'mac' : hostname().toLowerCase() }
}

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

export function configuredHosts(): AgentHost[] {
  return [
    ...new Set(
      (process.env.BRAID_AGENT_HOSTS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ].map((ssh) => {
    if (!/^[a-zA-Z0-9][\w.-]{0,252}$/u.test(ssh))
      throw new Error('BRAID_AGENT_HOSTS requires comma-separated SSH host aliases')
    return { place: ssh, ssh }
  })
}

function commandLine(
  host: AgentHost,
  command: string,
  args: readonly string[],
  tty = false,
): [string, string[]] {
  if (!host.ssh) return [command, [...args]]
  // SSH transports one shell command. Quote every operand, including a fleet target.
  const quoted = [command, ...args].map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ')
  return [
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=4',
      ...(tty ? ['-t'] : ['-T']),
      '--',
      host.ssh,
      'export PATH="$HOME/.local/bin:$HOME/bin:$PATH"; exec ' + quoted,
    ],
  ]
}

export function runSourceCommand(
  host: AgentHost,
  command: string,
  args: readonly string[],
  options: {
    readonly signal?: AbortSignal
    readonly input?: string
    readonly timeout?: number
  } = {},
): Promise<{ code: number; output: string }> {
  const [program, argv] = commandLine(host, command, args)
  return new Promise((resolve, reject) => {
    const child = execFile(
      program,
      argv,
      {
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
        timeout: options.timeout ?? 20_000,
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout) => {
        if (error && typeof error.code !== 'number') reject(new Error(command + ' unavailable'))
        else resolve({ code: typeof error?.code === 'number' ? error.code : 0, output: stdout })
      },
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(options.input)
  })
}

export function openTerminal(
  host: AgentHost,
  program: string,
  argv: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  const [command, args] = commandLine(host, program, argv, true)
  return new Promise((resolve, reject) => {
    const env = { ...process.env }
    if (program === 'tmux') delete env.TMUX
    const child = spawn(command, args, { stdio: 'inherit', env })
    const terminate = () => {
      child.kill('SIGTERM')
    }
    if (signal.aborted) terminate()
    else signal.addEventListener('abort', terminate, { once: true })
    child.once('close', () => signal.removeEventListener('abort', terminate))
    child.once('error', () => reject(new Error('Could not open the terminal')))
    child.once('exit', (code, signal) => {
      if (code === 0 || code === 130 || signal === 'SIGINT') resolve('Returned from terminal')
      else reject(new Error('Terminal exited without completing the open'))
    })
  })
}
