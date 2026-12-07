// Diagnostic for braid#357: when cleanup reports a killed process still present, what state is it in?
// Prints only pids, /proc states and timings.
import { mkdtemp, readFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeArgv } from '../release/command-runner.mjs'
import { managedSpawn, terminateProcess } from './process.mjs'

const iterations = Number(process.env.PROBE_ITERATIONS ?? 20)

function procState(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const rest = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')
    return { state: rest[0], ppid: Number(rest[1]), pgid: Number(rest[2]) }
  } catch (error) {
    return { state: error?.code ?? 'unreadable' }
  }
}

function comm(pid) {
  try {
    return readFileSync(`/proc/${pid}/comm`, 'utf8').trim()
  } catch {
    return 'unreadable'
  }
}

async function follow(pid) {
  const samples = []
  const started = Date.now()
  for (const at of [0, 250, 1000, 3000, 10000]) {
    const wait = started + at - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    const s = procState(pid)
    samples.push(`${at}ms:${s.state}${s.ppid === undefined ? '' : `/ppid=${s.ppid}(${comm(s.ppid)})`}`)
    if (s.state === 'ENOENT') break
  }
  return samples.join(' ')
}

const waitForFile = async (path) => {
  for (let i = 0; i < 500; i += 1) {
    try {
      return await readFile(path, 'utf8')
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  throw new Error('pid file never appeared')
}

console.log(`PROBE pid1=${comm(1)} iterations=${iterations}`)
let liveBridgeFailures = 0
let releaseFailures = 0
for (let k = 0; k < iterations; k += 1) {
  // Scenario 1: scripts/live-bridge/process.test.mjs 'detached descendants stay owned after their parent exits'.
  const root = await mkdtemp(join(tmpdir(), 'braid-zombie-probe-'))
  const pidPath = join(root, 'detached.pid')
  const child = await managedSpawn(
    process.execPath,
    [
      '-e',
      [
        "import { spawn } from 'node:child_process'",
        "import { writeFileSync } from 'node:fs'",
        "const detached = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"], { detached: true, stdio: 'ignore' })",
        'detached.unref()',
        'writeFileSync(process.env.PID_PATH, String(detached.pid))',
        'setTimeout(() => process.exit(0), 200)',
      ].join(';'),
    ],
    { cwd: root, env: { PID_PATH: pidPath }, stdio: 'ignore' },
  )
  const descendant = Number(await waitForFile(pidPath))
  await new Promise((resolve) => (child.exitCode === null ? child.once('close', resolve) : resolve()))
  const termination = await terminateProcess(child, { termTimeoutMs: 100, killTimeoutMs: 1_000 })
  if (!termination.descendantsExited) {
    liveBridgeFailures += 1
    for (const pid of termination.tree?.pids ?? [descendant])
      console.log(`PROBE live-bridge iteration=${k} survivor=${pid} ${await follow(pid)}`)
  }
  try {
    process.kill(descendant, 'SIGKILL')
  } catch {}

  // Scenario 2: scripts/release/release-collector.test.mjs parent-exit cleanup.
  const pidFile = join(root, 'grandchild.pid')
  const parentExit = await executeArgv({
    file: process.execPath,
    args: [
      '-e',
      [
        "const { spawn } = require('node:child_process')",
        "const { writeFileSync } = require('node:fs')",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
        'child.unref()',
        'writeFileSync(process.argv[1], String(child.pid))',
      ].join(';'),
      pidFile,
    ],
    cwd: process.cwd(),
    environment: { PATH: process.env.PATH ?? '', NODE_ENV: 'test' },
  })
  if (!parentExit.cleanupConfirmed) {
    releaseFailures += 1
    const grandchild = Number(await readFile(pidFile, 'utf8'))
    console.log(`PROBE release iteration=${k} survivor=${grandchild} ${await follow(grandchild)}`)
    try {
      process.kill(grandchild, 'SIGKILL')
    } catch {}
  }
}
console.log(`PROBE_RESULT liveBridgeFailures=${liveBridgeFailures} releaseFailures=${releaseFailures} of ${iterations}`)
