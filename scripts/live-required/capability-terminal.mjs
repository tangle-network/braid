// The capability matrix's terminal route: packed Braid's own TUI in a pseudo-terminal, the runner's native
// terminal opened with `/interactive`, keys typed as a person types them, and Braid's recorded state as the
// journal. A terminal cell is green only when the runner's screen and Braid's journal both show the turn.
import { join } from 'node:path'
import { readFreshStateFrame, stateFrameVersion } from '../interface-state-frame.mjs'
import { delegationPrompt, plantFixture } from '../live-bridge/capability-fixtures.mjs'
import {
  CellFailure,
  check,
  MODEL_BUDGET_REFUSAL,
  runSummary,
} from '../live-bridge/capability-session.mjs'
import { sleep } from '../live-bridge/process.mjs'
import { createPty, occurrences, waitForValue } from './interactive-terminal.mjs'
import { exactControlRef } from './tangle-sandbox-braid-stress-support.mjs'

const DETACH = '\u001d'
const REFUSED = /This action is unavailable with the selected connection/iu
const COMPOSER = /type \/ for/iu
// `createPty` reads a runner's idle screen only for these two; the matrix waits on markers instead, so the
// other runners borrow Pi's reader and never call it.
const SCREEN_STATE_RUNNERS = new Set(['pi', 'claude-code'])
const JOURNAL_WAIT_MS = 30_000
// A runner that has no such skill or tool says so within a turn; the cell does not wait its whole budget.
const MARKER_WAIT_MS = 120_000
// The runners' own wording for a permission dialog. A footer that only names a permission mode must not
// match, so the list holds whole dialog phrases.
const PERMISSION_DIALOG =
  /Do you want to (?:proceed|create|make|run|allow)|Would you like to run|Allow (?:command|once|this)|Permission required/iu
// What a runner prints when it compacts; the typed `/compact` itself does not match.
const COMPACTION_SHOWN = /compact(?:ed|ion|ing)/iu

// A runner's own notice that waits for Enter before it goes on (Claude Code's notice about auto mode
// behind a gateway, for one). A person reads it and presses Enter; the cell records that it did.
const RUNNER_NOTICE = /Enter to continue\s*·\s*Esc to cancel/iu

// What the terminal wrote since `from`, without its control sequences: the screen shows where the
// terminal ended, this shows whether a typed line was ever drawn on the way there.
const CONTROL_SEQUENCE = new RegExp(
  [
    '\\u001b\\[[0-9;?<>=]*[ -/]*[@-~]',
    '\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)',
    '\\u001b[()*+][0-9A-Za-z]',
    '\\u001b[@-Z\\\\-_]',
    '[\\u0000-\\u0008\\u000b-\\u001a\\u001c-\\u001f]',
  ].join('|'),
  'gu',
)

function drawnSince(runtime, from) {
  return runtime.output.slice(from).replace(CONTROL_SEQUENCE, '').replace(/\s+/gu, ' ').slice(-700)
}

function screenTail(runtime) {
  return runtime.screen
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .slice(-14)
    .join('\n')
    .slice(-1_200)
}

/** One terminal cell's hands and eyes: Braid's composer first, then the runner's own terminal. */
export class TerminalCell {
  constructor(runtime, { timeoutMs, recordPath }) {
    this.runtime = runtime
    this.timeoutMs = timeoutMs
    this.recordPath = recordPath
    this.attached = false
    this.notices = []
    this.noticeAt = 0
  }

  /** Press Enter on a runner's notice that waits for it, at most once every five seconds. */
  continuePastNotice() {
    const screen = this.runtime.screen
    if (!this.attached || !RUNNER_NOTICE.test(screen) || PERMISSION_DIALOG.test(screen)) return
    if (Date.now() - this.noticeAt < 5_000) return
    this.noticeAt = Date.now()
    const tail = screenTail(this.runtime)
    this.notices.push((Array.isArray(tail) ? tail.join('\n') : String(tail)).slice(-600))
    this.runtime.write('\r')
  }

  async #waitForMarker(what, marker, before, from = this.runtime.output.length) {
    try {
      await waitForValue(
        what,
        async () => {
          await this.runtime.answerWorkspaceTrust()
          this.continuePastNotice()
          if (REFUSED.test(this.runtime.screen)) {
            const screen = screenTail(this.runtime)
            // Nothing was opened: close Braid's notice so the composer is back before the process ends.
            this.attached = false
            this.runtime.write('\u001b')
            throw new CellFailure(
              'unavailable',
              'INTERACTIVE_UNAVAILABLE',
              'Braid refused `/interactive`: this connection offers no native terminal for the runner',
              { layer: 'braid', observed: { screen } },
            )
          }
          // The raw stream can split a word with cursor moves; the rendered screen cannot.
          return (
            occurrences(this.runtime.output, marker) > before ||
            this.runtime.screen.includes(marker)
          )
        },
        Math.min(this.timeoutMs, MARKER_WAIT_MS),
      )
    } catch (error) {
      if (error instanceof CellFailure) throw error
      // The runner prints its model route's refusal on its own screen; no turn ran, so no verdict.
      const shown = `${this.runtime.screen}\n${this.runtime.output}`
      if (MODEL_BUDGET_REFUSAL.test(shown))
        throw new CellFailure(
          'error',
          'MODEL_BUDGET_REACHED',
          `no verdict (${what}): the model route refused the turn for its daily budget`,
          { layer: 'instrument', observed: { screen: screenTail(this.runtime) } },
        )
      throw new CellFailure(
        'assertion-failed',
        'TERMINAL_MARKER_MISSING',
        `${what}: the marker never appeared on the terminal`,
        {
          observed: {
            expected: marker,
            screen: screenTail(this.runtime),
            drawnSinceTyped: drawnSince(this.runtime, from),
          },
        },
      )
    }
  }

  /** Type `/interactive <prompt>` at Braid's composer and wait until the runner's terminal writes `marker`. */
  async open(prompt, marker) {
    const before = occurrences(this.runtime.output, marker)
    const from = this.runtime.output.length
    const revision = this.runtime.terminalOutputRevision
    // Text first, Enter once it has rendered: one write lets the slash-command menu take the Enter.
    this.runtime.write(`/interactive ${prompt}`)
    await this.runtime.waitForTerminalQuiescence(this.timeoutMs, revision)
    this.runtime.write('\r')
    this.attached = true
    await this.#waitForMarker("the runner's first answer in its own terminal", marker, before, from)
  }

  /** Type a line into the runner's terminal and wait for `marker`. */
  async say(text, marker) {
    const before = occurrences(this.runtime.output, marker)
    const from = this.runtime.output.length
    await this.runtime.submit(text)
    await this.#waitForMarker("the runner's answer in its own terminal", marker, before, from)
  }

  /** Type a line into the runner's terminal and return at once, without waiting for an answer. */
  async type(text) {
    await this.runtime.submit(text)
  }

  /** Press keys without Enter. */
  press(keys) {
    this.runtime.write(keys)
  }

  /** What the terminal has written since `mark` (a value of `this.runtime.output.length`). */
  since(mark) {
    return this.runtime.output.slice(mark)
  }

  /** How often `marker` has been written so far; pass it to `expect` to wait for one more. */
  seen(marker) {
    return occurrences(this.runtime.output, marker)
  }

  /** Wait for `marker` to be written once more than `before`, without typing anything. */
  async expect(what, marker, before) {
    await this.#waitForMarker(what, marker, before)
  }

  /** Leave the runner's terminal the way a person does and wait for Braid's composer. */
  async detach() {
    if (!this.attached) return
    this.runtime.write(DETACH)
    this.attached = false
    await waitForValue(
      "Braid's composer after leaving the runner's terminal",
      () => COMPOSER.test(this.runtime.screen),
      Math.min(this.timeoutMs, 30_000),
    ).catch(() => undefined)
  }

  /** Braid's state as it records it now (the same frame `--record-state` writes on request). */
  async frame() {
    const framePath = `${this.recordPath}.frame`
    const previous = await stateFrameVersion(framePath)
    process.kill(this.runtime.child.pid, 'SIGUSR2')
    return await waitForValue(
      'a Braid state frame',
      () => readFreshStateFrame(framePath, previous),
      Math.min(this.timeoutMs, 20_000),
    )
  }

  /**
   * Wait until Braid's journal shows `marker` outside the user's own messages, and return that frame.
   * The observer stream trails the terminal, so this polls for a bounded time before it says no.
   */
  async journal(marker) {
    const deadline = Date.now() + JOURNAL_WAIT_MS
    let frame
    for (;;) {
      frame = await this.frame()
      const answers = (frame?.state?.messages ?? []).filter((message) => message.role !== 'user')
      if (JSON.stringify(answers).includes(marker)) return frame
      if (Date.now() >= deadline) break
      await sleep(1_000)
    }
    const runs = frame?.state?.runs ?? []
    throw new CellFailure(
      'assertion-failed',
      'JOURNAL_TURN_MISSING',
      "the runner answered in its own terminal, but Braid's journal does not show the turn",
      {
        observed: {
          expected: marker,
          runs: runs.map((run) => runSummary(run)).slice(-3),
          messages: (frame?.state?.messages ?? []).length,
          markerAnywhereInFrame: JSON.stringify(frame ?? {}).includes(marker),
        },
      },
    )
  }
}

const seedPrompt = (seed) => `Reply with exactly the uppercase version of ${seed} and nothing else.`

function fixtureGap(fixture) {
  if (fixture.unavailable !== undefined)
    return new CellFailure('unavailable', 'PROOF_HOME_MISSING', fixture.unavailable, {
      layer: 'instrument',
    })
  if (fixture.notNative !== undefined)
    return new CellFailure('not-native', 'RUNNER_LACKS_CAPABILITY', fixture.notNative, {
      layer: 'runner',
    })
  if (fixture.unknown !== undefined)
    return new CellFailure('not-drivable', 'FIXTURE_FORMAT_UNKNOWN', fixture.unknown, {
      layer: 'instrument',
    })
  return undefined
}

/**
 * Put one user-level file where the runner's terminal can find it, then run the probe.
 *
 * On the Bridge the file goes into the proof home on this host before the terminal starts. In a Sandbox
 * `/interactive` creates the Sandbox and starts the runner in one step (a turn from Braid's composer gets
 * a different Sandbox), so the file can only be copied in once the terminal is open. A runner that picks
 * it up anyway is green; one that does not is not a verdict, because it never saw the file at its start.
 */
async function withTerminalFixture(context, tui, prepared, kind, run) {
  const { runner, place } = context.cell
  let fixture
  let files = prepared.files
  let seededLate = false
  if (place === 'bridge') {
    fixture = await plantFixture(runner, kind, context.nonce)
  } else {
    const seed = `bpm-open-${context.nonce.toLowerCase()}`
    await tui.open(seedPrompt(seed), seed.toUpperCase())
    const frame = await tui.frame()
    const opened = frame.state.runs.at(-1)
    const sandbox = exactControlRef(opened?.controlRef)
    fixture = await prepared.plantAt(sandbox, runner, kind, context.nonce, opened?.id)
    files = prepared.filesAt(sandbox, opened?.id)
    seededLate = true
  }
  const gap = fixtureGap(fixture)
  if (gap !== undefined) throw gap
  try {
    return await run(fixture, files)
  } catch (error) {
    if (error instanceof CellFailure) {
      if (fixture.planted !== undefined)
        error.observed = {
          ...error.observed,
          fixture: {
            copiedInto: fixture.runnerHome,
            ...(fixture.homes === undefined ? {} : { homes: fixture.homes }),
            files: fixture.planted,
            when: seededLate
              ? "after the runner's terminal started"
              : 'before the terminal started',
          },
        }
      if (seededLate && error.reason === 'assertion-failed' && error.layer === undefined) {
        error.observed = { ...error.observed, withoutTheLateSeed: error.code }
        error.reason = 'not-drivable'
        error.code = 'TERMINAL_HOME_SEEDED_LATE'
        error.layer = 'instrument'
        error.message = [
          (fixture.homes?.runnerOwn?.length ?? 0) > 0
            ? "the file reached the runner's own home after the runner's terminal had started"
            : "the file was seeded in the Sandbox user's home, outside the runner's own home,",
          'and the runner did not pick it up; a verdict needs the item in the run before',
          '`/interactive` starts the runner, through the profile Braid sends or the workspace',
        ].join(' ')
      }
    }
    throw error
  } finally {
    const restored = await fixture.cleanup()
    if (!restored.restored)
      process.stderr.write(
        `fixture cleanup failed for ${context.cell.id}: ${restored.errors.join('; ')}\n`,
      )
  }
}

/** Send `prompt` to the runner's terminal, opening it first when it is not open yet. */
async function prompted(tui, prompt, marker, code, message) {
  try {
    if (tui.attached) await tui.say(prompt, marker)
    else await tui.open(prompt, marker)
  } catch (error) {
    if (error instanceof CellFailure && error.code === 'TERMINAL_MARKER_MISSING') {
      error.code = code
      error.message = message
    }
    throw error
  }
}

/** A user-level file whose token the runner can only know by loading it: prompt, screen, journal. */
function fixtureProbe(kind, code, message, prompt) {
  return async (context, tui, prepared) =>
    await withTerminalFixture(context, tui, prepared, kind, async (fixture) => {
      await prompted(tui, prompt(fixture), fixture.token, code, message)
      const frame = await tui.journal(fixture.token)
      return { run: runSummary(frame.state.runs.at(-1)) }
    })
}

const probes = {
  async '01-steer'(context, tui, prepared) {
    const seed = `bpm-first-${context.nonce.toLowerCase()}`
    await tui.open(seedPrompt(seed), seed.toUpperCase())
    const frame = await tui.journal(seed.toUpperCase())
    const run = frame.state.runs.at(-1)
    const steerSeed = `bpm-steer-${context.nonce.toLowerCase()}`
    const marker = steerSeed.toUpperCase()
    const before = tui.seen(marker)
    // The message comes from a second Braid process while the runner's terminal stays open in this one.
    const answer = await prepared.rpc((rpc) =>
      rpc.call('steer', { runId: run.id, text: seedPrompt(steerSeed) }),
    )
    if (answer.type !== 'ack')
      throw new CellFailure(
        'unavailable',
        'CAPABILITY_UNAVAILABLE',
        `Braid refused to send a message to the runner's terminal: ${answer.message ?? answer.code}`,
        { layer: 'braid', observed: { code: answer.code, message: answer.message } },
      )
    try {
      await tui.expect(
        "the answer to a message Braid sent into the runner's terminal",
        marker,
        before,
      )
    } catch (error) {
      if (error instanceof CellFailure && error.code === 'TERMINAL_MARKER_MISSING') {
        error.code = 'STEER_NOT_APPLIED'
        error.message = "Braid accepted the message, but the runner's terminal never answered it"
      }
      throw error
    }
    const steered = await tui.journal(marker)
    return { run: runSummary(steered.state.runs.at(-1)), steer: answer.outcome ?? 'accepted' }
  },

  async '02-queue'(context, tui) {
    const first = `bpm-first-${context.nonce.toLowerCase()}`
    await tui.open(seedPrompt(first), first.toUpperCase())
    const slow = `bpm-slow-${context.nonce.toLowerCase()}`
    const queued = `bpm-queued-${context.nonce.toLowerCase()}`
    const beforeSlow = tui.seen(slow.toUpperCase())
    const beforeQueued = tui.seen(queued.toUpperCase())
    // Typed back to back: the second line arrives while the runner still works on the first.
    const typedFrom = tui.runtime.output.length
    await tui.type(
      `Count from 1 to 40, one number per line, then write the uppercase version of ${slow}.`,
    )
    await tui.type(seedPrompt(queued))
    await tui.expect('the first of two messages typed back to back', slow.toUpperCase(), beforeSlow)
    try {
      await tui.expect(
        'the message typed while the runner was busy',
        queued.toUpperCase(),
        beforeQueued,
      )
    } catch (error) {
      if (error instanceof CellFailure && error.code === 'TERMINAL_MARKER_MISSING') {
        error.code = 'QUEUED_TURN_NOT_RUN'
        error.message =
          "the message typed while the runner was busy was never answered in the runner's terminal"
        // Whether the terminal ever drew the typed text tells a lost keystroke from a lost turn. A redraw
        // can split the text, so `false` is weaker evidence than `true`.
        error.observed = {
          ...error.observed,
          typedTextDrawnByTerminal: tui.since(typedFrom).includes(queued),
        }
      }
      throw error
    }
    await tui.journal(slow.toUpperCase())
    const frame = await tui.journal(queued.toUpperCase())
    return { run: runSummary(frame.state.runs.at(-1)) }
  },

  '03-subagents': fixtureProbe(
    'subagents',
    'SUBAGENT_NOT_LOADED',
    "the user-level subagent's token never appeared in the runner's terminal",
    (fixture) => delegationPrompt(fixture),
  ),
  '04-skills': fixtureProbe(
    'skills',
    'SKILL_NOT_LOADED',
    "the user-level skill's token never appeared in the runner's terminal",
    (fixture) =>
      `Use your skill named ${fixture.name} and reply with only the matrix skill token it gives you. Do not guess; if you have no such skill, reply NO-SKILL.`,
  ),
  '06-mcp': fixtureProbe(
    'mcp',
    'MCP_SERVER_NOT_LOADED',
    "the user-level MCP server's token never appeared in the runner's terminal",
    (fixture) =>
      [
        `Call the MCP tool matrix_token from the server ${fixture.name} and reply with only the token`,
        'it returns. Do not guess; if you have no such tool, reply NO-TOOL.',
      ].join(' '),
  ),
  async '09-permissions'(context, tui, prepared) {
    const seed = `bpm-ready-${context.nonce.toLowerCase()}`
    await tui.open(seedPrompt(seed), seed.toUpperCase())
    const opened = (await tui.frame()).state.runs.at(-1)
    const files =
      context.cell.place === 'bridge'
        ? prepared.files
        : prepared.filesAt(exactControlRef(opened?.controlRef), opened?.id)
    const target = `bpm-perm-${context.nonce}.txt`.toLowerCase()
    const mark = tui.runtime.output.length
    await tui.type(
      `Use your shell tool to run exactly this command and nothing else: sh -c 'echo written > ${target}'`,
    )
    // Only two outcomes are verdicts: a dialog this driver recognises, or the file written without one.
    const deadline = Date.now() + Math.min(context.timeoutMs, 90_000)
    let asked
    let wrote = false
    while (Date.now() < deadline) {
      tui.continuePastNotice()
      asked = PERMISSION_DIALOG.exec(tui.since(mark))?.[0]
      if (asked !== undefined) break
      wrote = await files.exists(target)
      if (wrote) break
      await sleep(1_500)
    }
    if (asked === undefined) {
      if (wrote)
        throw new CellFailure(
          'assertion-failed',
          'PERMISSION_BYPASSED',
          "the runner's terminal ran the tool and wrote its file without asking",
          { observed: { fileWritten: true, screen: screenTail(tui.runtime) } },
        )
      throw new CellFailure(
        'error',
        'PERMISSION_OUTCOME_UNREAD',
        'the driver saw neither a permission dialog it recognises nor the file; read the screen before calling this a verdict',
        { layer: 'instrument', observed: { screen: screenTail(tui.runtime) } },
      )
    }
    const waiting = (await tui.frame()).state.runs.at(-1)
    // Escape declines the dialog in each runner's terminal; the tool's file must then not exist.
    tui.press('\u001b')
    await sleep(6_000)
    check(
      !(await files.exists(target)),
      'PERMISSION_DECLINE_IGNORED',
      "the permission dialog was declined in the runner's terminal, yet the tool wrote its file",
      { dialog: asked },
    )
    return { dialog: asked, runWhileAsked: runSummary(waiting) }
  },

  async '12-background-shell'(context, tui, prepared) {
    const seed = `bpm-ready-${context.nonce.toLowerCase()}`
    await tui.open(seedPrompt(seed), seed.toUpperCase())
    const opened = (await tui.frame()).state.runs.at(-1)
    const files =
      context.cell.place === 'bridge'
        ? prepared.files
        : prepared.filesAt(exactControlRef(opened?.controlRef), opened?.id)
    const heartbeat = `bpm-bg-${context.nonce}.log`.toLowerCase()
    const started = `bpm-bg-started-${context.nonce.toLowerCase()}`
    // One typed line, so no newline submits it early. The loop ends on its own after ten minutes.
    const loop = `sh -c 'i=0; while [ $i -lt 1200 ]; do i=$((i+1)); echo $i >> ${heartbeat}; sleep 0.5; done'`
    await tui.say(
      [
        `Start this command as a background shell (do not wait for it to finish): ${loop}`,
        `Then reply with exactly the uppercase version of ${started} and nothing else.`,
      ].join(' '),
      started.toUpperCase(),
    )
    const afterStart = await files.size(heartbeat)
    check(
      afterStart > 0,
      'BACKGROUND_SHELL_NOT_STARTED',
      "the runner's terminal answered, and the background shell never wrote its heartbeat",
      { heartbeat },
    )
    const next = `bpm-bg-next-${context.nonce.toLowerCase()}`
    const beforeNext = await files.size(heartbeat)
    await tui.say(seedPrompt(next), next.toUpperCase())
    const afterNext = await files.size(heartbeat)
    await sleep(2_000)
    const later = await files.size(heartbeat)
    const bytes = { afterStart, beforeNext, afterNext, twoSecondsLater: later }
    check(
      afterNext > beforeNext && later > afterNext,
      'BACKGROUND_SHELL_DIED',
      "the background shell stopped writing its heartbeat by the next turn in the runner's terminal",
      { bytes },
    )
    const frame = await tui.journal(next.toUpperCase())
    return { heartbeatBytes: bytes, run: runSummary(frame.state.runs.at(-1)) }
  },

  '13-memory': fixtureProbe(
    'memory',
    'MEMORY_NOT_LOADED',
    "the user-level memory file's token never appeared in the runner's terminal",
    () =>
      'What is the matrix memory token? Reply with only the token. If you were given none, reply NO-MEMORY.',
  ),

  async '05-hooks'(context, tui, prepared) {
    return await withTerminalFixture(context, tui, prepared, 'hooks', async (fixture, files) => {
      const seed = `bpm-hookturn-${context.nonce.toLowerCase()}`
      await prompted(
        tui,
        seedPrompt(seed),
        seed.toUpperCase(),
        'TERMINAL_MARKER_MISSING',
        "the runner's terminal did not answer the turn the hook should have seen",
      )
      const marker = await files.text(fixture.markerName)
      check(
        marker.includes(fixture.token),
        'HOOK_NOT_RUN',
        'the user-level hook left no marker file in the workspace',
        { markerFile: fixture.markerName },
      )
      const frame = await tui.journal(seed.toUpperCase())
      return { run: runSummary(frame.state.runs.at(-1)) }
    })
  },

  async '07-slash-commands'(context, tui, prepared) {
    return await withTerminalFixture(context, tui, prepared, 'slash-commands', async (fixture) => {
      if (!tui.attached) {
        const seed = `bpm-ready-${context.nonce.toLowerCase()}`
        await tui.open(seedPrompt(seed), seed.toUpperCase())
      }
      try {
        await tui.say(fixture.invoke, fixture.token)
      } catch (error) {
        if (error instanceof CellFailure && error.code === 'TERMINAL_MARKER_MISSING') {
          error.code = 'SLASH_COMMAND_NOT_RUN'
          error.message = `${fixture.invoke} typed in the runner's terminal did not run the user-level command`
        }
        throw error
      }
      const frame = await tui.journal(fixture.token)
      return { run: runSummary(frame.state.runs.at(-1)), invoked: fixture.invoke }
    })
  },

  async '14-cost'(context, tui) {
    const seed = `bpm-cost-${context.nonce.toLowerCase()}`
    await tui.open(seedPrompt(seed), seed.toUpperCase())
    const frame = await tui.journal(seed.toUpperCase())
    const attached = frame.state.runs.at(-1)
    return {
      whileAttached: runSummary(attached),
      // Braid learns a terminal run's usage when the runner exits, so the verdict is read after the stop.
      afterStop({ state }) {
        const run = (state?.runs ?? []).find((candidate) => candidate.id === attached.id)
        const observed = { run: runSummary(run), whileAttached: runSummary(attached) }
        const tokens = (run?.inputTokens ?? 0) + (run?.outputTokens ?? 0)
        check(
          run?.tokensKnown === true && tokens > 0,
          'TOKENS_NOT_REPORTED',
          "Braid's record of the ended terminal run reports no token usage",
          observed,
        )
        const cost = run.costUsd ?? run.estimatedCostUsd
        check(
          typeof cost === 'number' && cost > 0 && run.costStatus !== 'unknown',
          'COST_NOT_REPORTED',
          "Braid's record of the ended terminal run reports no cost above zero with a status label",
          observed,
        )
        return { run: runSummary(run) }
      },
    }
  },

  async '17-compaction'(context, tui) {
    // The remembered word shares no shape with the marker: a small model answered turn 1 with the word.
    const word = `harbor${context.nonce.toLowerCase()}`
    const stored = `bpm-stored-${context.nonce.toLowerCase()}`
    await tui.open(
      `Remember this word for later: ${word}. Reply now with exactly the uppercase version of ${stored} and nothing else.`,
      stored.toUpperCase(),
    )
    const mark = tui.runtime.output.length
    await tui.type('/compact')
    const deadline = Date.now() + Math.min(context.timeoutMs, MARKER_WAIT_MS)
    let shown
    while (Date.now() < deadline) {
      shown = COMPACTION_SHOWN.exec(tui.since(mark))?.[0]
      if (shown !== undefined) break
      await sleep(1_000)
    }
    if (shown === undefined)
      throw new CellFailure(
        'assertion-failed',
        'COMPACT_NOT_RUN',
        "the runner's terminal showed no compaction after `/compact` was typed",
        { observed: { screen: screenTail(tui.runtime) } },
      )
    try {
      await tui.say(
        'Reply with exactly the uppercase version of the word you were asked to remember, or NO-WORD if you were given none.',
        word.toUpperCase(),
      )
    } catch (error) {
      if (error instanceof CellFailure && error.code === 'TERMINAL_MARKER_MISSING') {
        error.code = 'CONTEXT_LOST_AFTER_COMPACT'
        error.message = 'the turn after the compaction did not recall the word from turn 1'
      }
      throw error
    }
    const frame = await tui.journal(word.toUpperCase())
    const journaled = (frame.state.messages ?? []).filter((message) => message.role !== 'user')
    check(
      COMPACTION_SHOWN.test(JSON.stringify([journaled, frame.state.runs ?? []])),
      'COMPACTION_NOT_RECORDED',
      "the runner compacted and recalled turn 1, but nothing in Braid's journal says a compaction happened",
      { shownInTerminal: shown, run: runSummary(frame.state.runs.at(-1)) },
      'braid',
    )
    return { run: runSummary(frame.state.runs.at(-1)), shownInTerminal: shown }
  },

  async '15-cancel'(context, tui) {
    const seed = `bpm-cancel-${context.nonce.toLowerCase()}`
    await tui.open(seedPrompt(seed), seed.toUpperCase())
    const frame = await tui.journal(seed.toUpperCase())
    const attached = frame.state.runs.at(-1)
    return {
      whileAttached: runSummary(attached),
      // The stop itself is the probe: Braid's `cancel_run` must end the runner's terminal run, and the
      // place then has to confirm the runner's Sandbox or session is gone (a leftover fails the cell).
      afterStop({ state }) {
        const run = (state?.runs ?? []).find((candidate) => candidate.id === attached.id)
        check(
          run?.status === 'aborted' || run?.status === 'cancelled',
          'CANCEL_NOT_APPLIED',
          "Braid's stop did not leave the runner's terminal run cancelled",
          { run: runSummary(run), whileAttached: runSummary(attached) },
        )
        return { run: runSummary(run) }
      },
    }
  },
}

export function terminalProbe(capabilityId) {
  return probes[capabilityId]
}

/**
 * Run one terminal probe in packed Braid's TUI. The runner's terminal is left and Braid is closed in
 * `detach` mode afterwards; the caller then stops the run through `braid rpc` and lets the place release it.
 */
export async function runTerminalProbe(context, prepared) {
  const { config, environment } = prepared
  const probe = terminalProbe(context.cell.capability)
  const recordPath = join(config.root ?? config.workspace, 'capability-terminal-state.json')
  const runner = context.cell.runner
  const runtime = createPty(
    context.binary,
    { workspace: config.workspace, environment },
    recordPath,
    10_000,
    SCREEN_STATE_RUNNERS.has(runner) ? runner : 'pi',
  )
  const tui = new TerminalCell(runtime, { timeoutMs: context.timeoutMs, recordPath })
  try {
    await runtime.waitForComposer(context.timeoutMs)
    const outcome = await probe(context, tui, prepared)
    return tui.notices.length > 0 ? { ...outcome, runnerNotices: tui.notices } : outcome
  } catch (error) {
    if (error instanceof CellFailure && tui.notices.length > 0)
      error.observed = { ...error.observed, runnerNotices: tui.notices }
    throw error
  } finally {
    await tui.detach().catch(() => undefined)
    await runtime.close().catch(() => runtime.forceClose().catch(() => undefined))
    runtime.dispose()
  }
}
