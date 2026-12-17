import { execFile, spawn } from 'node:child_process'
import { hostname } from 'node:os'
import { installedPath } from './installed.js'

export interface AgentHost {
  readonly place: string
  readonly ssh?: string
}

export function localAgentHost(): AgentHost {
  return { place: process.platform === 'darwin' ? 'mac' : hostname().toLowerCase() }
}

export function configuredHost(alias: string): AgentHost | undefined {
  return /^[a-zA-Z0-9][\w.-]{0,252}$/u.test(alias) ? { place: alias, ssh: alias } : undefined
}

export function commandLine(
  host: AgentHost,
  command: string,
  args: readonly string[],
  tty = false,
): [string, string[]] {
  const program = installedPath(host.ssh ? 'ssh' : command)
  if (!program) throw new Error('Command unavailable')
  if (!host.ssh) return [program, [...args]]
  // SSH transports one shell command. Quote every operand, including a fleet target.
  const quoted = [command, ...args].map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ')
  return [
    program,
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
): Promise<{ code: number; output: string; unsupported?: boolean }> {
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
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(new Error('Could not run source command'))
          return
        }
        // Report a missing capability only for recognized CLI usage errors. Never project stderr.
        const unsupported =
          error?.code === 2 &&
          (/^usage: harness-sessions read\b/imu.test(stderr) ||
            /argument [\w-]+: invalid choice: ['"]attention['"]/iu.test(stderr))
        resolve({
          code: typeof error?.code === 'number' ? error.code : 0,
          output: stdout,
          ...(unsupported ? { unsupported: true } : {}),
        })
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
