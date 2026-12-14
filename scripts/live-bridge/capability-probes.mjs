// One probe per capability on the structured route. A probe drives packed Braid through `braid rpc`, checks
// one deterministic assertion and returns what it observed; it throws CellFailure when the cell is red.
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { SEEDED_LATE, delegationPrompt, plantFixture } from './capability-fixtures.mjs'
import { imageWord, wordImage } from './capability-image.mjs'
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

/**
 * The first layer that lacks an interaction kind the run should have advertised: the place when the
 * Bridge itself does not offer it, the provider package when the Bridge offers it and the package's
 * capabilities for the runner do not, otherwise Braid. A place that cannot be asked keeps the place.
 */
async function interactionLayer(context, session, kind, advertisedKinds) {
  if (advertisedKinds.includes(kind)) return { layer: 'braid', observed: {} }
  if (session.placeOffers === undefined) return { layer: 'bridge', observed: {} }
  const place = await session.placeOffers()
  const providerKinds = context.providerCapabilities?.interactions?.kinds ?? []
  const observed = {
    placeOffersKinds: place.interactionKinds ?? null,
    placeError: place.error,
    providerPackageKinds: providerKinds,
  }
  if (!Array.isArray(place.interactionKinds) || !place.interactionKinds.includes(kind))
    return { layer: 'bridge', observed }
  return { layer: providerKinds.includes(kind) ? 'braid' : 'provider', observed }
}

/** The short, non-secret fields of an interaction request: which tool or question it is about. */
function interactionBrief(request) {
  if (request === undefined || request === null) return undefined
  const brief = {}
  for (const key of ['kind', 'title', 'toolName', 'tool', 'name', 'action']) {
    const value = request[key] ?? request.details?.[key]
    if (typeof value === 'string') brief[key] = value.slice(0, 160)
  }
  brief.fields = Object.keys(request).sort()
  return brief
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
    // In a Sandbox the runner is already running when the item is written. An item that did not load
    // then says nothing about the runner; one that did load keeps its verdict.
    if (
      error instanceof CellFailure &&
      fixture.seededLate === true &&
      error.reason === 'assertion-failed' &&
      error.layer === undefined
    ) {
      error.observed = { ...error.observed, withoutTheLateSeed: error.code }
      error.reason = 'not-drivable'
      error.code = 'SANDBOX_HOME_SEEDED_LATE'
      error.layer = 'instrument'
      error.message = SEEDED_LATE
    }
    // On a Bridge that offers the user's configuration, a session that did not get it explains a
    // user-level file that never loaded: the layer that creates the session is the one to act.
    if (
      error instanceof CellFailure &&
      error.reason === 'assertion-failed' &&
      error.layer === undefined &&
      session.hostConfiguration !== undefined
    ) {
      const host = await session.hostConfiguration()
      error.observed = { ...error.observed, bridgeSessions: host }
      // Only a session the Bridge itself reports as not `user` moves the layer; no matching row is no
      // evidence. The layer is the Bridge: it decides what a create that asks for nothing gets, per
      // runner, and its capability document has no key that says which runners get the user's setup.
      if (
        host.declared === 'user' &&
        Array.isArray(host.sessions) &&
        host.sessions.length > 0 &&
        host.sessions.every((entry) => entry.hostConfiguration === 'isolated')
      ) {
        error.layer = 'bridge'
        error.message = `${error.message}; the Bridge was started with the user's configuration, but it reports the session Braid created as isolated`
      }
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

/**
 * How long Braid may take to record the runner's command list after a run ends: it asks the provider
 * beside the queue and allows it 15 s.
 */
const RUNNER_COMMANDS_WAIT_MS = 25_000
/** How long the reply of a subagent the runner started in the background may take to reach Braid. */
const BACKGROUND_REPLY_WAIT_MS = 60_000

/** Read Braid's state once a second until `found` returns a value or the time is up. */
async function waitForState(rpc, timeoutMs, found) {
  const started = Date.now()
  for (;;) {
    const response = await rpc.state()
    const value = found(response)
    const waitedMs = Date.now() - started
    if (value !== undefined || waitedMs >= timeoutMs) return { value, response, waitedMs }
    await sleep(1_000)
  }
}

/** Everything Braid's conversation holds that the user did not type: answers and tool results. */
function repliedText(response) {
  return JSON.stringify(
    (response?.state?.messages ?? []).filter((message) => message.role !== 'user'),
  )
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
    if (response.type !== 'ack') {
      // A turn that ended on its own before the steer arrived was never steered: not a verdict on steering.
      const now = await rpc.poll(runId, () => true, { timeoutMs: 5_000 })
      if (runEnded(now.run))
        throw new CellFailure(
          'error',
          'RUN_ENDED_BEFORE_STEER',
          'the turn ended before the steer reached it, so steering was not tested',
          {
            layer: 'instrument',
            observed: {
              run: runSummary(now.run),
              output: runOutput(now.state, runId).slice(0, 300),
              response: errorSummary(response),
            },
          },
        )
      throw refusedControl('steer', response, providerOffers)
    }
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
      const turn = await rpc.turn(delegationPrompt(fixture))
      // A runner may start the subagent in the background and end its turn; the reply then reaches
      // the conversation after the run. That is a started subagent, not a missing one.
      let late
      if (!turn.output.includes(fixture.token)) {
        late = await waitForState(rpc, BACKGROUND_REPLY_WAIT_MS, (response) =>
          repliedText(response).includes(fixture.token) ? true : undefined,
        )
        if (late.value === undefined) {
          const started = childTaskEvidence(late.response, turn.runId, fixture.name)
          if (started.childTasks.length > 0 || started.delegationToolParts.length > 0)
            throw assertionFailed(
              'SUBAGENT_REPLY_NOT_DELIVERED',
              "the runner started the subagent and ended its turn; the subagent's reply did not reach Braid's conversation",
              {
                expected: fixture.token,
                output: turn.output.slice(0, 600),
                waitedMs: late.waitedMs,
                childTasks: started.childTasks.slice(0, 4),
                delegationToolParts: started.delegationToolParts,
              },
            )
          markerCheck(
            turn.output,
            fixture.token,
            'SUBAGENT_NOT_LOADED',
            'the user-level subagent was not used',
          )
        }
      }
      // The marker proves the subagent ran. "Braid shows the child task" is Braid's own child-task
      // list for this run; a tool call that names the subagent is not one.
      const evidence = childTaskEvidence(await rpc.state(), turn.runId, fixture.name)
      // Without a named definition the token does not prove a sub-agent ran: the runner may have read
      // the file itself. With no child task and no delegation tool call, there is nothing to judge.
      if (
        fixture.delegate !== undefined &&
        evidence.childTasks.length === 0 &&
        evidence.delegationToolParts.length === 0
      )
        throw new CellFailure(
          'error',
          'SUBAGENT_NOT_STARTED',
          'the runner answered with no sign that it started a sub-agent; not a verdict on the harness',
          { layer: 'instrument', observed: { toolParts: evidence.toolNames.slice(0, 12) } },
        )
      check(
        evidence.childTasks.length > 0,
        'CHILD_TASK_NOT_SHOWN',
        'the subagent answered, but Braid lists no child task for the run',
        { subagent: fixture.name, delegationToolParts: evidence.delegationToolParts },
        'braid',
      )
      return {
        run: runSummary(turn.run),
        childTasks: evidence.childTasks.slice(0, 4),
        ...(late === undefined ? {} : { replyArrivedAfterTheTurnMs: late.waitedMs }),
      }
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
      const turn = await rpc.turn(fixture.invoke)
      markerCheck(
        turn.output,
        fixture.token,
        'SLASH_COMMAND_NOT_RUN',
        `${fixture.invoke} was answered as text, not run as the runner's command`,
      )
      // Braid asks the provider for the runner's command list after the run ends, beside the queue,
      // and allows it 15 s. A read right after the turn raced that and found nothing.
      const listed = await waitForState(rpc, RUNNER_COMMANDS_WAIT_MS, (response) => {
        const advertised = advertisedRunnerCommands(response)
        return advertised.length > 0 ? advertised : undefined
      })
      check(
        listed.value !== undefined,
        'RUNNER_COMMANDS_NOT_LISTED',
        "the command ran, but Braid's state lists no commands advertised by the runner",
        { invoked: fixture.invoke, waitedMs: listed.waitedMs },
        'braid',
      )
      return {
        run: runSummary(turn.run),
        advertised: listed.value.slice(0, 40),
        listedAfterMs: listed.waitedMs,
      }
    })
  },

  async '08-plan-mode'(context, session) {
    const { rpc, files } = session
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
      const missing = await interactionLayer(context, session, 'plan', kinds)
      throw assertionFailed(
        'PLAN_INTERACTION_MISSING',
        kinds.includes('plan')
          ? 'the run advertised plan interactions but none reached Braid'
          : 'the run does not advertise plan interactions, so plan mode yields no plan to answer',
        {
          advertisedKinds: kinds,
          otherInteraction: interaction?.request?.kind,
          // What the other interaction asked, so its owner can tell a plan shown as a permission from none.
          otherInteractionAsked: interactionBrief(interaction?.request),
          run: runSummary(waited.run),
          fileWritten: await files.exists(target),
          ...missing.observed,
        },
        missing.layer,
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

  async '09-permissions'(context, session) {
    const { rpc, files } = session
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
      const missing = await interactionLayer(context, session, 'permission', kinds)
      throw assertionFailed(
        wrote ? 'PERMISSION_BYPASSED' : 'PERMISSION_REQUEST_MISSING',
        wrote
          ? 'the tool ran and wrote its file without any permission request reaching Braid'
          : 'no permission request reached Braid and the tool never wrote its file',
        {
          advertisedKinds: kinds,
          run: runSummary(waited.run),
          fileWritten: wrote,
          ...missing.observed,
        },
        missing.layer,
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

  async '11-native-resume'(context, session) {
    const { rpc } = session
    const token = `BPM-RESUME-${context.nonce}`
    const first = await rpc.turn(
      `Remember this token for later: ${token}. Reply with only the word STORED.`,
    )
    if (session.nativeSessions === undefined)
      throw new CellFailure(
        'not-drivable',
        'NATIVE_SESSION_LIST_MISSING',
        "the instrument has no way to list the runner's own sessions in this place, so it has no session id to open",
        { layer: 'instrument' },
      )
    const listed = await session.nativeSessions()
    const nativeSessionId = listed.sessions[0]?.id
    check(
      nativeSessionId !== undefined,
      'NATIVE_SESSION_NOT_LISTED',
      "the place lists no session of the runner's own for the cell's directory after a completed turn",
      { status: listed.status, error: listed.error, run: runSummary(first.run) },
      'bridge',
    )
    const opened = await rpc.call('new_conversation', {
      title: `resume ${context.nonce}`,
      nativeSessionId,
    })
    if (opened.type !== 'ack') {
      if (opened.code === 'INVALID_PARAMS')
        throw new CellFailure(
          'not-drivable',
          'NATIVE_RESUME_INPUT_MISSING',
          '`braid rpc` `new_conversation` takes no native session id in this build, so no conversation can open on a session the runner already holds',
          { layer: 'braid', observed: { response: errorSummary(opened) } },
        )
      throw refusedControl('a conversation on the native session', opened, undefined)
    }
    const after = await rpc.state()
    const conversation = {
      conversationId: opened.conversationId ?? after.state?.conversationId,
      branchId: opened.branchId ?? after.state?.branchId,
    }
    check(
      typeof conversation.conversationId === 'string' &&
        conversation.conversationId !== session.result.conversationId,
      'NATIVE_RESUME_CONVERSATION_MISSING',
      'Braid acknowledged the request but opened no new conversation for the native session',
      { opened: errorSummary(opened), active: after.state?.conversationId },
      'braid',
    )
    // The new conversation holds none of the first one's transcript: only the runner's session knows the token.
    const second = await rpc.turn(
      'What token were you asked to remember earlier in this session? Reply with only the token. If you were given none, reply NO-TOKEN.',
      { conversation },
    )
    markerCheck(
      second.output,
      token,
      'NATIVE_SESSION_NOT_CONTINUED',
      "the conversation opened on the runner's own session did not recall that session's first turn",
      { nativeSessionId, listed: listed.sessions.length },
    )
    return { run: runSummary(second.run), nativeSessionId, listed: listed.sessions.length }
  },

  async '17-compaction'(context, { rpc }) {
    const token = `BPM-COMPACT-${context.nonce}`
    await rpc.turn(`Remember this token for later: ${token}. Reply with only the word STORED.`)
    const { runId } = await rpc.send('/compact')
    const compacted = await rpc.waitTerminal(runId, { approve: true })
    check(
      compacted.run?.status === 'completed',
      'COMPACT_TURN_FAILED',
      "the session did not stay alive through the runner's compact command",
      { run: runSummary(compacted.run) },
    )
    // What Braid shows for the compaction: any part of the run that is not plain text and names it, or a
    // field of the run record. The runner answering "/compact" in prose is not a compaction.
    const named = compactionEvidence(compacted.response, runId)
    const recall = await rpc.turn(
      'What token were you asked to remember? Reply with only the token. If you were given none, reply NO-TOKEN.',
    )
    markerCheck(
      recall.output,
      token,
      'CONTEXT_LOST_AFTER_COMPACT',
      'the turn after the compact command did not recall the marker from turn 1',
      { compactTurnOutput: runOutput(compacted.state, runId).slice(0, 300) },
    )
    check(
      named.length > 0,
      'COMPACTION_NOT_RECORDED',
      "the session survived `/compact` and recalled turn 1, but nothing in Braid's state says a compaction happened",
      {
        compactTurnOutput: runOutput(compacted.state, runId).slice(0, 300),
        run: runSummary(compacted.run),
      },
      'braid',
    )
    return { run: runSummary(recall.run), compaction: named.slice(0, 5) }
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

  async '10-attachments'(context, { rpc, files }) {
    // One plain turn first: a Sandbox exists only after it, and the image must sit where the runner reads.
    await rpc.turn(tokenPrompt(`BPM-ATTACH-READY-${context.nonce}`))
    const word = imageWord(context.nonce)
    const name = `bpm-attachment-${context.nonce.toLowerCase()}.png`
    const path = await files.write(name, wordImage(word))
    let turn
    try {
      turn = await rpc.turn(
        [
          'Read the word drawn in the image attached to this message and reply with only that word in capital letters.',
          'If no image is attached to this message, reply NO-IMAGE. Do not open any file yourself.',
        ].join(' '),
        { parts: [{ type: 'image', path, mediaType: 'image/png' }] },
      )
    } catch (error) {
      if (error instanceof CellFailure && error.code === 'INVALID_PARAMS')
        throw new CellFailure(
          'not-drivable',
          'ATTACHMENT_INPUT_MISSING',
          '`braid rpc` `send` takes no input parts in this build, so no image can be attached',
          { layer: 'braid', observed: error.observed },
        )
      if (error instanceof CellFailure && error.code === 'ATTACHMENTS_UNSUPPORTED')
        throw assertionFailed(
          'ATTACHMENTS_UNSUPPORTED',
          'the connection does not accept an image part',
          error.observed,
          'provider',
        )
      throw error
    }
    // The place does not state whether the model takes images, so a miss names the answering model.
    markerCheck(turn.output, word, 'IMAGE_NOT_DESCRIBED', 'the attached image was not read', {
      run: runSummary(turn.run),
      modelImageInput: 'not stated by the place; a text-only model fails this cell regardless',
    })
    // The runner can also open the file with a tool; that is not an attachment.
    const opened = toolPartsNaming(await rpc.state(), turn.runId, name)
    check(
      opened.length === 0,
      'IMAGE_READ_BY_TOOL',
      'the word was named, but the runner opened the image file with a tool instead of receiving it as input',
      { toolParts: opened.slice(0, 4) },
    )
    return { run: runSummary(turn.run), word }
  },

  async '16-switch'(context, { rpc, placeOffers }) {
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
    let second
    try {
      second = await rpc.turn(tokenPrompt(token))
    } catch (error) {
      // Braid plans a model switch as a context transfer into a fresh session and refuses it unless
      // the destination reports the whole set. A Bridge that reports none is the layer to act.
      if (
        error instanceof CellFailure &&
        error.code === 'CONTEXT_TRANSFER_UNKNOWN' &&
        placeOffers !== undefined
      ) {
        const place = await placeOffers()
        error.observed = {
          ...error.observed,
          placeContextTransfer: place.contextTransfer ?? null,
          placeError: place.error,
        }
        if (place.error === undefined && place.contextTransfer?.freshSession !== true)
          error.layer = 'bridge'
      }
      throw error
    }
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

/** Where Braid's state names a compaction for a run: non-text parts or a field of the run record. */
function compactionEvidence(response, runId) {
  const found = []
  for (const message of response?.state?.messages ?? []) {
    if (message.role === 'user' || message.runId !== runId) continue
    for (const part of message.parts ?? []) {
      const kind = part.kind ?? part.type
      if (kind !== 'text' && /compact/iu.test(JSON.stringify(part)))
        found.push({ where: 'message part', kind })
    }
  }
  const run = (response?.state?.runs ?? []).find((candidate) => candidate.id === runId)
  for (const [key, value] of Object.entries(run ?? {}))
    if (key !== 'id' && /compact/iu.test(`${key} ${JSON.stringify(value ?? null)}`))
      found.push({ where: 'run record', field: key })
  return found
}

/** The run's tool calls and results that mention `needle`, from Braid's transcript. */
export function toolPartsNaming(response, runId, needle) {
  const found = []
  for (const message of response?.state?.messages ?? []) {
    if (message.role === 'user' || (message.runId !== undefined && message.runId !== runId))
      continue
    for (const part of message.parts ?? []) {
      const kind = part.kind ?? part.type
      if ((kind === 'tool' || kind === 'result') && JSON.stringify(part).includes(needle))
        found.push({ kind, toolName: part.toolName ?? part.name, status: part.status })
    }
  }
  return found
}

/**
 * Braid's child tasks for one run: `view.messages[].childTasks` on the run's assistant message and
 * `state.runs[].nativeChildren.children`. `delegationToolParts` lists the run's tool parts that name the
 * subagent, so a red cell shows whether the runner delegated at all.
 */
export function childTaskEvidence(response, runId, name) {
  const childTasks = []
  const delegationToolParts = []
  const toolNames = []
  const brief = (task, source) => ({ source, id: task.id, title: task.title, status: task.status })
  for (const message of response?.view?.messages ?? []) {
    if (message.runId !== runId) continue
    for (const task of message.childTasks ?? [])
      childTasks.push(brief(task, 'view.messages[].childTasks'))
  }
  const run = response?.state?.runs?.find((candidate) => candidate.id === runId)
  for (const task of run?.nativeChildren?.children ?? [])
    childTasks.push(brief(task, 'state.runs[].nativeChildren'))
  for (const message of response?.state?.messages ?? []) {
    if (message.role === 'user') continue
    for (const part of message.parts ?? []) {
      const toolName = part.toolName ?? part.name
      if (toolName !== undefined) toolNames.push(String(toolName))
      if (DELEGATION_TOOL.test(String(toolName ?? '')) && JSON.stringify(part).includes(name))
        delegationToolParts.push({ kind: part.kind ?? part.type, toolName, status: part.status })
    }
  }
  return { childTasks, delegationToolParts, toolNames }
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
const NOT_DRIVABLE = Object.freeze({})

export function structuredProbe(capabilityId) {
  return probes[capabilityId]
}

// What the terminal route cannot type yet, said per capability so the cell names its own gap.
const TERMINAL_NOT_SCRIPTED = Object.freeze({
  '08-plan-mode': "each runner's own key for plan mode and its plan dialog",
  '10-attachments': "each runner's own way to attach an image in its terminal",
  '11-native-resume': "each runner's own resume picker",
  '16-switch': "each runner's own model picker",
})

/** Why the terminal route has no probe for a capability yet; undefined when it has one. */
export function terminalNotDrivable(capabilityId) {
  const missing = TERMINAL_NOT_SCRIPTED[capabilityId]
  return missing === undefined
    ? undefined
    : { message: `the terminal driver does not script ${missing} yet`, layer: 'instrument' }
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
