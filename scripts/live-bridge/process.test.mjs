import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { mock } from 'node:test'
import * as pty from 'node-pty'
import { runCommand } from './command.mjs'
import { managedSpawn, RpcSession, terminateProcess } from './process.mjs'
import {
  processTreeEnvironment,
  processTreeStatus,
  releaseProcessTree,
  sendTreeSignal,
  terminateTrackedProcessTree,
  trackProcessTree,
  waitForTreeGone,
} from './process-tree.mjs'

function waitForClose(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => child.once('close', resolve))
}

test('termination evidence marks a naturally exited process as unsignalled', async () => {
  const child = await managedSpawn(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore',
  })
  await waitForClose(child)

  const result = await terminateProcess(child, { termTimeoutMs: 100, killTimeoutMs: 100 })

  assert.equal(result.initialExited, true)
  assert.equal(result.termSent, false)
  assert.equal(result.killSent, false)
  assert.equal(result.cleanupStatus, 'already-exited')
})

test('termination evidence records signal-driven process-tree cleanup', async () => {
  const child = await managedSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  })

  const result = await terminateProcess(child, { termTimeoutMs: 1_000, killTimeoutMs: 60_000 })

  assert.equal(result.initialExited, false)
  assert.equal(result.initialTree.supported, true)
  assert.equal(result.initialTree.gone, false)
  assert.equal(result.termSent || result.killSent, true)
  assert.equal(result.exited, true)
  assert.equal(result.descendantsExited, true)
  assert.equal(result.descendantsVerified, true)
  assert.notEqual(result.cleanupStatus, 'already-exited')
})

test('tracked process-tree termination verifies absence without a child close event', async () => {
  const child = await managedSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  })

  const result = await terminateTrackedProcessTree(child, {
    termTimeoutMs: 1_000,
    killTimeoutMs: 60_000,
  })

  assert.equal(result.termSent || result.killSent, true)
  assert.equal(result.descendantsExited, true, JSON.stringify(result))
  assert.equal(result.descendantsVerified, true, JSON.stringify(result))
  assert.equal(result.tree.gone, true, JSON.stringify(result))
})

test('tracked PTY termination verifies the exact process group used by live proofs', {
  skip: process.platform === 'win32',
}, async () => {
  const tracked = processTreeEnvironment(process.env)
  const child = pty.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    cwd: process.cwd(),
    env: tracked.environment,
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
  })
  let exited = false
  const exit = new Promise((resolve) =>
    child.onExit(() => {
      exited = true
      resolve()
    }),
  )
  try {
    trackProcessTree(child, tracked.token)

    const result = await terminateTrackedProcessTree(child, {
      termTimeoutMs: 1_000,
      killTimeoutMs: 60_000,
    })

    assert.equal(result.termSent || result.killSent, true, JSON.stringify(result))
    assert.equal(result.descendantsExited, true, JSON.stringify(result))
    assert.equal(result.descendantsVerified, true, JSON.stringify(result))
    assert.equal(result.tree.gone, true, JSON.stringify(result))
  } finally {
    // A failed check must not leave the PTY open: node-pty keeps polling it and the test
    // process spins after its last test (#160). Kill the child's own group, then close the PTY.
    if (!exited) {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {}
      child.kill('SIGKILL')
      await Promise.race([exit, new Promise((resolve) => setTimeout(resolve, 5_000).unref())])
    }
    releaseProcessTree(child)
    child.destroy()
  }
})

test('timeout cleanup terminates a tracked descendant set', async () => {
  const result = await runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    cwd: process.cwd(),
    timeoutMs: 50,
  })

  assert.equal(result.timedOut, true)
  assert.equal(result.cleanupOk, true, JSON.stringify(result.termination))
  assert.equal(result.termination.descendantsExited, true)
  assert.equal(result.termination.descendantsVerified, true)
})

test('missing POSIX owner identity refuses cleanup', async () => {
  const child = { pid: undefined }
  const status = processTreeStatus(child)

  assert.equal(status.supported, false)
  assert.equal(status.gone, false)
  assert.match(
    status.reason,
    /lifecycle tracker|valid owner PID|Windows Job Object host process id/u,
  )
  assert.deepEqual(await waitForTreeGone(child, 0), status)
  const signal = await sendTreeSignal(child, 'SIGTERM')
  assert.equal(signal.sent, false)
  assert.equal(
    signal.method,
    process.platform === 'win32' ? 'windows-job-object-unavailable' : 'unavailable',
  )
})

test('detached descendants stay owned after their parent exits', {
  skip: process.platform !== 'linux',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-process-tree-'))
  const pidPath = join(root, 'detached.pid')
  let descendantPid
  try {
    const child = await managedSpawn(
      process.execPath,
      [
        '-e',
        [
          "import { spawn } from 'node:child_process'",
          "import { writeFileSync } from 'node:fs'",
          `const detached = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready')"], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })`,
          "detached.once('message', () => { writeFileSync(process.env.PID_PATH, String(detached.pid)); detached.disconnect(); detached.unref() })",
        ].join(';'),
      ],
      { cwd: root, env: { PID_PATH: pidPath }, stdio: 'ignore' },
    )
    await waitForClose(child)
    descendantPid = Number(await readFile(pidPath, 'utf8'))
    assert.ok(Number.isInteger(descendantPid) && descendantPid > 0)

    const observed = processTreeStatus(child)
    assert.equal(observed.supported, true, JSON.stringify(observed))
    assert.equal(observed.gone, false, JSON.stringify(observed))
    assert.equal(observed.escaped, true, JSON.stringify(observed))
    const stillRunning = await waitForTreeGone(child, 100)
    assert.equal(stillRunning.supported, true)
    assert.equal(stillRunning.gone, false)

    // killTimeoutMs bounds the wait, it does not pace it: a loaded host can take more than a second
    // to remove a killed process, so 1 s failed release gates at load 40 on 16 cores (braid#357).
    const termination = await terminateProcess(child, { termTimeoutMs: 100, killTimeoutMs: 60_000 })
    assert.equal(termination.descendantsExited, true, JSON.stringify(termination))
    assert.equal(termination.descendantsVerified, true, JSON.stringify(termination))
    assert.equal(await waitForTreeGone(child, 60_000).then((status) => status.gone), true)
  } finally {
    if (descendantPid !== undefined) {
      try {
        process.kill(descendantPid, 'SIGKILL')
      } catch {}
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('RPC stop cleanup proves terminal state and kills an unmarked process-group descendant', {
  skip: process.platform !== 'linux',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-rpc-stop-cleanup-'))
  const binary = join(root, 'rpc-child.mjs')
  const pidPath = join(root, 'descendant.pid')
  const source = `import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'

let buffer = ''
const run = { id: 'run-stop-proof', status: 'streaming' }
const emit = (value) => process.stdout.write(\`\${JSON.stringify(value)}\\n\`)
const state = () => emit({ type: 'state', state: { runs: [{ ...run }] } })
const respond = (request) => {
  if (request.command === 'initialize') {
    emit({ type: 'ack', requestId: request.requestId, command: request.command })
    state()
  } else if (request.command === 'cancel_run') {
    run.status = 'cancelled'
    emit({ type: 'ack', requestId: request.requestId, command: request.command })
    state()
  } else if (request.command === 'shutdown') {
    emit({ type: 'ack', requestId: request.requestId, command: request.command })
  }
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (;;) {
    const newline = buffer.indexOf('\\n')
    if (newline < 0) break
    const line = buffer.slice(0, newline)
    buffer = buffer.slice(newline + 1)
    if (line.length > 0) respond(JSON.parse(line))
  }
})
// Spawn during the run, while the RPC owner is alive and can establish lineage.
const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'inherit',
  env: Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'BRAID_PROCESS_TREE_TOKEN')),
})
descendant.unref()
descendant.once('spawn', () => writeFileSync(process.env.PID_PATH, String(descendant.pid)))
process.stdin.on('end', () => process.exit(0))
`
  await writeFile(binary, source, { mode: 0o700 })

  let session
  try {
    session = await RpcSession.create(binary, root, { PID_PATH: pidPath }, 60_000)
    session.send({ requestId: 'request-initialize', command: 'initialize' })
    await session.waitFor(
      'running terminal state',
      (candidate) =>
        candidate.type === 'state' && candidate.state?.runs?.[0]?.status === 'streaming',
    )

    session.send({
      requestId: 'request-cancel',
      operationId: 'op-live-required-cancel-stop-proof',
      command: 'cancel_run',
      params: { runId: 'run-stop-proof' },
    })
    const stopped = await session.waitFor(
      'cancelled terminal state',
      (candidate) =>
        candidate.type === 'state' && candidate.state?.runs?.[0]?.status === 'cancelled',
    )
    assert.equal(stopped.state.runs[0].id, 'run-stop-proof')
    // A group without a witnessed member cannot safely be signalled after its leader exits.
    // Observe the same unmarked descendant while its parent is still alive, then close the RPC.
    const descendantPid = Number(await readFile(pidPath, 'utf8'))
    assert.ok(processTreeStatus(session.child).pids?.includes(descendantPid))
    const closed = await session.close()
    assert.equal(closed.natural.cleanupStatus, 'still-running', JSON.stringify(closed))
    assert.equal(closed.termination.initialTree.processGroup, true, JSON.stringify(closed))
    assert.equal(closed.termination.termSignal?.method, 'process-group', JSON.stringify(closed))
    assert.equal(closed.termination.exited, true, JSON.stringify(closed))
    assert.equal(closed.termination.descendantsVerified, true, JSON.stringify(closed))
    assert.equal(closed.termination.tree.gone, true, JSON.stringify(closed))
    assert.equal(closed.exit.timeout, undefined, JSON.stringify(closed))
    assert.equal(closed.exit.code, 0, JSON.stringify(closed))
  } finally {
    try {
      const pid = Number(await readFile(pidPath, 'utf8'))
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL')
    } catch {}
    await session?.forceStop().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test('refuses to signal a reused process group without an observed owner', {
  skip: process.platform !== 'linux',
}, async () => {
  const child = await managedSpawn(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore',
  })
  await waitForClose(child)

  const groupSignals = []
  const originalKill = process.kill
  const killMock = mock.method(process, 'kill', (pid, signal) => {
    if (pid === -child.pid) {
      if (signal !== 0) groupSignals.push({ pid, signal })
      if (signal === 0) return true
      const error = new Error('group signal must not be attempted')
      error.code = 'EPERM'
      throw error
    }
    return originalKill.call(process, pid, signal)
  })
  try {
    const result = await terminateTrackedProcessTree(child, {
      termTimeoutMs: 100,
      killTimeoutMs: 100,
    })

    assert.equal(result.termSent, false, JSON.stringify(result))
    assert.equal(result.killSent, false, JSON.stringify(result))
    assert.equal(result.tree.supported, false, JSON.stringify(result))
    assert.match(result.tree.reason, /without an observed tracked member/u)
    assert.deepEqual(groupSignals, [])
  } finally {
    killMock.mock.restore()
  }
})

test('retains detached POSIX group ownership after leader exit and latches absence', async () => {
  const originalPlatform = process.platform
  const originalKill = process.kill
  const child = { pid: 42_424, exitCode: null, signalCode: null }
  let groupPresent = true
  const groupCalls = []

  Object.defineProperty(process, 'platform', { value: 'darwin' })
  const killMock = mock.method(process, 'kill', (pid, signal) => {
    if (pid !== -child.pid) return originalKill.call(process, pid, signal)
    groupCalls.push({ pid, signal })
    if (groupPresent) return true
    const error = new Error('process group is absent')
    error.code = 'ESRCH'
    throw error
  })
  try {
    trackProcessTree(child)
    assert.deepEqual(groupCalls, [{ pid: -child.pid, signal: 0 }])

    child.exitCode = 0
    const leaderExited = processTreeStatus(child)
    assert.equal(leaderExited.supported, true, JSON.stringify(leaderExited))
    assert.equal(leaderExited.gone, false, JSON.stringify(leaderExited))
    assert.deepEqual(leaderExited.roots, [])

    const signal = await sendTreeSignal(child, 'SIGKILL')
    assert.deepEqual(signal, { method: 'process-group', sent: true })

    groupPresent = false
    const gone = processTreeStatus(child)
    assert.equal(gone.supported, true, JSON.stringify(gone))
    assert.equal(gone.gone, true, JSON.stringify(gone))
    const callsAtAbsence = groupCalls.length

    groupPresent = true
    const reused = processTreeStatus(child)
    assert.equal(reused.supported, true, JSON.stringify(reused))
    assert.equal(reused.gone, true, JSON.stringify(reused))
    assert.deepEqual(await sendTreeSignal(child, 'SIGKILL'), {
      method: 'already-exited',
      sent: false,
    })
    assert.equal(groupCalls.length, callsAtAbsence)
    assert.deepEqual(
      groupCalls.filter(({ signal: value }) => value !== 0),
      [{ pid: -child.pid, signal: 'SIGKILL' }],
    )
  } finally {
    releaseProcessTree(child)
    killMock.mock.restore()
    Object.defineProperty(process, 'platform', { value: originalPlatform })
  }
})
