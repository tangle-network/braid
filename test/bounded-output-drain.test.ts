/**
 * `braid rpc` writes every reply through BoundedOutputQueue and exits when output stays undrained
 * for 10 s. Three camera turns on 2026-12-15 exited that way while their reader kept up: the
 * replay held the thread past the deadline, and the deadline timer ran before the I/O callback
 * that reported the drain. This drives a real pipe to a child process that reads everything.
 *
 * Kept as a focused test: the race needs a thread held for the whole 10 s deadline at an exact
 * moment, which a full `braid rpc` proof cannot place deterministically.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import test from 'node:test'
import { BoundedOutputQueue } from '../src/views/headless/bounded-output.js'

// Linux pipes hold 64 KiB: the first write fills the pipe and leaves the rest queued, which the
// next poll writes at once once the reader has emptied the pipe.
const CHUNK = 'x'.repeat(100 * 1024)
const HELD_MS = 10_500

test('output a reader drained while the thread was held past the deadline is not a timeout', {
  timeout: 60_000,
}, async () => {
  const reader = spawn(
    process.execPath,
    ['-e', "process.stdout.write('ready\\n'); process.stdin.on('data', () => {})"],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  try {
    await once(reader.stdout, 'data')
    const queue = new BoundedOutputQueue(reader.stdin)
    const written = queue.write(CHUNK)
    // Let the queued write start and find the pipe full.
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(reader.stdin.writableNeedDrain, 'the pipe never filled; the proof needs backpressure')
    // The thread is busy for longer than the deadline while the child empties the pipe.
    const until = Date.now() + HELD_MS
    while (Date.now() < until) {
      // Hold the thread, as a long synchronous replay commit does.
    }
    await written
    queue.assertHealthy()
  } finally {
    reader.stdin.end()
    reader.kill()
    await once(reader, 'close')
  }
})
