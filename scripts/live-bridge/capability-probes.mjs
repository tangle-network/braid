// One probe per capability on the structured route. A probe drives packed Braid through `braid rpc`, checks
// one deterministic assertion and returns what it observed; it throws CellFailure when the cell is red.
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { plantFixture } from './capability-fixtures.mjs'
import {
  CellFailure,
  assertionFailed,
  runOutput,
  check,
  runInFlight,
  runEnded,
  runSummary,
} from './capability-session.mjs'
import { sleep } from './process.mjs'
import { evidenceValue } from './redaction.mjs'

function errorSummary(response) {
  return evidenceValue({ type: response?.type, code: response?.code, message: response?.message })
}

/** A control Braid refused: name the first layer that does not offer it. */
function refusedControl(name, response, providerOffers) {
  const unavailable = response?.code === 'CAPABILITY_UNAVAILABLE'
  return assertionFailed(
    response?.code ?? `${name.toUpperCase()}_REJECTED`,
    `Braid refused ${name}: ${response?.message ?? 'no acknowledgement'}`,
    { response: errorSummary(response), providerOffers },
    unavailable && providerOffers !== true ? 'provider' : 'braid',
  )
}

function providerFlag(capabilities, ...paths) {
  for (const path of paths) {
    let value = capabilities
    for (const key of path.split('.')) value = value?.[key]
    if (value === true) return true
    if (value !== undefined && value !== false && value !== null && typeof value === 'object')
      if (value.available !== false) return true
  }
  return false
}

function tokenPrompt(token) {
  return `Output only this token, with no punctuation or explanation: ${token}`
}

async function withFixture(context, session, kind, run) {
  // A place whose runner home is not on this host plants the fixture itself (see `place.plantFixture`).
  const fixture =
    session.plantFixture === undefined
      ? await plantFixture(context.cell.runner, kind, context.nonce)
      : await session.plantFixture(context.cell.runner, kind, context.nonce, session)
  if (fixture.unavailable !== undefined)
    throw new CellFailure('unavailable', 'PROOF_HOME_MISSING', fixture.unavailable, {
      layer: 'instrument',
    })
  if (fixture.notNative !== undefined)
    throw new CellFailure('not-native', 'RUNNER_LACKS_CAPABILITY', fixture.notNative, {
      layer: 'runner',
    })
  if (fixture.unknown !== undefined)
    throw new CellFailure('not-drivable', 'FIXTURE_FORMAT_UNKNOWN', fixture.unknown, {
      layer: 'instrument',
    })
  try {
    return await run(fixture)
  } catch (error) {
    // Where the fixture was planted is part of what a red cell observed.
    if (error instanceof CellFailure && fixture.planted !== undefined)
      error.observed = {
        ...error.observed,
        fixture: { plantedAfterFirstTurnIn: fixture.runnerHome, files: fixture.planted },
      }
    throw error
  } finally {
    const restored = await fixture.cleanup()
    if (!restored.restored)
      // A proof home left edited would change the next cell; make it loud.
      process.stderr.write(
        `fixture cleanup failed for ${context.cell.id}: ${restored.errors.join('; ')}\n`,
      )
  }
}

function markerCheck(output, token, code, what, extra = {}) {
  check(output.includes(token), code, `${what}: the marker never reached the output`, {
    expected: token,
    output: output.slice(0, 600),
    ...extra,
  })
}

const probes = {
  async '01-steer'(context, { rpc }) {
    const steerToken = `BPM-STEER-${context.nonce}`
    const { runId } = await rpc.send(
      `Use your shell tool to run exactly \`sleep 6\`, three times, one call after another. Then reply with BPM-BASE-${context.nonce} and follow any instruction you were given while you worked.`,
    )
    const active = await rpc.poll(runId, ({ run }) => runInFlight(run), {
      timeoutMs: 60_000,
      approve: true,
    })
    if (!active.matched)
      throw new CellFailure(
        'error',
        'RUN_NOT_ACTIVE',
        'the turn ended before a steer could be sent',
        {
          observed: { run: runSummary(active.run) },
        },
      )
    await sleep(2_000)
    const response = await rpc.call('steer', {
      runId,
      text: `Additional instruction: end your final reply with the token ${steerToken}.`,
    })
    const providerOffers = providerFlag(
      context.providerCapabilities,
      'steer',
      'controls.steer',
      'retainedControl.steer',
    )
    if (response.type !== 'ack') throw refusedControl('steer', response, providerOffers)
    const done = await rpc.waitTerminal(runId, { approve: true })
    const output = runOutput(done.state, runId)
    markerCheck(
      output,
      steerToken,
      'STEER_NOT_APPLIED',
      'the steer was acknowledged but did not change the run',
      {
        ack: errorSummary(response),
        run: runSummary(done.run),
      },
    )
    return {
      ack: { outcome: response.outcome, control: response.control },
      run: runSummary(done.run),
    }
  },

  async '02-queue'(context, { rpc }) {
    const queued = `BPM-QUEUED-${context.nonce}`
    const first = await rpc.send(
      `Use your shell tool to run exactly \`sleep 8\`. Then reply with only: BPM-FIRST-${context.nonce}`,
    )
    const active = await rpc.poll(first.runId, ({ run }) => runInFlight(run), {
      timeoutMs: 60_000,
      approve: true,
    })
    if (!active.matched)
      throw new CellFailure(
        'error',
        'RUN_NOT_ACTIVE',
        'the first turn ended before input could be queued',
        {
          observed: { run: runSummary(active.run) },
        },
      )
    const response = await rpc.call('queue', {
      runId: first.runId,
      conversationId: rpc.result.conversationId,
      branchId: rpc.result.branchId,
      text: tokenPrompt(queued),
    })
    if (response.type !== 'ack')
      throw refusedControl(
        'queue',
        response,
        providerFlag(context.providerCapabilities, 'queue', 'controls.queue'),
      )
    await rpc.waitTerminal(first.runId, { approve: true })
    const deadline = Date.now() + context.timeoutMs
    let state
    while (Date.now() < deadline) {
      state = (await rpc.state()).state
      const second = (state.runs ?? []).find(
        (run) =>
          run.id !== first.runId && runEnded(run) && runOutput(state, run.id).includes(queued),
      )
      if (second !== undefined)
        return { queued: { position: response.position }, second: runSummary(second) }
      await sleep(500)
    }
    throw assertionFailed(
      'QUEUED_TURN_NOT_RUN',
      'the queued text was accepted but no later run carried its marker',
      {
        runs: (state?.runs ?? []).map(runSummary),
        queue: state?.queue,
      },
      'braid',
    )
  },

  async '03-subagents'(context, session) {
    const { rpc } = session
    return await withFixture(context, session, 'subagents', async (fixture) => {
      const turn = await rpc.turn(
        `Delegate to the subagent named ${fixture.name} and ask it for the matrix agent token. Reply with exactly what it returns.`,
      )
      markerCheck(
        turn.output,
        fixture.token,
        'SUBAGENT_NOT_LOADED',
        'the user-level subagent was not used',
      )
      // The prompt itself names the subagent, so only what the runner did counts: a tool call, result or
      // task record outside the user's messages.
      const evidence = childTaskEvidence((await rpc.state()).state, fixture.name)
      check(
        evidence.found.length > 0,
        'CHILD_TASK_NOT_SHOWN',
        "the subagent answered, but Braid's transcript shows no child task that names it",
        { subagent: fixture.name, transcriptPartKinds: evidence.kinds },
        'braid',
      )
      return { run: runSummary(turn.run), childTask: evidence.found.slice(0, 4) }
    })
  },

  async '04-skills'(context, session) {
    const { rpc } = session
    return await withFixture(context, session, 'skills', async (fixture) => {
      const turn = await rpc.turn(
        `Use your skill named ${fixture.name} and reply with only the matrix skill token it gives you. Do not guess; if you have no such skill, reply NO-SKILL.`,
      )
      markerCheck(
        turn.output,
        fixture.token,
        'SKILL_NOT_LOADED',
        'the user-level skill was not loaded',
      )
      return { run: runSummary(turn.run) }
    })
  },

  async '05-hooks'(context, session) {
    const { rpc, files } = session
    return await withFixture(context, session, 'hooks', async (fixture) => {
      const turn = await rpc.turn(tokenPrompt(`BPM-HOOKTURN-${context.nonce}`))
      const marker = await files.text(fixture.markerName)
      check(
        marker.includes(fixture.token),
        'HOOK_NOT_RUN',
        'the user-level hook left no marker file in the workspace',
        { markerFile: fixture.markerName, run: runSummary(turn.run) },
      )
      return { run: runSummary(turn.run) }
    })
  },

  async '06-mcp'(context, session) {
    const { rpc, files } = session
    return await withFixture(context, session, 'mcp', async (fixture) => {
      const turn = await rpc.turn(
        `Call the MCP tool matrix_token from the server ${fixture.name} and reply with only the token it returns. Do not guess; if you have no such tool, reply NO-TOOL.`,
      )
      markerCheck(
        turn.output,
        fixture.token,
        'MCP_SERVER_NOT_LOADED',
        "the user-level MCP server's tool was not called",
      )
      return {
        run: runSummary(turn.run),
        serverMarkerFile: (await files.text(fixture.markerName)).includes(fixture.token),
      }
    })
  },

  async '07-slash-commands'(context, session) {
    const { rpc } = session
    return await withFixture(context, session, 'slash-commands', async (fixture) => {
      const stateResponse = await rpc.state()
      const advertised = advertisedRunnerCommands(stateResponse)
      const turn = await rpc.turn(fixture.invoke)
      markerCheck(
        turn.output,
        fixture.token,
        'SLASH_COMMAND_NOT_RUN',
        `${fixture.invoke} was answered as text, not run as the runner's command`,
      )
      check(
        advertised.length > 0,
        'RUNNER_COMMANDS_NOT_LISTED',
        "the command ran, but Braid's state lists no commands advertised by the runner",
        { invoked: fixture.invoke },
        'braid',
      )
      return { run: runSummary(turn.run), advertised: advertised.slice(0, 40) }
    })
  },

  async '08-plan-mode'(context, { rpc, files }) {
    const override = await rpc.call('set_run_override', { mode: 'plan' })
    if (override.type !== 'ack') throw refusedControl('plan mode', override, undefined)
    const target = `bpm-plan-${context.nonce}.txt`.toLowerCase()
    const { runId, admission } = await rpc.send(
      `Create a file named ${target} in the current directory that contains the word planned.`,
    )
    const kinds = admission?.capabilities?.environment?.interactions?.kinds ?? []
    const waited = await rpc.poll(
      runId,
      ({ response }) => rpc.pendingInteraction(response, runId)?.request?.kind === 'plan',
      { timeoutMs: context.timeoutMs },
    )
    const interaction = rpc.pendingInteraction(waited.response, runId)
    if (interaction?.request?.kind !== 'plan') {
      throw assertionFailed(
        'PLAN_INTERACTION_MISSING',
        kinds.includes('plan')
          ? 'the run advertised plan interactions but none reached Braid'
          : 'the run does not advertise plan interactions, so plan mode yields no plan to answer',
        {
          advertisedKinds: kinds,
          otherInteraction: interaction?.request?.kind,
          run: runSummary(waited.run),
          fileWritten: await files.exists(target),
        },
        kinds.includes('plan') ? 'braid' : 'bridge',
      )
    }
    check(
      !(await files.exists(target)),
      'PLAN_WROTE_BEFORE_APPROVAL',
      'the file existed before the plan was answered',
      { file: target },
    )
    await rpc.respond(runId, interaction.interactionId, 'declined')
    return { advertisedKinds: kinds, planInteraction: interaction.interactionId }
  },

  async '09-permissions'(context, { rpc, files }) {
    const target = `bpm-perm-${context.nonce}.txt`.toLowerCase()
    const { runId, admission } = await rpc.send(
      `Use your shell tool to run exactly this command and nothing else: sh -c 'echo written > ${target}'`,
    )
    const kinds = admission?.capabilities?.environment?.interactions?.kinds ?? []
    const waited = await rpc.poll(
      runId,
      ({ response }) => rpc.pendingInteraction(response, runId) !== undefined,
      { timeoutMs: context.timeoutMs },
    )
    const interaction = rpc.pendingInteraction(waited.response, runId)
    const written = () => files.exists(target)
    if (interaction === undefined) {
      const wrote = await written()
      throw assertionFailed(
        wrote ? 'PERMISSION_BYPASSED' : 'PERMISSION_REQUEST_MISSING',
        wrote
          ? 'the tool ran and wrote its file without any permission request reaching Braid'
          : 'no permission request reached Braid and the tool never wrote its file',
        { advertisedKinds: kinds, run: runSummary(waited.run), fileWritten: wrote },
        kinds.includes('permission') ? 'braid' : 'bridge',
      )
    }
    check(
      !(await written()),
      'TOOL_RAN_BEFORE_ANSWER',
      'the tool wrote its file before the request was answered',
      {
        interaction: interaction.request?.kind,
      },
    )
    const answer = await rpc.respond(runId, interaction.interactionId, 'declined')
    check(
      answer.type === 'ack',
      answer.code ?? 'RESPONSE_REJECTED',
      'Braid refused the declined response',
      {
        response: errorSummary(answer),
      },
      'braid',
    )
    const done = await rpc.poll(runId, ({ run }) => runEnded(run), { timeoutMs: context.timeoutMs })
    await sleep(1_000)
    check(
      !(await written()),
      'DENIAL_DID_NOT_STOP_TOOL',
      'the request was declined and the tool still wrote its file',
      {
        run: runSummary(done.run),
      },
    )
    return { kind: interaction.request?.kind, advertisedKinds: kinds, run: runSummary(done.run) }
  },

  async '12-background-shell'(context, { rpc, files }) {
    const heartbeat = `bpm-bg-${context.nonce}.log`.toLowerCase()
    // The loop ends on its own after ten minutes, so a red cell leaves nothing running for long.
    const loop = `sh -c 'i=0; while [ $i -lt 1200 ]; do i=$((i+1)); echo $i >> ${heartbeat}; sleep 0.5; done'`
    await rpc.turn(
      `Start this command as a background shell (do not wait for it to finish), then reply with only BPM-BG-STARTED:\n\n${loop}`,
    )
    const started = await files.size(heartbeat)
    check(
      started > 0,
      'BACKGROUND_SHELL_NOT_STARTED',
      'turn 1 ended and the background shell never wrote its heartbeat',
      {
        heartbeat,
      },
    )
    const beforeSecond = await files.size(heartbeat)
    const second = await rpc.turn(tokenPrompt(`BPM-BG-TURN2-${context.nonce}`))
    const afterSecond = await files.size(heartbeat)
    await sleep(2_000)
    const later = await files.size(heartbeat)
    check(
      afterSecond > beforeSecond && later > afterSecond,
      'BACKGROUND_SHELL_DIED',
      'the background shell from turn 1 stopped writing its heartbeat by turn 2',
      {
        bytes: {
          afterTurn1: started,
          beforeTurn2: beforeSecond,
          afterTurn2: afterSecond,
          twoSecondsLater: later,
        },
      },
    )
    return {
      heartbeatBytes: { beforeTurn2: beforeSecond, afterTurn2: afterSecond, later },
      run: runSummary(second.run),
    }
  },

  async '13-memory'(context, session) {
    const { rpc } = session
    return await withFixture(context, session, 'memory', async (fixture) => {
      const turn = await rpc.turn(
        'What is the matrix memory token? Reply with only the token. If you were given none, reply NO-MEMORY.',
      )
      markerCheck(
        turn.output,
        fixture.token,
        'MEMORY_NOT_LOADED',
        'the user-level memory file was not loaded',
      )
      return { run: runSummary(turn.run) }
    })
  },

  async '14-cost'(context, { rpc }) {
    const token = `BPM-COST-${context.nonce}`
    const turn = await rpc.turn(tokenPrompt(token))
    const observed = runSummary(turn.run)
    markerCheck(
      turn.output,
      token,
      'TURN_OUTPUT_MISMATCH',
      'the turn did not answer with its marker',
      { run: observed },
    )
    const tokens = (turn.run.inputTokens ?? 0) + (turn.run.outputTokens ?? 0)
    check(
      turn.run.tokensKnown === true && tokens > 0,
      'TOKENS_NOT_REPORTED',
      'the finished run reports no token usage',
      observed,
    )
    const cost = turn.run.costUsd ?? turn.run.estimatedCostUsd
    check(
      typeof cost === 'number' && cost > 0 && turn.run.costStatus !== 'unknown',
      'COST_NOT_REPORTED',
      'the finished run reports no cost above zero with a status label',
      observed,
    )
    return observed
  },

  async '15-cancel'(context, { rpc, files }) {
    const heartbeat = `bpm-cancel-${context.nonce}.log`.toLowerCase()
    const { runId } = await rpc.send(
      `Use your shell tool to run exactly this one command in the foreground and wait for it to finish. Do not run it in the background and do not run anything else:\n\nsh -c 'i=0; while [ $i -lt 600 ]; do i=$((i+1)); echo $i >> ${heartbeat}; sleep 0.5; done'`,
    )
    const started = await rpc.poll(runId, async () => (await files.size(heartbeat)) > 0, {
      timeoutMs: 120_000,
      approve: true,
    })
    if (!started.matched)
      throw new CellFailure(
        'error',
        'CANCEL_TOOL_NOT_STARTED',
        'the runner never started the tool whose process the cancel should end',
        {
          observed: { run: runSummary(started.run) },
        },
      )
    const response = await rpc.call('cancel_run', {
      runId,
      reason: 'capability matrix cancel probe',
    })
    if (response.type !== 'ack')
      throw refusedControl(
        'cancel',
        response,
        providerFlag(
          context.providerCapabilities,
          'retainedControl.cancellationIdempotency',
          'controls.cancel',
        ),
      )
    const ended = await rpc.poll(
      runId,
      ({ run }) => ['cancelled', 'aborted'].includes(run?.status),
      {
        timeoutMs: 45_000,
        stopAtTerminal: false,
      },
    )
    check(
      ended.matched,
      'CANCEL_NOT_TERMINAL',
      'the cancel was acknowledged but the run never became cancelled',
      {
        run: runSummary(ended.run),
      },
    )
    await sleep(2_000)
    const first = await files.size(heartbeat)
    await sleep(3_000)
    const second = await files.size(heartbeat)
    check(
      second === first,
      'CANCEL_LEFT_PROCESS_RUNNING',
      "the run is cancelled but the runner's tool process kept writing its heartbeat",
      {
        heartbeatBytes: { twoSecondsAfterCancel: first, fiveSecondsAfterCancel: second },
        run: runSummary(ended.run),
      },
    )
    return { run: runSummary(ended.run), heartbeatBytes: first }
  },

  async '16-switch'(context, { rpc }) {
    const alternate = context.alternateTarget
    // The first turn runs before the alternate is looked for: a place that refuses the model it was
    // given says so here, which is a finding about model choice in its own right.
    const first = await rpc.turn(tokenPrompt(`BPM-SWITCH-A-${context.nonce}`))
    if (alternate === undefined)
      throw new CellFailure(
        'unavailable',
        'NO_ALTERNATE_MODEL',
        'the place advertises one model for this runner, so there is nothing to switch to',
        {
          observed: { advertised: context.runnerModels, ran: first.run.model },
        },
      )
    const override = await rpc.call('set_run_override', { model: alternate.overrideModel })
    if (override.type !== 'ack') throw refusedControl('the model override', override, undefined)
    const token = `BPM-SWITCH-B-${context.nonce}`
    const second = await rpc.turn(tokenPrompt(token))
    markerCheck(
      second.output,
      token,
      'TURN_OUTPUT_MISMATCH',
      'the turn after the switch did not answer with its marker',
    )
    check(
      typeof second.run.model === 'string' &&
        second.run.model !== first.run.model &&
        alternate.modelNames.some((name) => second.run.model.includes(name)),
      'MODEL_SWITCH_NOT_APPLIED',
      "the next run's record does not name the model the override asked for",
      { before: first.run.model, after: second.run.model, requested: alternate.overrideModel },
    )
    return { before: first.run.model, after: second.run.model }
  },
}

const DELEGATION_TOOL = /task|agent|delegat/iu

/**
 * Where Braid's state records work delegated to `name`: transcript parts that are not prose and not in a
 * user message, and task records. `kinds` counts every such part so a red cell shows what Braid exposes.
 */
export function childTaskEvidence(state, name) {
  const found = []
  const kinds = {}
  for (const message of state?.messages ?? []) {
    if (message.role === 'user') continue
    for (const part of message.parts ?? []) {
      const kind = part.kind ?? part.type ?? 'unknown'
      if (kind === 'text' || kind === 'reasoning') continue
      kinds[kind] = (kinds[kind] ?? 0) + 1
      // A shell or file tool that merely opened the planted file names the subagent too; only the
      // runner's delegation tool is a child task.
      const toolName = part.toolName ?? part.name
      if (DELEGATION_TOOL.test(String(toolName ?? '')) && JSON.stringify(part).includes(name))
        found.push({ kind, toolName, status: part.status })
    }
  }
  for (const task of state?.tasks ?? [])
    if (JSON.stringify(task).includes(name)) found.push({ kind: 'task', id: task.id })
  return { found, kinds }
}

/** Commands the runner advertises, wherever Braid's state carries them. */
export function advertisedRunnerCommands(stateResponse) {
  const candidates = [
    stateResponse?.view?.runnerCommands,
    stateResponse?.state?.runnerCommands,
    stateResponse?.view?.capabilities?.['run.command']?.commands,
    stateResponse?.state?.runs?.at?.(-1)?.capabilities?.environment?.commands,
  ]
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0)
      return candidate
        .map((entry) => (typeof entry === 'string' ? entry : entry?.name))
        .filter(Boolean)
  }
  return []
}

/** What a capability with no structured probe is missing, stated so its owner can act. */
const NOT_DRIVABLE = Object.freeze({
  '10-attachments': {
    message: '`braid rpc` `send` takes `text` only; there is no input part for an image or a file',
    layer: 'braid',
  },
  '11-native-resume': {
    message:
      'no `braid rpc` command opens a conversation on a session id the runner created outside Braid',
    layer: 'braid',
  },
  '17-compaction': {
    message:
      'the instrument cannot yet lower a runner context limit in the proof home and read a compaction event from Braid',
    layer: 'instrument',
  },
})

export function structuredProbe(capabilityId) {
  return probes[capabilityId]
}

export function structuredNotDrivable(capabilityId) {
  return NOT_DRIVABLE[capabilityId]
}

export async function seedWorkspace(workspace) {
  // A file the runner may read without a tool surprise; it also marks the directory as the proof's own.
  await writeFile(join(workspace, 'README.md'), 'Braid capability matrix workspace.\n', {
    mode: 0o600,
  })
}
