/**
 * `braid rpc` writes every reply through BoundedOutputQueue and exits when output stays undrained
 * for 10 s. Three camera turns on 2026-12-15 exited that way while their reader kept up: the
 * replay held the thread past the deadline, and the deadline timer ran before the I/O callback
 * that reported the drain. This drives a real stdio channel to a child that reads everything.
 *
 * Kept as a focused test: the race needs a thread held for the whole 10 s deadline at an exact
 * moment, which a full `braid rpc` proof cannot place deterministically.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import test from 'node:test'
import { BoundedOutputQueue } from '../src/views/headless/bounded-output.js'

// A child's stdin is a socket pair whose kernel buffer size depends on the host (a 100 KiB write
// never filled it on a gate host), so the test fills it while the child does not read. What stays
// queued is then at most one chunk, which one write sends once the child has emptied the buffer.
const CHUNK = 'x'.repeat(64 * 1024)
const MAX_FILL_BYTES = 64 * 1024 * 1024
const HELD_MS = 10_500
const READER = [
  "process.on('SIGUSR2', () => process.stdin.on('data', () => {}))",
  'setInterval(() => {}, 1 << 30)',
  "process.stdout.write('ready\\n')",
].join('; ')

test('output a reader drained while the thread was held past the deadline is not a timeout', {
  timeout: 60_000,
}, async () => {
  const reader = spawn(process.execPath, ['-e', READER], { stdio: ['pipe', 'pipe', 'inherit'] })
  try {
    await once(reader.stdout, 'data')
    const queue = new BoundedOutputQueue(reader.stdin)
    let written: Promise<void> = Promise.resolve()
    for (let sent = 0; ; sent += CHUNK.length) {
      assert.ok(sent < MAX_FILL_BYTES, 'the channel never filled; the proof needs backpressure')
      written = queue.write(CHUNK)
      await new Promise((resolve) => setImmediate(resolve))
      if (reader.stdin.writableLength > 0) break
      await written
    }
    // The child starts reading and empties the buffer while the thread is busy past the deadline.
    reader.kill('SIGUSR2')
    const until = Date.now() + HELD_MS
    while (Date.now() < until) {
      // Hold the thread, as a long synchronous replay commit does.
    }
    await written
    queue.assertHealthy()
  } finally {
    reader.stdin.destroy()
    reader.kill()
    await once(reader, 'close')
  }
})
