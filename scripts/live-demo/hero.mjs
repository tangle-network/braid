// The README hero and its section clips, recorded from one real Braid session.
// Every wait reads Braid's semantic state frame or CLI Bridge; screen text is only
// checked as a presentation assertion. The raw cast keeps real timestamps, inputs
// and markers; retime.mjs owns every cut and speed-up.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { configureWithPublicTui } from '../live-core/setup-tui.mjs'
import {
  copyWorkspace,
  createHeroWorkspace,
  HERO_PROMPT,
  HERO_QUESTION,
  HERO_SWITCH_PROMPT,
  HERO_TEST_CASES,
  HERO_TEST_COUNT,
  heroProfile,
  heroTestBlock,
  readTestFile,
  sha256,
} from './hero-workspace.mjs'
import { jsonRequest } from './http.mjs'
import { assertPublicCapture } from './public-safety.mjs'
import { createCapturedTerminal, normalizeTerminal, pause, typeText } from './terminal.mjs'

const run = promisify(execFile)
const TYPE_DELAY_MS = 40
const TURN_LIMIT_MS = 240_000
const HERO_TOOL_CALL_LIMIT = 6
// A switching send transfers the conversation before its run exists.
const SWITCH_START_TIMEOUT_MS = 90_000
const UNTESTED =
  /\buntested\b|\bnot (?:yet )?(?:tested|covered|exercised)\b|\bno tests?\b|\bnothing tests\b|\bnothing\b[^.]{0,40}\b(?:was|is|were) tested\b/iu
export const CLIP_NAMES = Object.freeze(['switch', 'fork'])
const SWITCH_TARGETS = Object.freeze({
  'claude-code': Object.freeze({ runner: 'claude-code', model: 'sonnet' }),
  codex: Object.freeze({ runner: 'codex', model: 'default' }),
})

/**
 * Records the hero, then the requested clips, into `<output>/raw.cast` and writes
 * `<output>/braid-hero.json`. `rehearsal` turns presentation assertions that need
 * the polished screens into recorded warnings; the default fails the take.
 */
export async function recordHero(options) {
  const { binary, endpoint, runner, model, output, clips, rehearsal, columns, rows } = options
  for (const clip of clips) assert.ok(CLIP_NAMES.includes(clip), `Unknown clip ${clip}`)
  const warnings = []
  const expect = (condition, message) => {
    if (condition) return
    if (!rehearsal) throw new Error(message)
    warnings.push(message)
    process.stderr.write(`rehearsal warning: ${message}\n`)
  }

  const routeModule = await import(
    pathToFileURL(
      join(dirname(binary), '..', 'adapters', 'connections', 'cli-bridge-model-route.js'),
    ).href
  )
  const route = routeModule.materializeBridgeModelRoute(runner, model)
  // The switch clip hands the conversation to the other headline agent.
  const switchTo = options.switchTo ?? SWITCH_TARGETS[runner === 'codex' ? 'claude-code' : 'codex']
  const switchRoute = routeModule.materializeBridgeModelRoute(switchTo.runner, switchTo.model)
  // The switched turn names its agent the way the installed Braid does.
  const { runnerDisplayName } = await import(
    pathToFileURL(join(dirname(binary), '..', 'views', 'shared', 'runner-display-name.js')).href
  )
  const switchAgent = runnerDisplayName(switchTo.runner)
  const host = await hostChecks(binary, endpoint, runner, route, clips, switchTo, switchRoute)

  const temporaryRoot = await mkdtemp(join(tmpdir(), 'braid-hero-'))
  const home = join(temporaryRoot, 'home')
  await mkdir(home, { mode: 0o700 })
  // Setup keeps each session's state and credentials beside its key file; the
  // analysis runtime's Python and package cache are shared so the warm-up warms the take.
  const shared = {
    HOME: home,
    XDG_CACHE_HOME: join(home, '.cache'),
    UV_CACHE_DIR: join(home, '.cache', 'uv'),
    UV_PYTHON_INSTALL_DIR: join(home, '.local', 'share', 'uv', 'python'),
  }
  // Setup and the warm-up spawn through process.env; keep the host user's state out.
  const previousEnvironment = Object.fromEntries(
    Object.keys(shared).map((name) => [name, process.env[name]]),
  )
  Object.assign(process.env, shared)
  const profile = heroProfile(runner, model, options.maxTotalOutputTokens)
  let terminal
  let result
  try {
    const hero = await createHeroWorkspace(join(temporaryRoot, 'take'), profile)
    const warmupWorkspace = await copyWorkspace(hero.workspace, join(temporaryRoot, 'warmup'))
    const heroSession = await sessionFiles(temporaryRoot, 'take')
    const warmupSession = await sessionFiles(temporaryRoot, 'warmup')

    for (const [workspace, session] of [
      [warmupWorkspace, warmupSession],
      [hero.workspace, heroSession],
    ]) {
      const setup = await configureWithPublicTui(
        binary,
        workspace,
        session.keyFile,
        endpoint,
        runner,
        route,
        join(workspace, 'braid.profile.json'),
      )
      assert.equal(setup.config.profile.name, profile.name)
      assert.equal(setup.config.profile.harness, runner)
    }

    const warmup = await openSession(binary, warmupWorkspace, warmupSession, endpoint, {
      columns,
      rows,
      shared,
    })
    let warmupReview
    try {
      await waitForProfile(warmup, profile)
      await submit(warmup, 'Reply with OK.', 0)
      await waitForTurn(warmup)
      warmupReview = await warmUpReview(warmup, 'Did the reply say OK?')
      await warmup.closeNormally()
    } finally {
      await warmup.dispose()
    }

    terminal = await openSession(binary, hero.workspace, heroSession, endpoint, {
      columns,
      rows,
      shared,
    })
    await waitForProfile(terminal, profile)
    await terminal.waitForStable('first frame')
    const opening = normalizeTerminal(terminal.screen())
    expect(opening.includes('Coding agent'), 'The opening frame does not name the profile')
    await pause(1_000)

    // Shots 2-5: the coding turn.
    const coding = await recordTurn(terminal, HERO_PROMPT, 'agent')
    const codingRun = coding.record.state?.runs?.at(-1)
    const toolCalls = toolPartsFor(coding.record, codingRun?.id)
    expect(
      toolCalls.length <= HERO_TOOL_CALL_LIMIT,
      `The coding turn made ${toolCalls.length} tool calls; the take allows ${HERO_TOOL_CALL_LIMIT}`,
    )
    expect(
      answerLines(coding.record, codingRun?.id, columns) <= 3,
      'The coding answer runs past three lines',
    )
    const workspaceProof = await verifyWorkspace(hero.workspace, hero.testSha256, HERO_TEST_COUNT)
    // Braid names a card's target only when the tool part carries its normalized input
    // (command, file_path). Through CLI Bridge in 0.3.16 Claude Code's parts arrive without
    // it and render as a bare "Bash" or "Edit"; the manifest records which the take shows.
    const codingScreen = normalizeTerminal(terminal.screen())
    const toolCardLabels = {
      bashNpmTest: codingScreen.includes('Bash npm test'),
      editSlugify: codingScreen.includes('Edit src/slugify.js'),
    }
    await pause(2_500)

    // Shots 6-9: the review.
    const review = await recordReview(terminal, HERO_QUESTION, 'review', expect)
    const findings = reviewFindings(review.record)
    expect(findings.total >= 2, `The review returned ${findings.total} findings; the take needs 2`)
    expect(
      findings.supported === findings.total,
      `The review left ${findings.total - findings.supported} finding(s) unsupported`,
    )
    expect(
      findings.listed === findings.total,
      `The driver read ${findings.listed} finding lines for ${findings.total} findings, so it cannot pick the untested one`,
    )
    expect(findings.untestedIndex >= 0, 'No supported finding names what is still untested')
    terminal.mark('still:review')
    await pause(6_500)

    // Shots 10-12: send the untested finding into the conversation. A rehearsal whose
    // review failed has nothing to send and goes on to the clips.
    if (findings.supported > 0) {
      terminal.input('p')
      await pause(1_000)
      const selector = normalizeTerminal(terminal.screen())
      expect(
        selector.includes('Send a finding to this conversation'),
        'The send selector is not titled "Send a finding to this conversation"',
      )
      for (let step = 0; step < Math.max(0, findings.untestedIndex); step += 1) {
        terminal.input('\u001b[B')
        await pause(400)
      }
      await pause(400)
      terminal.input('\r')
      await pause(1_400)
      const sent = normalizeTerminal(terminal.screen())
      expect(sent.includes('Sent to this conversation'), 'The review does not say it was sent')
    }
    terminal.mark('hero:end')
    // Back to the conversation before any clip types: keys typed into an open browser
    // are browser commands ('x' cancels).
    for (let layer = 0; layer < 3; layer += 1) {
      terminal.input('\u001b')
      await pause(300)
    }
    await terminal.waitForStable('conversation after the review')

    const clipResults = {}
    for (const clip of clips) {
      terminal.mark(`clip:start:${clip}`)
      clipResults[clip] = await CLIPS[clip](terminal, { hero, expect, switchTo, switchAgent })
      terminal.mark(`clip:end:${clip}`)
      // A clip may end on an open view (the fork ends on /graph); close it before the next.
      for (let layer = 0; layer < 3; layer += 1) {
        terminal.input('\u001b')
        await pause(300)
      }
      await terminal.waitForStable(`conversation after the ${clip} clip`)
    }

    await terminal.closeNormally()
    await mkdir(output, { recursive: true })
    const rawCastPath = join(output, 'raw.cast')
    await writeFile(rawCastPath, rawCast(terminal))
    result = {
      schemaVersion: 1,
      status: warnings.length === 0 ? 'passed' : 'rehearsal',
      capturedAt: new Date().toISOString(),
      host,
      warmup: { review: warmupReview },
      route: { runner, model, bridgeRoute: route },
      terminal: { columns, rows },
      durations: markerDurations(terminal.events),
      coding: {
        prompt: HERO_PROMPT,
        toolCalls: toolCalls.length,
        toolCardLabels,
        workspaceProof,
      },
      review: { question: HERO_QUESTION, ...findings },
      clips: clipResults,
      warnings,
      rawCast: { path: 'raw.cast', sha256: sha256(await readFile(rawCastPath)) },
    }
    assertPublicCapture(JSON.stringify(result))
    await writeFile(join(output, 'braid-hero.json'), `${JSON.stringify(result, null, 2)}\n`)
    return result
  } finally {
    if (result === undefined && terminal !== undefined) {
      // A failed take or rehearsal keeps what it recorded, for diagnosis; it is never media.
      await mkdir(output, { recursive: true })
      await writeFile(join(output, 'raw-partial.cast'), rawCast(terminal))
    }
    await terminal?.dispose().catch(() => undefined)
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(temporaryRoot, { force: true, recursive: true })
  }
}

async function hostChecks(binary, endpoint, runner, route, clips, switchTo, switchRoute) {
  // One capabilities read per route: it answers 404 for a route no backend serves, and
  // /v1/models lists every OpenCode provider (about 17 s), past the HTTP timeout.
  const capabilities = (model) =>
    jsonRequest(`${endpoint}/v1/capabilities?model=${encodeURIComponent(model)}`).catch((error) => {
      throw new Error(`CLI Bridge does not serve ${model}: ${error.message}`)
    })
  const switching = clips.includes('switch')
  const [version, health, , switchCapabilities] = await Promise.all([
    run(process.execPath, [binary, '--version'], { timeout: 30_000 }),
    jsonRequest(`${endpoint}/health?ready=1`),
    capabilities(route),
    switching ? capabilities(switchRoute) : undefined,
  ])
  const backends = Object.fromEntries(
    (health.backends ?? []).map((backend) => [
      backend.name,
      { state: backend.state, version: backend.version ?? null },
    ]),
  )
  assert.equal(backends[runner]?.state, 'ready', `${runner} is not ready in CLI Bridge`)
  if (switching) {
    assert.equal(
      backends[switchTo.runner]?.state,
      'ready',
      `The switch clip needs ${switchTo.runner} ready in CLI Bridge`,
    )
    // Braid carries the branch into the new agent only when its route can import history.
    const transfer = switchCapabilities?.contextTransfer
    assert.ok(
      ['freshSession', 'requestIdempotency', 'lookup', 'attach'].every(
        (field) => transfer?.[field] === true,
      ),
      `${switchRoute} cannot import branch history (contextTransfer), so Braid refuses the switch`,
    )
  }
  return {
    braidVersion: version.stdout.trim(),
    verification: 'installed-binary',
    bridge: {
      [runner]: backends[runner],
      ...(clips.includes('switch') ? { [switchTo.runner]: backends[switchTo.runner] } : {}),
    },
  }
}

async function sessionFiles(root, name) {
  const directory = join(root, `${name}-state`)
  await mkdir(directory, { mode: 0o700 })
  const keyFile = join(directory, 'database.key')
  await writeFile(keyFile, randomBytes(32).toString('hex'), { mode: 0o600 })
  return { keyFile, recordPath: join(directory, 'state.json') }
}

function openSession(binary, workspace, session, endpoint, { columns, rows, shared }) {
  return createCapturedTerminal({
    binary,
    args: [
      '--workspace',
      workspace,
      '--database-key-file',
      session.keyFile,
      '--record-state',
      session.recordPath,
    ],
    cwd: workspace,
    columns,
    rows,
    recordPath: session.recordPath,
    environment: {
      ...shared,
      BRAID_CLI_BRIDGE_ENDPOINT: endpoint,
      BRAID_MODEL_VALIDATION_TIMEOUT_MS: '120000',
      BRAID_STATE_PATH: `${session.keyFile}.state.sqlite`,
      XDG_DATA_HOME: `${session.keyFile}.data`,
      XDG_CONFIG_HOME: `${session.keyFile}.config`,
      NODE_NO_WARNINGS: '1',
    },
  })
}

async function waitForProfile(terminal, profile, timeoutMs = 60_000) {
  // Braid installs its state-frame signal handler once the interface is drawn.
  await terminal.waitForScreen((screen) => screen.includes(profile.name), 'first frame', timeoutMs)
  await terminal.waitForStable('first frame')
  const deadline = Date.now() + timeoutMs
  let record
  while (Date.now() < deadline) {
    record = await terminal.captureState(30_000, { stable: false })
    if (
      record.view?.profileName === profile.name &&
      record.view?.runner === profile.harness &&
      record.view?.model === profile.model.default
    )
      return record
    await pause(250)
  }
  throw new Error(
    `Braid did not open on ${profile.name}; saw ${record?.view?.profileName}/${record?.view?.runner}/${record?.view?.model}`,
  )
}

async function submit(terminal, text, delayMs = TYPE_DELAY_MS) {
  await typeText(terminal, text, delayMs)
  if (delayMs > 0) await pause(400)
  terminal.input('\r')
}

function refuseInteraction(record) {
  const pending = record.view?.interactions ?? []
  if (pending.length > 0)
    throw new Error(
      `A ${pending[0].kind} interaction appeared during the take; re-take rather than answer it`,
    )
}

async function recordTurn(terminal, prompt, cut) {
  const before = await terminal.captureState(30_000, { stable: false })
  const knownRuns = new Set((before.state?.runs ?? []).map((candidate) => candidate.id))
  await submit(terminal, prompt)
  await pause(800)
  terminal.mark(`cut:start:${cut}`)
  const turn = await waitForTurn(terminal, knownRuns)
  terminal.mark(`cut:end:${cut}`)
  return turn
}

/** Waits for the newest run to reach a terminal state, reading Braid's state frame. */
async function waitForTurn(terminal, knownRuns = new Set()) {
  const started = Date.now()
  let record
  while (Date.now() - started < TURN_LIMIT_MS) {
    record = await terminal.captureState(30_000, { stable: false })
    refuseInteraction(record)
    const latest = record.state?.runs?.at(-1)
    if (latest !== undefined && !knownRuns.has(latest.id)) {
      if (latest.status === 'completed') {
        await terminal.waitForStable('finished turn')
        record = await terminal.captureState()
        return { record, durationMs: Date.now() - started }
      }
      if (['failed', 'cancelled', 'unknown'].includes(latest.status))
        throw new Error(`The turn ended ${latest.status}`)
    }
    await pause(1_000)
  }
  throw new Error(`The turn took longer than ${TURN_LIMIT_MS / 1000} s; re-take`)
}

function latestAnalysis(record) {
  return record.view?.activity?.filter((item) => item.kind === 'analysis').at(-1)
}

async function recordReview(terminal, question, cut, expect) {
  const before = latestAnalysis(await terminal.captureState(30_000, { stable: false }))
  await submit(terminal, `/ask ${question}`)
  const started = Date.now()
  let opened = false
  let record
  while (Date.now() - started < TURN_LIMIT_MS) {
    record = await terminal.captureState(30_000, { stable: false })
    refuseInteraction(record)
    const analysis = latestAnalysis(record)
    const fresh = analysis !== undefined && analysis.entityId !== before?.entityId
    if (fresh && !opened) {
      opened = true
      await pause(700)
      terminal.mark(`cut:start:${cut}`)
    }
    const finished = fresh && ['complete', 'failed', 'cancelled'].includes(analysis.status)
    if (finished) {
      terminal.mark(`cut:end:${cut}`)
      expect(analysis.status === 'complete', `The review ended ${analysis.status}`)
      await terminal.waitForStable('finished review')
      record = await terminal.captureState()
      return { record, durationMs: Date.now() - started }
    }
    await pause(500)
  }
  throw new Error(`The review took longer than ${TURN_LIMIT_MS / 1000} s; re-take`)
}

/**
 * The warm-up review only has to reach the model, so the analysis runtime is downloaded
 * before the take; any finished state will do, and the manifest records which.
 */
async function warmUpReview(terminal, question) {
  const before = latestAnalysis(await terminal.captureState(30_000, { stable: false }))
  await submit(terminal, `/ask ${question}`, 0)
  const started = Date.now()
  let analysis
  while (Date.now() - started < TURN_LIMIT_MS * 2) {
    const record = await terminal.captureState(30_000, { stable: false })
    analysis = latestAnalysis(record)
    if (
      analysis !== undefined &&
      analysis.entityId !== before?.entityId &&
      ['complete', 'failed', 'cancelled'].includes(analysis.status)
    )
      return analysis.status
    await pause(1_000)
  }
  throw new Error(
    `The warm-up review did not finish; last analysis ${analysis?.status ?? 'missing'}; screen:\n${terminal.screen()}`,
  )
}

function reviewFindings(record) {
  const analysis = latestAnalysis(record)
  const detail = record.view?.entityDetails?.find(
    (item) => item.entityType === 'analysis' && item.entityId === analysis?.entityId,
  )
  const total = detail?.analysisFindingCount ?? 0
  // 0.3.18 renamed the count to "quoted"; earlier releases call it "supported".
  const supported = detail?.analysisQuotedFindingCount ?? detail?.analysisSupportedFindingCount ?? 0
  // The selector lists supported findings in their review order; find the untested one.
  const texts = findingTexts(detail?.lines ?? [])
  return {
    total,
    supported,
    listed: texts.length,
    citationCheck: detail?.analysisCitationSupport ?? null,
    untestedIndex: texts.findIndex((text) => UNTESTED.test(text)),
  }
}

function findingTexts(lines) {
  // The detail numbers its analysts before its findings; each "1." starts a new list, and
  // the findings are the last one, in the order the send selector lists them.
  let texts = []
  for (const line of lines) {
    const start = /^\s*(\d+)\.\s+(?:\[[^\]]*\]\s+)?(.*)$/u.exec(line)
    if (start?.[1] === '1') texts = []
    if (start) texts.push(start[2])
    else if (texts.length > 0 && !/^\s*(?:↳|──|!|source:)/u.test(line))
      texts[texts.length - 1] += ` ${line.trim()}`
  }
  return texts
}

function toolPartsFor(record, runId) {
  return (
    (record.state?.messages ?? [])
      .filter((message) => runId === undefined || message.runId === runId)
      .flatMap((message) => message.parts ?? [])
      // 0.3.18 names a tool part "tool-call"; earlier releases call it "tool".
      .filter((part) => part.kind === 'tool-call' || part.kind === 'tool')
  )
}

function answerLines(record, runId, columns) {
  const answer = (record.state?.messages ?? [])
    .filter((message) => message.role === 'assistant' && message.runId === runId)
    .at(-1)?.text
  if (typeof answer !== 'string') return 0
  return answer
    .trim()
    .split('\n')
    .reduce((total, line) => total + Math.max(1, Math.ceil(line.length / (columns - 2))), 0)
}

async function verifyWorkspace(workspace, testSha256, expectedTests) {
  const testFile = await readTestFile(workspace)
  const tests = await npmTest(workspace)
  assert.equal(sha256(testFile), testSha256, 'The coding turn changed the test file')
  assert.equal(tests.pass, expectedTests, `npm test passed ${tests.pass} of ${expectedTests}`)
  assert.equal(tests.fail, 0, `npm test failed ${tests.fail}`)
  const sample = await slugifySample(workspace, 'Crème brûlée')
  assert.equal(sample, 'creme-brulee', `slugify('Crème brûlée') returned ${sample}`)
  return { tests, sample, testFileUnchanged: true }
}

async function npmTest(workspace) {
  let stdout = ''
  try {
    stdout = (
      await run('npm', ['test', '--silent', '--', '--test-reporter=tap'], {
        cwd: workspace,
        timeout: 60_000,
      })
    ).stdout
  } catch (error) {
    stdout = `${error.stdout ?? ''}`
  }
  const count = (label) => Number(new RegExp(`^# ${label} (\\d+)$`, 'mu').exec(stdout)?.[1] ?? -1)
  return { pass: count('pass'), fail: count('fail') }
}

async function slugifySample(workspace, input) {
  const { stdout } = await run(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { slugify } from ${JSON.stringify(pathToFileURL(resolve(workspace, 'src/slugify.js')).href)}; process.stdout.write(slugify(${JSON.stringify(input)}))`,
    ],
    { timeout: 10_000 },
  )
  return stdout
}

const CLIPS = {
  async switch(terminal, { hero, expect, switchTo, switchAgent }) {
    await pause(800)
    await submit(terminal, `/runner ${switchTo.runner}`)
    await pause(400)
    await submit(terminal, `/model ${switchTo.model}`)
    const switched = await waitForSelection(terminal, switchTo.runner, switchTo.model)
    expect(switched, `The status did not switch to ${switchTo.runner} · ${switchTo.model}`)
    await pause(600)
    const before = await terminal.captureState(30_000, { stable: false })
    const knownRuns = new Set((before.state?.runs ?? []).map((candidate) => candidate.id))
    // The send itself carries the conversation into the new agent's session (no preview to
    // confirm), so the run starts only after that transfer; allow for it.
    await submit(terminal, HERO_SWITCH_PROMPT)
    if (!(await runStarted(terminal, knownRuns, SWITCH_START_TIMEOUT_MS))) {
      expect(false, `The switched turn did not start; Braid shows:\n${terminal.screen()}`)
      for (let layer = 0; layer < 3; layer += 1) {
        terminal.input('\u001b')
        await pause(300)
      }
      return { started: false }
    }
    terminal.mark('cut:start:switch-agent')
    const turn = await waitForTurn(terminal, knownRuns)
    terminal.mark('cut:end:switch-agent')
    const continuedLine = `Continued on ${switchAgent} with this conversation`
    const continued = normalizeTerminal(terminal.screen()).includes(continuedLine)
    expect(continued, `The switched turn does not say "${continuedLine}"`)
    const proof = await switchProof(hero.workspace)
    await pause(2_000)
    return { durationMs: turn.durationMs, continued, ...proof }
  },

  async fork(terminal, { expect }) {
    await pause(800)
    const before = await terminal.captureState(30_000, { stable: false })
    await submit(terminal, '/fork')
    await pause(1_000)
    const preview = normalizeTerminal(terminal.screen())
    expect(
      preview.includes('New branch: branch 2'),
      'The fork preview does not say "New branch: branch 2"',
    )
    await pause(2_500)
    terminal.input('\r')
    const after = await waitForBranchChange(terminal, before.view?.branch)
    expect(after !== undefined, 'The fork did not move the conversation to a new branch')
    await pause(800)
    // The clip ends on /graph showing both branches, as the README's alt text says; the
    // graph stays open past the clip's end marker and the loop closes it.
    await submit(terminal, '/graph')
    const graphShown = await waitForGraph(terminal)
    expect(graphShown, `/graph does not show main and branch 2; Braid shows:\n${terminal.screen()}`)
    const graph = normalizeTerminal(terminal.screen())
    expect(!/\bid:|\btype:|get_graph/u.test(graph), 'The graph still prints ids or get_graph')
    await pause(4_000)
    return { branched: after !== undefined, graphShown }
  },
}

/** The graph view replaces the composer and lists both branches. */
async function waitForGraph(terminal, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const screen = normalizeTerminal(terminal.screen())
    if (/\bmain\b/u.test(screen) && /\bbranch 2\b/u.test(screen) && !screen.includes('new message'))
      return true
    await pause(250)
  }
  return false
}

async function runStarted(terminal, knownRuns, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const record = await terminal.captureState(30_000, { stable: false })
    refuseInteraction(record)
    if ((record.state?.runs ?? []).some((candidate) => !knownRuns.has(candidate.id))) return true
    await pause(500)
  }
  return false
}

async function waitForSelection(terminal, runner, model, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const record = await terminal.captureState(30_000, { stable: false })
    if (record.view?.runner === runner && record.view?.model === model) return true
    await pause(250)
  }
  return false
}

async function waitForBranchChange(terminal, branch, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const record = await terminal.captureState(30_000, { stable: false })
    refuseInteraction(record)
    if (record.view?.branch !== undefined && record.view.branch !== branch)
      return record.view.branch
    await pause(250)
  }
  return undefined
}

async function switchProof(workspace) {
  const testFile = await readTestFile(workspace)
  const tests = await npmTest(workspace)
  const originalBodies = HERO_TEST_CASES.every((testCase) =>
    testFile.includes(heroTestBlock(testCase)),
  )
  assert.ok(originalBodies, 'The switch turn changed an original test body')
  assert.equal(tests.fail, 0, `npm test failed ${tests.fail} after the switch`)
  assert.ok(tests.pass > HERO_TEST_COUNT, 'The switch turn added no passing test')
  return { tests, originalBodies }
}

function markerDurations(events) {
  const at = (label) => events.find((event) => event[1] === 'm' && event[2] === label)?.[0]
  const span = (name) => {
    const start = at(`cut:start:${name}`)
    const end = at(`cut:end:${name}`)
    return start === undefined || end === undefined ? null : Number((end - start).toFixed(3))
  }
  return {
    agentSeconds: span('agent'),
    reviewSeconds: span('review'),
    switchAgentSeconds: span('switch-agent'),
  }
}

/** asciicast v2 with real, unshifted timestamps and the 'o', 'i' and 'm' events. */
function rawCast(terminal) {
  const header = { version: 2, width: terminal.columns, height: terminal.rows }
  return [
    JSON.stringify(header),
    ...terminal.events.map((event) => JSON.stringify(event)),
    '',
  ].join('\n')
}
