import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  createLiveCredentialReference,
  installPackedTargetCredential,
  writeTargetConfig,
} from './config.mjs'
import { RpcSession, sleep } from './process.mjs'
import {
  classifyPackedStartup,
  interactionFromResponse,
  requestBase,
  responseForRequest,
  runFromState,
  stateForRequest,
} from './protocol.mjs'
import { closeOwnedProviderSessions } from './provider-session-cleanup.mjs'
import { evidenceValue, withoutBraidLiveSecrets, withoutBridgeSecrets } from './redaction.mjs'
import { initializeTarget } from './target-actions.mjs'

const TERMINAL_STATUSES = Object.freeze(['completed', 'failed', 'aborted', 'cancelled', 'unknown'])
const SETTLED_STATUSES = Object.freeze(['completed', 'failed', 'aborted', 'cancelled'])
const ACTIVE_STATUSES = Object.freeze(['running', 'waiting', 'streaming'])
const POLL_MS = 400

const MODEL_ID_REFUSAL = /model_not_allowed|not in this key's allow-list/u
// The model route's own spending limit for the day: the turn never ran, so the cell has no verdict.
export const MODEL_BUDGET_REFUSAL =
  /daily budget for \S+ is reached|budget[^.]{0,60}retry after 00:00 UTC/iu
// The provider package compares the place's record of a session create with its own request.
const SESSION_CREATE_MISMATCH = /has a different creation request digest/u
const APPROVING_OPTION = /^(allow|approve|accept|once|yes)/iu

/**
 * The data that approves a request once: each select takes its approving option, each boolean is true.
 * `undefined` when the form asks for something else, so the caller reports it instead of guessing.
 */
export function approvingAnswer(request) {
  const fields = request?.answerSpec?.fields
  if (!Array.isArray(fields)) return undefined
  const data = {}
  for (const field of fields) {
    if (field.type === 'select') {
      const option =
        field.options?.find((candidate) => APPROVING_OPTION.test(candidate.value)) ??
        field.options?.find((candidate) => APPROVING_OPTION.test(candidate.label))
      if (option === undefined) return undefined
      data[field.name] = [option.value]
    } else if (field.type === 'boolean') data[field.name] = true
    else if (field.required === true) return undefined
  }
  return data
}

/** A red cell: `reason` is one of RED_REASONS, `layer` names where the capability is lacking. */
export class CellFailure extends Error {
  constructor(reason, code, message, { observed, layer } = {}) {
    super(message)
    this.name = 'CellFailure'
    this.reason = reason
    this.code = code
    this.observed = observed
    this.layer = layer
  }
}

export function assertionFailed(code, message, observed, layer) {
  return new CellFailure('assertion-failed', code, message, { observed, layer })
}

export function check(condition, code, message, observed, layer) {
  if (!condition) throw assertionFailed(code, message, observed, layer)
}

export function runEnded(run) {
  return run !== undefined && TERMINAL_STATUSES.includes(run.status)
}

export function runInFlight(run) {
  return run !== undefined && ACTIVE_STATUSES.includes(run.status)
}

/** Every assistant text Braid recorded for one run, in order. */
export function runOutput(state, runId) {
  return (state?.messages ?? [])
    .filter((message) => message.runId === runId && message.role === 'assistant')
    .map((message) => message.text ?? '')
    .join('\n')
}

export function runSummary(run) {
  if (run === undefined) return undefined
  return {
    id: run.id,
    status: run.status,
    runner: run.runner,
    model: run.model,
    provider: run.provider,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    tokensKnown: run.tokensKnown,
    tokenStatus: run.tokenStatus,
    costUsd: run.costUsd,
    estimatedCostUsd: run.estimatedCostUsd,
    costStatus: run.costStatus,
    usdKnown: run.usdKnown,
    error: run.error,
    outcomeDetail: run.outcomeDetail,
  }
}

/**
 * One packed `braid rpc` process for one cell. Request and operation ids are unique per call, so a cell can
 * send several turns and read state repeatedly without an earlier response answering a later wait.
 */
export class CellRpc {
  #counter = 0

  constructor(session, result, prefix, timeoutMs) {
    this.session = session
    this.result = result
    this.prefix = prefix
    this.timeoutMs = timeoutMs
  }

  #request(command, params, mutating) {
    this.#counter += 1
    const stem = `${this.prefix}-${this.result.operationNamespace}-${command}-${this.#counter}`
    return {
      ...requestBase(stem, command, mutating ? `op-${stem}` : undefined),
      ...(params === undefined ? {} : { params }),
    }
  }

  /** Send one command and return its ack or error response. */
  async call(command, params, { timeoutMs = 30_000, mutating = true } = {}) {
    const request = this.#request(command, params, mutating)
    this.result.requests.push(evidenceValue(request))
    this.session.send(request)
    return await this.session.waitFor(
      `${command} response`,
      responseForRequest(request.requestId),
      timeoutMs,
    )
  }

  async state() {
    const request = this.#request('get_state', { projection: 'full' }, false)
    this.session.send(request)
    return await this.session.waitFor(
      'state response',
      stateForRequest(request.requestId),
      Math.min(this.timeoutMs, 20_000),
    )
  }

  /** Admit one turn in the cell's conversation and return its run id; `parts` are canonical input parts. */
  async send(text, { parts, conversation } = {}) {
    const response = await this.call('send', {
      conversationId: conversation?.conversationId ?? this.result.conversationId,
      branchId: conversation?.branchId ?? this.result.branchId,
      text,
      ...(parts === undefined ? {} : { parts }),
    })
    if (response.type !== 'ack' || typeof response.runId !== 'string') {
      // Braid reports that it could not reach the place's API at all: nothing was tried, so no verdict.
      const unreachable = response.code === 'NETWORK_ERROR'
      throw new CellFailure(
        'error',
        response.code ?? 'SEND_REJECTED',
        unreachable
          ? "no verdict: Braid could not reach the place's API when the turn was sent"
          : 'Braid did not admit the turn',
        {
          observed: { response: evidenceValue(response) },
          layer: unreachable ? 'instrument' : 'braid',
        },
      )
    }
    this.result.runIds.push(response.runId)
    return { runId: response.runId, admission: response.admission }
  }

  /** The run's pending interaction with its full request (kind, answer specification, allowed outcomes). */
  pendingInteraction(stateResponse, runId) {
    const open = (candidate) =>
      candidate.status === undefined || ['pending', 'responding'].includes(candidate.status)
    const state = stateResponse?.state
    const fromRun = state?.runs
      ?.find((candidate) => candidate.id === runId)
      ?.interactions?.find((candidate) => candidate.request !== undefined && open(candidate))
    if (fromRun !== undefined)
      return { runId, interactionId: fromRun.request.id, request: fromRun.request }
    const listed = (state?.interactions ?? []).find(
      (candidate) =>
        candidate.runId === runId && candidate.request !== undefined && open(candidate),
    )
    if (listed !== undefined)
      return {
        runId,
        interactionId: listed.interactionId ?? listed.request.id,
        request: listed.request,
      }
    // The view names a pending interaction without its request; enough to see that one is pending.
    const viewed = interactionFromResponse(stateResponse, runId)
    if (viewed === undefined) return undefined
    const interactionId = viewed.interactionId ?? viewed.id ?? viewed.request?.id
    return typeof interactionId === 'string'
      ? { runId, interactionId, request: viewed.request ?? viewed }
      : undefined
  }

  async respond(runId, interactionId, outcome, data) {
    return await this.call('respond_interaction', {
      runId,
      interactionId,
      response: { id: interactionId, outcome, ...(data === undefined ? {} : { data }) },
    })
  }

  /** Accept a pending interaction the way its form asks: a permission takes its approving option. */
  async accept(runId, interaction) {
    return await this.respond(
      runId,
      interaction.interactionId,
      'accepted',
      approvingAnswer(interaction.request),
    )
  }

  /**
   * Poll state until `until({ run, state, response })` holds, the run ends, or the deadline passes.
   * With `approve`, pending interactions on the run are accepted so a probe about something else is not
   * stopped by a permission prompt; the answered ids are returned.
   */
  async poll(
    runId,
    until,
    { timeoutMs = this.timeoutMs, approve = false, stopAtTerminal = true } = {},
  ) {
    const deadline = Date.now() + timeoutMs
    const approved = []
    const refusedApprovals = []
    let last
    while (Date.now() < deadline) {
      const response = await this.state()
      const run = runFromState(response.state, runId)
      last = { run, state: response.state, response, approved, refusedApprovals }
      if (await until(last)) return { ...last, matched: true }
      if (stopAtTerminal && runEnded(run)) return { ...last, matched: false }
      if (approve) {
        const interaction = this.pendingInteraction(response, runId)
        if (interaction !== undefined && !approved.includes(interaction.interactionId)) {
          approved.push(interaction.interactionId)
          const answer = await this.accept(runId, interaction)
          if (answer.type !== 'ack') {
            refusedApprovals.push({
              kind: interaction.request?.kind,
              code: answer.code,
              message: answer.message,
            })
            // The run now waits on an answer this instrument cannot give; say so instead of timing out.
            throw new CellFailure(
              'error',
              'APPROVAL_NOT_ACCEPTED',
              `Braid refused the instrument's approval of a ${interaction.request?.kind ?? 'pending'} request: ${answer.message ?? answer.code}`,
              {
                layer: 'instrument',
                observed: {
                  answerSpec: evidenceValue(interaction.request?.answerSpec),
                  allowedOutcomes: interaction.request?.allowedOutcomes,
                  sent: evidenceValue(approvingAnswer(interaction.request)),
                  details: evidenceValue(answer.details),
                },
              },
            )
          }
        }
      }
      await sleep(Math.min(POLL_MS, Math.max(25, deadline - Date.now())))
    }
    return { ...(last ?? { approved }), matched: false, timedOut: true }
  }

  async waitTerminal(runId, options = {}) {
    const outcome = await this.poll(runId, ({ run }) => runEnded(run), options)
    if (!runEnded(outcome.run))
      throw new CellFailure(
        'error',
        'RUN_NOT_TERMINAL',
        'the run did not reach a terminal state in time',
        {
          observed: {
            run: runSummary(outcome.run),
            timeoutMs: options.timeoutMs ?? this.timeoutMs,
            approved: outcome.approved?.length ?? 0,
            refusedApprovals: evidenceValue(outcome.refusedApprovals),
            pendingInteraction: this.pendingInteraction(outcome.response, runId)?.request?.kind,
          },
        },
      )
    return outcome
  }

  /** Run one turn to its end and require a completed run; returns the run and its assistant text. */
  async turn(text, options = {}) {
    const { runId, admission } = await this.send(text, {
      parts: options.parts,
      conversation: options.conversation,
    })
    const outcome = await this.waitTerminal(runId, { approve: true, ...options })
    const output = runOutput(outcome.state, runId)
    if (outcome.run.status !== 'completed') {
      // A failed run's cause can be recorded a moment after its terminal status; give it a few seconds.
      const settled =
        outcome.run.status === 'failed' && outcome.run.error === undefined
          ? await this.poll(runId, ({ run }) => run?.error !== undefined, {
              timeoutMs: 6_000,
              stopAtTerminal: false,
            })
          : outcome
      const observed = {
        run: runSummary(settled.run ?? outcome.run),
        lastError: (settled.state ?? outcome.state)?.lastError ?? null,
      }
      // The model provider refused the model id as Braid sent it: the provider package owns the id's form.
      const refusal = String(observed.run.outcomeDetail ?? '')
      if (MODEL_ID_REFUSAL.test(refusal))
        throw new CellFailure(
          'assertion-failed',
          'MODEL_ID_REFUSED',
          `the model provider refused the model id Braid sent: ${refusal}`,
          { layer: 'provider', observed },
        )
      if (MODEL_BUDGET_REFUSAL.test(refusal))
        throw new CellFailure(
          'error',
          'MODEL_BUDGET_REACHED',
          `no verdict: the model route refused the turn for its daily budget: ${refusal}`,
          { layer: 'instrument', observed },
        )
      // No turn ran: the place and the provider package disagree about the session they just created.
      if (SESSION_CREATE_MISMATCH.test(refusal))
        throw new CellFailure(
          'assertion-failed',
          'SESSION_CREATE_MISMATCH',
          `no turn ran: ${refusal}`,
          { layer: 'provider', observed },
        )
      throw new CellFailure('error', 'RUN_NOT_COMPLETED', `the turn ended ${outcome.run.status}`, {
        observed,
      })
    }
    return { runId, admission, run: outcome.run, state: outcome.state, output }
  }
}

function cellEnvironment(config, extra = {}) {
  return {
    ...withoutBridgeSecrets(withoutBraidLiveSecrets()),
    NO_COLOR: '1',
    NODE_NO_WARNINGS: '1',
    BRAID_STATE_PATH: join(config.workspace, 'braid.sqlite'),
    XDG_DATA_HOME: join(config.workspace, '.xdg-data'),
    XDG_CONFIG_HOME: join(config.workspace, '.xdg-config'),
    ...extra,
  }
}

/**
 * The cell's workspace files where the runner writes them. `size` answers 0 for a file that does not exist
 * yet, so a probe can poll for a first write; `text` and `exists` are definite answers.
 */
export function localFiles(workspace) {
  return {
    async size(name) {
      try {
        return statSync(join(workspace, name)).size
      } catch {
        return 0
      }
    },
    async text(name) {
      try {
        return readFileSync(join(workspace, name), 'utf8')
      } catch {
        return ''
      }
    },
    async exists(name) {
      return existsSync(join(workspace, name))
    },
    /** Write a file into the workspace and return its path as the runner sees it. */
    async write(name, bytes) {
      const path = join(workspace, name)
      writeFileSync(path, bytes, { mode: 0o600 })
      return path
    },
  }
}

/** The local CLI Bridge as a place: the runner works in the cell's own directory on this host. */
export function bridgePlace({ root, endpoint, token, target, timeoutMs }, { mutateProfile } = {}) {
  return {
    secret: token,
    targetKey: target.key,
    async writeConfig(credential) {
      const config = await writeTargetConfig(root, endpoint, target, credential)
      if (mutateProfile !== undefined) {
        const profile = mutateProfile(structuredClone(config.profile)) ?? config.profile
        await writeFile(config.profilePath, `${JSON.stringify(profile, null, 2)}\n`, {
          mode: 0o600,
        })
        config.profile = profile
      }
      return config
    },
    files: ({ config }) => localFiles(config.workspace),
    /**
     * Whether the Bridge sessions this cell created got the host user's own configuration. `declared` is how
     * the operator says the Bridge was started (BRAID_CAPABILITY_BRIDGE_HOST_CONFIGURATION); the Bridge's
     * capability document has no key for it, so each session's stored metadata is the evidence.
     */
    async hostConfiguration(config, runIds = []) {
      const declared = process.env.BRAID_CAPABILITY_BRIDGE_HOST_CONFIGURATION ?? 'not stated'
      // A retained session is named after the Braid run that created it; an older row carries its directory.
      const ofThisCell = new Set(runIds.map((runId) => `session-braid-${runId}`))
      try {
        const response = await fetch(new URL('/v1/sessions?limit=100', endpoint), {
          headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10_000),
        })
        const body = await response.json()
        const rows = body?.data ?? body?.sessions ?? (Array.isArray(body) ? body : [])
        const sessions = rows
          .filter((row) => row?.cwd === config.workspace || ofThisCell.has(row?.id))
          .map((row) => ({
            backend: row.backend,
            // What the Bridge states; null when its row says nothing, which is not the same as isolated.
            hostConfiguration: row.host_configuration ?? row.metadata?.host_configuration ?? null,
          }))
        return { declared, sessions }
      } catch (error) {
        return { declared, error: error instanceof Error ? error.message : String(error) }
      }
    },
    /** What the Bridge itself says it offers for the cell's model, read from the Bridge and not from Braid. */
    async placeOffers() {
      const url = new URL('/v1/capabilities', endpoint)
      url.searchParams.set('model', target.bridgeModelId)
      try {
        const response = await fetch(url, {
          headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10_000),
        })
        const body = await response.json()
        const offered = body?.data ?? body
        return {
          status: response.status,
          interactionKinds: Array.isArray(offered?.interactions?.kinds)
            ? offered.interactions.kinds
            : [],
          contextTransfer: offered?.contextTransfer ?? offered?.environment?.contextTransfer,
        }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    },
    /** The runner's own sessions for the cell's directory, as the Bridge lists them (newest first). */
    async nativeSessions(config) {
      const url = new URL('/v1/native-sessions', endpoint)
      url.searchParams.set('model', target.bridgeModelId)
      url.searchParams.set('cwd', config.workspace)
      try {
        const response = await fetch(url, {
          headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15_000),
        })
        const body = await response.json().catch(() => undefined)
        const rows = Array.isArray(body?.data) ? body.data : []
        return {
          status: response.status,
          sessions: rows
            .filter((row) => typeof row?.id === 'string')
            .map((row) => ({ id: row.id, cwd: row.cwd, updatedAt: row.updated_at })),
          error: response.ok ? undefined : (body?.error?.message ?? body?.error ?? body?.message),
        }
      } catch (error) {
        return { sessions: [], error: error instanceof Error ? error.message : String(error) }
      }
    },
    async release({ responses }) {
      return {
        providerSessions: evidenceValue(
          await closeOwnedProviderSessions({ endpoint, responses, token, timeoutMs }),
        ),
      }
    },
  }
}

/** Ask one `braid rpc` process to end in `mode` and wait for it; returns how the process ended. */
async function endRpc(session, prefix, result, mode) {
  try {
    const shutdown = {
      ...requestBase(
        `${prefix}-${result.operationNamespace}-shutdown`,
        'shutdown',
        `op-${prefix}-${result.operationNamespace}-shutdown`,
      ),
      params: { mode },
    }
    session.send(shutdown)
    await session
      .waitFor('shutdown acknowledgement', responseForRequest(shutdown.requestId), 30_000)
      .catch(() => undefined)
  } catch {
    // The process already closed its input; close() below records how it ended.
  }
  return await session.close().catch((error) => ({
    error: error instanceof Error ? error.message : String(error),
  }))
}

/**
 * Start packed Braid for one cell in one place, run `execute`, then end Braid, let the place release what
 * the cell admitted there and remove the cell's credential. A failed probe still gets full cleanup.
 *
 * A place supplies `secret`, `targetKey`, `writeConfig(credential)`, `files({ config, session, result })`
 * and `release({ session, result, responses })`, which runs after Braid has exited. A place whose runner
 * home is not on this host also supplies `plantFixture(runner, kind, nonce, cellSession)`.
 *
 * `beforeSession({ config, environment, files })` runs before the `braid rpc` process starts, for a probe
 * that drives another Braid process on the same state (the terminal route). What it returned or threw
 * reaches `execute` as `prior`, so the rpc process can still stop and release what that probe started.
 */
export async function withCellSession(context, place, execute, { beforeSession } = {}) {
  const { binary, installRoot, timeoutMs, cell } = context
  const credential = place.secret === undefined ? undefined : createLiveCredentialReference()
  const config = await place.writeConfig(credential)
  const result = {
    operationNamespace: config.operationNamespace,
    targetKey: place.targetKey,
    workspace: config.workspace,
    requests: [],
    runIds: [],
  }
  const prefix = `cap-${cell.capability}`
  let session
  let credentialInstallation
  let outcome
  let failure
  let prior
  const cleanup = {}
  try {
    if (credential !== undefined)
      credentialInstallation = await installPackedTargetCredential(
        installRoot,
        config,
        credential,
        place.secret,
      )
    if (beforeSession !== undefined) {
      let asides = 0
      try {
        prior = {
          outcome: await beforeSession({
            config,
            environment: cellEnvironment(config),
            files: place.files({ config, result }),
            filesAt: place.filesAt,
            plantAt: place.plantAt,
            // One command from a second Braid process while the first keeps the runner's terminal open.
            // Its ids differ from the later rpc process's, so neither replays the other's operation.
            rpc: async (run) => {
              asides += 1
              const aside = await RpcSession.create(
                binary,
                config.workspace,
                cellEnvironment(config),
                timeoutMs,
              )
              try {
                const asidePrefix = `${prefix}-aside${asides}`
                await initializeTarget(aside, result, classifyPackedStartup, {
                  operationPrefix: asidePrefix,
                })
                return await run(new CellRpc(aside, result, asidePrefix, timeoutMs))
              } finally {
                await endRpc(aside, `${prefix}-aside${asides}`, result, 'detach')
              }
            },
          }),
        }
      } catch (error) {
        prior = { failure: error }
      }
    }
    session = await RpcSession.create(binary, config.workspace, cellEnvironment(config), timeoutMs)
    await initializeTarget(session, result, classifyPackedStartup, { operationPrefix: prefix })
    const rpc = new CellRpc(session, result, prefix, timeoutMs)
    outcome = await execute({
      rpc,
      session,
      config,
      workspace: config.workspace,
      result,
      files: place.files({ config, session, result }),
      plantFixture: place.plantFixture,
      hostConfiguration:
        place.hostConfiguration === undefined
          ? undefined
          : () => place.hostConfiguration(config, result.runIds),
      nativeSessions:
        place.nativeSessions === undefined ? undefined : () => place.nativeSessions(config),
      placeOffers: place.placeOffers,
      prior,
    })
  } catch (error) {
    // What the earlier probe found is the cell's verdict; a later startup error is its cleanup's problem.
    failure = prior?.failure ?? error
    if (prior?.failure !== undefined && error !== prior.failure)
      cleanup.afterProbe = { error: error instanceof Error ? error.message : String(error) }
  } finally {
    const responses = session?.responses ?? []
    if (session !== undefined) {
      // Ask Braid to cancel whatever the probe left running, then let the process exit on its own.
      const closed = await endRpc(session, prefix, result, 'cancel')
      cleanup.braid = evidenceValue({
        cleanupStatus: closed.termination?.cleanupStatus,
        exited: closed.termination?.exited,
        descendantsExited: closed.termination?.descendantsExited,
        error: closed.error,
      })
    }
    if (result.terminalStops !== undefined)
      cleanup.terminalRuns = evidenceValue(result.terminalStops)
    try {
      Object.assign(cleanup, await place.release({ session, result, responses }))
    } catch (error) {
      cleanup.place = {
        complete: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
    if (credentialInstallation !== undefined) {
      try {
        cleanup.credential = evidenceValue(await credentialInstallation.cleanup())
      } catch (error) {
        cleanup.credential = {
          removed: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }
  }
  // A terminal run that has ended must not leave its Sandbox running: the place waited its bound for
  // the Sandbox to read deleted and then deleted it itself. That is a verdict of its own on a cell that
  // otherwise passed, and part of the record on a cell that failed for another reason.
  const leftRunning = (cleanup.sandboxes ?? []).filter((entry) => entry.leftAfterStop === true)
  if (leftRunning.length > 0) {
    // An accepted stop that leaves the run unsettled is Braid's; a settled run whose Sandbox stays is
    // the place's. The leftover outranks a failure that is no verdict (the instrument's own, or a
    // plain error): a Sandbox someone keeps paying for is the more important thing the cell found.
    const unsettled = (cleanup.terminalRuns ?? []).some(
      (stop) => !SETTLED_STATUSES.includes(stop.statusAfter),
    )
    const noVerdictYet =
      failure === undefined || !(failure instanceof CellFailure) || failure.layer === 'instrument'
    if (noVerdictYet) {
      const earlier = failure
      failure = new CellFailure(
        'assertion-failed',
        'TERMINAL_SANDBOX_LEFT_RUNNING',
        "the runner's terminal run was stopped, but its Sandbox was still running when the wait ended; the matrix deleted it by id",
        {
          layer: unsettled ? 'braid' : 'place',
          observed: {
            sandboxes: leftRunning,
            stopped: cleanup.terminalRuns,
            probe: evidenceValue(outcome),
            ...(earlier === undefined
              ? {}
              : { otherFailure: { code: earlier.code ?? earlier.name, message: earlier.message } }),
          },
        },
      )
    } else failure.observed = { ...failure.observed, sandboxLeftRunning: leftRunning }
  }
  if (failure !== undefined) {
    failure.cleanup = cleanup
    if (session !== undefined && !(failure instanceof CellFailure))
      failure.stderrTail = String(session.stderr ?? '').slice(-2_000)
    throw failure
  }
  // A probe that passed while its cell left something behind is not green: what stays admitted at the
  // place (a provider session, a Sandbox, a stored credential) outlives the run.
  const left = cleanupProblems(cleanup)
  if (left.length > 0) {
    const incomplete = new CellFailure(
      'error',
      'CLEANUP_INCOMPLETE',
      `the probe passed, but the cell did not release everything it admitted: ${left.join('; ')}`,
      { layer: 'instrument', observed: { left, probe: evidenceValue(outcome) } },
    )
    incomplete.cleanup = cleanup
    throw incomplete
  }
  return { observed: outcome, cleanup }
}

/**
 * The `execute` step of a terminal cell: name every run Braid's TUI started so the place can release it,
 * stop the ones still open through `cancel_run`, then hand back what the terminal probe found. A probe may
 * return `afterStop({ state })` to finish its checks on the ended run.
 */
export async function stopTerminalRuns({ rpc, result, prior }) {
  const before = await rpc.state()
  const stopped = []
  // Kept on the cell's cleanup record whatever the probe's outcome: what each stop was asked and
  // answered decides who owns a Sandbox that outlives its run.
  result.terminalStops = stopped
  for (const run of before.state?.runs ?? []) {
    result.runIds.push(run.id)
    // A detached terminal run can read `unknown` while its runner still lives, so only a settled status
    // is left alone.
    if (SETTLED_STATUSES.includes(run.status)) {
      // Recorded too: whether a stop was sent decides who owns a Sandbox that outlives the run.
      stopped.push({
        runId: run.id,
        statusBefore: run.status,
        cancel: 'not sent: the run had already ended',
        statusAfter: run.status,
      })
      continue
    }
    const answer = await rpc.call('cancel_run', {
      runId: run.id,
      reason: 'capability matrix terminal cell complete',
    })
    const ended = await rpc.poll(
      run.id,
      ({ run: current }) => SETTLED_STATUSES.includes(current?.status),
      { timeoutMs: 30_000, stopAtTerminal: false },
    )
    stopped.push({
      runId: run.id,
      statusBefore: run.status,
      cancel: answer.type === 'ack' ? 'accepted' : (answer.code ?? answer.type),
      // `cancel` says only that Braid answered. The outcome it gave the stop (accepted, already
      // applied, rejected or unknown) says why a run did or did not settle.
      acknowledgement: evidenceValue({
        outcome: answer.outcome,
        control: answer.control,
        replayed: answer.replayed,
        result: answer.result,
      }),
      statusAfter: ended.run?.status,
    })
  }
  if (prior?.failure !== undefined) {
    if (prior.failure instanceof CellFailure)
      prior.failure.observed = { ...prior.failure.observed, stopped }
    throw prior.failure
  }
  const { afterStop, ...found } = prior?.outcome ?? {}
  const open = stopped.filter((entry) => !SETTLED_STATUSES.includes(entry.statusAfter))
  if (open.length > 0)
    throw new CellFailure(
      'error',
      'TERMINAL_RUN_NOT_STOPPED',
      "the probe passed, but Braid did not stop the runner's terminal run when asked",
      { layer: 'braid', observed: { stopped, probe: evidenceValue(found) } },
    )
  // A probe whose verdict needs the ended run (usage arrives when the runner exits) reads it here.
  let verdict = {}
  if (typeof afterStop === 'function') {
    try {
      verdict = await afterStop({ state: (await rpc.state()).state })
    } catch (error) {
      if (error instanceof CellFailure) error.observed = { ...error.observed, stopped }
      throw error
    }
  }
  return { ...found, ...verdict, stopped }
}

/** What a cell's cleanup record says is still admitted somewhere; empty when everything was released. */
export function cleanupProblems(cleanup) {
  const left = []
  if (cleanup.place?.complete === false) left.push(`place release failed: ${cleanup.place.error}`)
  for (const sandbox of cleanup.sandboxes ?? [])
    if (sandbox.deleted !== true) left.push(`Sandbox ${sandbox.id} is not confirmed deleted`)
  if (cleanup.credential?.removed === false)
    left.push(`stored credential not removed: ${cleanup.credential.error}`)
  if (cleanup.braid?.exited === false) left.push('the Braid process did not exit')
  return left
}
