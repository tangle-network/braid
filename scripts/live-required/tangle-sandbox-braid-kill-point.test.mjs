import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'

import {
  assertExclusiveResume,
  assertNonVacuousVisibleEvents,
  assertUniqueVisibleEvents,
  waitForKillPoint,
  workspaceToolEvents,
} from './tangle-sandbox-braid-stress-support.mjs'

const RUN = 'run-kill-point'
const HOLD_SECONDS = 4

/**
 * One scripted turn in the order Tangle Sandbox streams it for OpenCode: liveness pings while the
 * real shell command runs, then its settled tool part, the reply and the end together. OpenCode's
 * JSON stream names a tool only once it settles, so nothing reports the start of the command.
 */
function scriptedTurn() {
  const responses = []
  const emit = (kind, payload = {}) => {
    const providerSequence = responses.length + 1
    const id = String(providerSequence)
    responses.push({
      type: 'event',
      event: {
        kind,
        payload: { ...payload, runId: RUN, source: { eventId: id, cursor: id, providerSequence } },
      },
    })
  }
  const child = spawn('bash', ['-c', `sleep ${HOLD_SECONDS} && echo marker && echo done`], {
    stdio: 'ignore',
  })
  const ping = setInterval(() => emit('run.provider.event'), 250)
  const ended = once(child, 'exit').then(() => {
    clearInterval(ping)
    emit('run.part.updated', { part: { kind: 'tool-result' } })
    emit('run.text.delta')
    responses.push({ type: 'state', state: { runs: [{ id: RUN, status: 'completed' }] } })
  })
  return { responses, child, ended }
}

const localProbe = (command) =>
  new Promise((resolve) => {
    execFile('sh', ['-c', command], (_error, stdout) => resolve({ stdout }))
  })

test('the first process dies mid-command, so the fresh one receives the tool result and reply', async () => {
  const turn = scriptedTurn()
  try {
    await waitForKillPoint({ responses: turn.responses }, RUN, 30_000, {
      holdSeconds: HOLD_SECONDS,
      exec: localProbe,
    })
    const commandEnded = turn.child.exitCode !== null
    const acknowledged = [...turn.responses]
    await turn.ended
    const replayed = turn.responses.slice(acknowledged.length)

    const before = assertUniqueVisibleEvents(acknowledged, RUN, 'first process')
    const after = assertUniqueVisibleEvents(replayed, RUN, 'fresh process')
    assertNonVacuousVisibleEvents(before, 'pre-kill replay')
    assertNonVacuousVisibleEvents(after, 'fresh-process replay')
    assertExclusiveResume(before.keys, after.keys)
    assert.equal(workspaceToolEvents(after).length, 1)
    assert.equal(commandEnded, false)
  } finally {
    await turn.ended
  }
})

test('a command that already settled is refused as a kill point', async () => {
  const turn = scriptedTurn()
  await turn.ended
  await assert.rejects(
    waitForKillPoint({ responses: turn.responses }, RUN, 5_000, {
      holdSeconds: HOLD_SECONDS,
      exec: localProbe,
    }),
    /settled before the first Braid process could be killed/u,
  )
})
