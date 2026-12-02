# Profiles and connections

## Mental model

Braid presents three separate choices.

1. A profile answers “which agent is this?”
2. A connection answers “where and with which account can it run?”
3. Run overrides answer “which runner, model, and effort should this turn use?”

Combining these choices in one hidden model string would destroy profile portability and make execution placement ambiguous.

## Canonical profile

Braid imports `AgentProfile`, `AgentProfileRef`, profile schemas, security helpers, merge helpers, validation types, and harness compatibility helpers from the current `agent-interface` package.

Braid does not define a Braid profile schema.

The structured editor covers every canonical field.

| Group | Canonical fields |
| --- | --- |
| Identity | `name`, `description`, `version`, and `tags` |
| Prompt | system prompt and additional instructions |
| Model | default, small, provider, reasoning effort, and model metadata |
| Runner | optional profile harness preference |
| Access | permissions and enabled tools |
| MCP | local stdio, remote HTTP or SSE, disabled servers, and metadata |
| Hub | connected-account identifiers, allowed capabilities, and aliases |
| Delegation | named subagents, models, tools, permissions, steps, and metadata |
| Resources | generic files, tool files, skills, agents, commands, instructions, executability, and failure policy |
| Hooks | command, timeout, blocking behavior, matcher, and environment |
| Modes | description, model, prompt, tools, permissions, and metadata |
| Confidentiality | TEE choice, attestation challenge, sealed behavior, and refresh requirement |
| Extensibility | metadata and namespaced backend extensions |

Unknown canonical fields introduced by a newer compatible package remain visible and round-trippable through the raw view.

An installed Braid version refuses to save a profile whose schema version it cannot preserve losslessly.

## Profile sources

Braid supports inline profiles, provider catalog identifiers, local canonical profile files, package-provided profiles, and GitHub-backed resources already expressible by `AgentProfileRef` and resource references.

The first release must not invent a remote Braid profile catalog.

Profile source adapters produce the canonical object, source label, immutable source reference when available, source revision, and write capability.

Braid discovers sources in this order for presentation, without merging them automatically.

1. An explicit `--profile` argument or import path.
2. Profiles explicitly listed in trusted workspace `.braid/config.json`.
3. Profiles explicitly listed in user Braid configuration.
4. Provider-named profiles returned when `profile.namedProfiles` is true.
5. Recently used profile references that still resolve.

Discovery never recursively scans a home directory or executes a profile file as code.

Executable TypeScript or JavaScript profile modules are not loaded in the main Braid process.

If code-defined profiles are supported, they resolve in a restricted helper process and must emit a validated serializable `AgentProfile` with no credential access.

## Selection precedence

Selection chooses one base profile rather than field-merging unrelated discovered profiles.

The selected base profile follows this precedence.

1. Explicit command-line selection for the current launch.
2. Existing branch selection.
3. Trusted workspace default.
4. User default.
5. First-run selection.

A branch created by `/fork --profile` is bound to that profile, because its provider session was created from it.
The binding takes precedence over the list above for that branch: every later turn on it, and every branch or clone created from it, uses the bound profile, while a command-line or newly selected profile applies to unbound branches.
The fork resolves its reference through the same catalog and validation as `/profile` and never reads a source outside it.
The [fork contract](06-conversations-forks-and-analysis.md#fork-operation) defines the handoff.

Runner, model, effort, mode, and connection are separate run overrides.

The effective runner follows explicit next-run override, branch override, profile harness preference, then canonical preferred-runner helper.

The effective model follows explicit next-run override, branch override, then profile default.

The effective effort follows explicit next-run override, branch override, then profile reasoning effort.

The effective connection follows explicit next-run selection, branch selection, trusted workspace default, then user default.

An explicit user action may create a derived profile using the canonical `mergeAgentProfiles` helper, but the preview must show every changed path and the result is saved as a new profile source or explicit overwrite.

Braid never stores run overrides back into the source profile without `Save to profile` and a diff confirmation.

## Profile resolution and snapshot

Before admission Braid performs the following operations.

1. Resolve the selected profile reference through its source adapter.
2. Validate the serializable value with the current canonical schema.
3. Resolve permitted remote resources through the current shared resource resolver with explicit network and workspace policy.
4. Ask the selected provider to validate the profile against live capabilities.
5. Apply only explicit run overrides through canonical helpers.
6. Show normalization, snapping, ignored selectors, warnings, errors, and unsupported dimensions.
7. Canonicalize the effective redacted value and compute its SHA-256 digest.
8. Commit the source reference, source revision, canonical snapshot, digest, capabilities, validation result, and overrides before dispatch.
9. Attach the provider's post-materialization receipt after admission.

Provider normalization is visible as a diff against the selected snapshot.

An error blocks admission.

A warning permits admission only when provider validation explicitly classifies it as non-fatal and the user or a recorded workspace policy accepts that exact warning code.

An informational issue does not require confirmation but remains in the run receipt.

Braid never locally guesses whether dropping a field is safe.

## Runner, model, and effort selection

The runner selector is populated from the canonical harness type and live connection capabilities.

The selector does not advertise a runner merely because its name exists in the type union; the chosen connection must prove it can execute it.

For each runner Braid uses current canonical helpers to determine model support, preferred runner, model snapping, runner snapping, available reasoning efforts, and whether model, effort, or selectors are honored.

A snapped value is displayed as a proposed effective value with the original value beside it.

The user can accept the one-run snap, choose another value, select another runner, or cancel.

Braid never silently increases reasoning effort and never turns reasoning on when the requested effort is `none`.

When a runner ignores model or effort, the status line labels the field `runner-controlled` and the run receipt stores the ignored override.

Model discovery results are connection-scoped, carry a retrieval time and source, and refresh without replacing an active user selection by list position.

## Profile learning and runner advice

After a run finishes, `/feedback accept [reason...]` or `/feedback reject [reason...]` records an explicit task judgment.
`/feedback list` shows the selected conversation's judgments and run references.
Written reasons supply preference lessons; a judgment without a reason records the outcome but contributes no instruction.
Permission approvals do not become task-quality feedback.
The [feedback contract](06-conversations-forks-and-analysis.md#feedback-trajectory) defines persistence and export scope.

`/profile learn` creates an unmeasured draft from the current profile and reasons recorded in the selected conversation.
Braid uses Eval's preference-memory helper and Interface's canonical guidance composition, replacing its previous feedback guidance instead of stacking copies.
The preview shows each lesson and its source, the exact canonical profile patches, and the complete candidate.

The candidate follows the existing profile export rules before lessons are added.
Private metadata and credential-bearing values are redacted, and the preview reports when this changes the source profile.
Review those changes before reuse; redaction is not a replacement for configuring the required secret references.

`/profile learn <new-file>` opens the same preview with a save action.
`Ctrl+S` saves that reviewed candidate to a new file; an existing file is never overwritten.
`Esc` closes the preview without saving, and saving does not select the candidate.
Select it explicitly with `/profile <new-file>` when ready; normal profile validation and provider capability checks still apply.

`/runner advice <task>` sends the next task, a bounded selection of this conversation's explicit feedback, and compatible runner/model pairs from the profile catalog to the existing trace-analysis route.
It uses the latest completed or failed run on the selected branch as frozen trace evidence.
Catalog membership establishes a configured candidate; provider availability must still be checked before dispatch.
The analyst is asked to distinguish user judgments from trace evidence, account for missing comparisons and unknown costs, and say when the evidence is insufficient.
The recommendation does not change the runner or profile and may incur analysis model charges.

Headless clients use the same application operations:

| Command | Behavior |
| --- | --- |
| `learn_profile` | Returns the unmeasured candidate, profile digests, exact patches, lessons, feedback identifiers, and redaction flag. Takes no parameters and writes no file. |
| `save_profile` | Saves the reviewed `profile` at `ref` using an operation identifier. Set `createOnly: true` to refuse an existing target. |
| `runner_advice` | Requires an operation identifier and `task`; optional `source` selects a run instead of the default `last`. An identical retry replays the first request's stored result while its frozen source remains available. |

These commands retain corrections and support an explicit runner choice.
A `/profile learn` draft is unmeasured; `/learn` below measures candidates before any of them is served.

## Learn a profile version from your sessions

`/learn` proposes changes to the active AgentProfile from what you and your agents did, replays your own finished tasks under each change, and promotes a change only when the replays show it helps.
Every promotion is a new profile version you can roll back.

1. **Mark held-out tasks.** After a run finishes, `/learn task [--family name] [--timeout seconds] -- <check...>` keeps its request and the check that decides whether an answer passed.
   The check is a command you write; it runs without a shell in a fresh copy of the workspace at the last commit before the run started, with the answer's path in `BRAID_REPLAY_ANSWER`.
   Exit 0 is a pass, any other exit is a fail, and a check that cannot run or times out has no result.
   The candidate never sees or changes the check.
   A family groups tasks of one kind so a change cannot buy success on one kind with failures on another.
2. **Propose.** `/learn propose [--since days]` reads the last 30 days by default.
   It reads Braid's runs and feedback reasons in this workspace, and two other harnesses through Eval's session readers.
   Claude Code sessions come from `~/.claude/projects`.
   Codex sessions come from `~/.codex/sessions`, or `$CODEX_HOME/sessions` when that is set.
   Codex has no skill tool, so a shell command that reads a skill's `SKILL.md` counts as invoking it.
   Both harnesses' sessions are joined to the change ledger at `$CHANGE_LEDGER_DIR/changes.jsonl`, which defaults to `~/.local/state/change-ledger/changes.jsonl`.
   The harness hooks and CLI Bridge append to that file: one row for each commit and pull request a session made, and from CLI Bridge one row per turn.
   A missing directory or ledger file reads as no source.
   It proposes up to six kinds of candidate, each a profile diff:
   - a **skill** your sessions use often, pinned to the commit and SHA-256 of a clean file in a GitHub checkout, with the provenance record that Interface's `mountSkill` writes.
     The committed text files beside its `SKILL.md`, such as `references/` and scripts, mount with it through Interface's `mountSkillDirectory`, each pinned to the same commit with its own record and its executable bit.
     They mount under the profile harness's skill directory, and every runner's materializer writes them beside the skill's `SKILL.md` in its own skills directory, so relative links hold on any runner; a binary file, a link or a submodule is not mounted, and the candidate's evidence says which;
   - a **workflow**: an inline skill for two skills your sessions run in that order in at least two sessions, with both skills pinned;
   - **instructions** from feedback reasons, through the same lesson composition as `/profile learn`;
   - a **removal** of an inline skill the profile carries;
   - a **child profile**: a subagent type your Claude Code sessions start, added to the profile's `subagents`.
     Its definition is the Claude Code file whose frontmatter `name` is that type, from the workspace's `.claude/agents`, then `agents` beside the Claude Code projects folder (`~/.claude/agents`).
     The file must be clean in a GitHub checkout; it is pinned to its commit, with the file's SHA-256 recorded under `subagentSources` in the profile's extension.
     The child carries the definition's description and prompt.
     The definition's other settings, such as `tools` and `model`, are Claude Code names, so they are not carried; the evidence lists them, and the child runs with the parent's tools, permissions and model.
     Every runner whose materializer writes subagents writes the child in its own format: Claude Code, Codex, OpenCode and Gemini.
     A built-in type, a plugin's type and any type that is not a lowercase name have no definition to mount and are skipped with the reason.
   - an **instruction block**: one rule from an instruction file your sessions loaded, such as a `CLAUDE.md`, an `AGENTS.md`, a private layer or a memory index, added to the profile's instructions.
     Eval's session readers name each file Claude Code loaded, with its scope and text.
     A block is one list item without its marker, one paragraph, one table row under its header, or a fenced code block with the paragraph that introduces it.
     Only a file's newest loaded text is split, so a rule you have since removed is not proposed; the sessions that loaded a block are counted through every version of every file that holds it.
     Blocks are ranked by BM25 against the held-out tasks the active profile failed in its latest measurement, using each task's request and what its check printed.
     A term weighs the share of those tasks that use it, and less the more blocks hold it.
     Passed tasks are not subtracted: their words differ from the failed tasks' mostly by the kind of task, and subtracting them ranked a block naming the failing kind of task above the rule that fixed it.
     Before any measurement of the active profile, blocks are ranked against every task; a block whose terms overlap a better-ranked block's by half or more is left out.
     The candidate's evidence names the file, the lines, the SHA-256 of the loaded text, whether the file on disk still holds the block, and the terms it matched.
     The block is composed into `prompt.instructions` as profile guidance from `braid.instruction-file`, and its file, lines and digests are recorded under `instructionSources` in the profile's extension.
     Codex joins the `AGENTS.md` files it finds into one text without naming them, so its loaded text has no file and line and is skipped with the count of sessions.
     The text stays in your learning store; Braid copies none of it anywhere else.
   A skill the profile already carries, inline or by a GitHub reference, is not proposed again; the proposal lists it as skipped.
   A skill without a clean, pinned file, or with uncommitted changes to a tracked file beside it, is skipped with its reason.
   A removal takes the skill's files and records with it; a learned instruction block the profile carries is a removal candidate too.
   Invocations of one skill version are counted together across harnesses, and the evidence gives each harness's share.
   A skill, workflow or child-profile candidate also records what the sessions behind it came to, one count per session:
   - **made a change**: the ledger, or a pull request URL the transcript prints, names a commit or pull request of the session or of a session that spawned it;
   - **made none**: the ledger's writer observed the session and recorded no change;
   - **unknown**: no writer observed the session, the ledger has a change it could not place in the session, or a CLI Bridge turn said its changes may be incomplete.
   Unknown is never counted as none: a transcript that shows no change proves nothing about commits.
   This is the join Eval's procedure registry makes, and it is evidence for you to read; the measurement decides what is kept.
   A change made is not a change merged: Braid does not read whether a change merged.
3. **Measure.** `/learn measure [--kind kind]...` replays every task under the active profile once, then runs Eval's skill eval for each candidate against it on the same tasks.
   `--kind` measures only the proposal's candidates of that kind, such as `--kind instruction-block`.
   The measurement keeps the active profile's result and check output on each task, which the next proposal ranks instruction blocks against.
   The blind judge sees each pair of answers with its check verdict and prefers a pass to a fail; anything else is a tie.
   A removal is measured as the unit it removes, so `keep` means removing it loses answers.
   The panel shows the decision (`keep`, `cut` or `inconclusive`) and why, wins, losses and ties, pass rates, the worst family on each side, and each side's loaded tokens.
   Loaded tokens are an estimate (characters / 4) of the text the profile always loads: prompts, instructions, inline skills, tools, agents and commands.
4. **Promote.** A candidate is promotable under one of two rules, and the panel names the rule it was judged by:
   - addition (more loaded tokens): the skill eval keeps it, and the paired decision clears 0;
   - compression (equal or fewer loaded tokens): the skill eval does not keep what was removed, and the paired decision clears the margin.
   - The paired decision is agent-eval `decidePairedPromotion`: Tango's score interval on pass/fail pairs, a McNemar exact veto only when the threshold is not negative, and a refusal of a zero-width interval. Replays that share a task count once. An addition must clear 0. A compression is non-inferiority and must clear -0.314, the noise bound of the 39-task learn.1 measure. A measure below the decision's minimum paired tasks refuses, and the refusal names that n.
   - A family losing tasks is not a separate refusal. Braid does not count net losses per family.
   Any task without a result blocks promotion.
   `/learn promote [candidate]` selects the chosen candidate, by default the promotable one with the highest worst-family success and then the fewest loaded tokens, as profile version `learn.N`.
   `--override` promotes a candidate the gate refused and records that it was overridden.
5. **Roll back.** `/learn rollback` selects the profile the active version replaced and records the rollback.

The next run on any runner uses the promoted profile, and its run receipt names the version.
`/learn` with no action opens the panel: sources read, tasks, candidates with their measurements, versions, and the latest run served by a learned version.
The Sources row gives each harness's sessions, skill invocations and unreadable files, and what its sessions came to, then the change ledger's rows, the sessions it joined, and lines that are not rows.

Everything stays in a private local store: `learn/` beside Braid's state, or `BRAID_LEARN_DIRECTORY`.
It holds the tasks, the proposal, every measurement, each version's profile, and a search ledger per measurement at `searches/<id>/ledger.jsonl`.
The ledger is Eval's search ledger: each candidate is a node keyed by the SHA-256 of the unit it adds, and each replay is a scored cell, so `agent-eval procedure-registry --ledger <path>` reads it.
Each ledger names the learner that wrote it by agent-eval `hashCanonical` of the learner's settings, so a change to how Braid learns shows up as a new procedure revision.
`BRAID_LEARN_CLAUDE_CODE_PROJECTS`, `BRAID_LEARN_CODEX_SESSIONS` and `BRAID_LEARN_CHANGE_LEDGER` point the readers at another Claude Code projects directory, Codex sessions directory or ledger file.
`agent-eval procedure-registry <sessions> [--harness codex] --change-ledger <ledger> --ledger <path>` reads the same sessions, ledger and search ledger.

What this does not do:
- Replays run on the active connection and can use model quota; a subscription seat reports no price, so cost shows as unknown.
- A small task set rarely gives `keep`: the skill eval needs enough tasks that differ between the arms, and says so when it is inconclusive.
- Replays use a fresh git worktree of the run's workspace; a task outside a git repository replays in an empty directory.
- Learned versions are not shared, published or routed automatically.

### The learner is a profile too

How Braid learns is itself an AgentProfile, `braid-learner`, with its settings under `extensions.braid.learning`: the sources it reads, the candidate kinds it proposes, how many skills, removals, child profiles and instruction blocks, how many session rows it tries, how many sessions a workflow needs, and the seed and concurrency of its replays.
`/learn propose` and `/learn measure` use the active learner, and each proposal and measurement records it.
Braid's default learner is active until a learner version is promoted.

1. **Measure.** `/learn learner measure` splits your tasks per family by the learner's seed: the larger half of each family is held out, the rest are selection tasks.
   It builds up to five one-change variants of the active learner: bring back a kind it dropped, propose twice as many skills, or stop proposing one kind.
   Every learner, the active one first, proposes from the same sources, measures its candidates on the selection tasks under the rules above and picks one, or keeps the active profile when none passes.
   Its instruction blocks are ranked against the selection tasks only.
   Each pick then replays on the held-out tasks.
   Replays are shared by profile, so a candidate or pick that several learners share runs once.
2. **Promote.** A variant is promotable only when its pick's worst-family success on the held-out tasks is higher than the active learner's pick, with every held-out replay known; a tie keeps the active learner.
   `/learn learner promote [variant]` saves it as learner version `learner.N`, by default the promotable variant with the highest held-out worst-family success and then the fewest candidates.
   `--override` promotes a refused variant and records that.
   The promoted learner changes what the next `/learn propose` proposes; it does not change the active agent profile.
3. **Roll back.** `/learn learner rollback` restores the learner the active version replaced.

The learner's rounds, versions and profiles live in `learner/` inside the learning store, with a search ledger per round at `learner/searches/<id>/ledger.jsonl`.
In that ledger each learner is a node keyed by its settings' SHA-256, with the active learner as the root and each variant's profile diff on its edge; the selection tasks are the train split, and each node's cells are its pick's held-out replays.
The held-out tasks judge picks the learners never chose on, but they also choose between learners, so a promoted learner's held-out score is the score it was selected by, not a fresh estimate.
A round costs one replay per distinct profile per task: the active profile on every selection task, each distinct candidate on the selection tasks, and each distinct pick on the held-out tasks.

### Test a learned procedure pack on new work

Replays on finished tasks show what a change would have done.
The canary shows what it does: each new task brief is randomly assigned to a group, and the groups' later outcomes are compared.
Each brief that names a skill goes to one of two groups.
In the control group the brief goes out as written.
In the candidate group Braid appends the procedure pack it learned from that skill's past sessions.
A procedure contract supplies the procedures: agent-eval trace-contract rules over what an agent ran and said, each with a label, plus a catalog that gives one sentence per label.

1. **Learn the packs.** `braid canary pack --contract <file> --procedures <file> --out <dir> [--days <n>] [--skills <a,b>]` reads your Claude Code and Codex sessions from the last `n` days (default 30) and checks each one against the contract.
   A skill gets a pack when 5 or more of its sessions could be checked.
   The pack lists up to 6 procedures that 2 or more of those sessions broke, most-broken first, each with how often it was broken.
   `manifest.json` in the output names each pack's file and digest.
2. **Seal.** `braid canary seal --protocol <file>` writes the protocol as the ledger's first entry and seals its analysis rule with agent-eval's `sealRandomizedCanaryRule`.
   The protocol holds the eligibility rule, the randomizer's seed commitment, every pack digest, the served Braid revision, the outcome checker's digest, the cutoff, the maturity and the readout date.
   Nothing is assigned before the seal, and a ledger that already holds a protocol is refused.
3. **Assign.** `braid assign <task-id> --skill <name> --repository <owner/name> [--format text|json]` prints the arm and the text to append to the brief.
   The arm is the low bit of HMAC-SHA256(seed, experiment id, NUL, task id), so it is fixed before the task runs and can be recomputed once the seed is revealed at readout.
   Both arms carry the line `Braid-Assignment: <id>`, which every pull request of the task repeats.
   Asking again for the same task returns its original assignment.
   A task is turned away (exit 3) after the cutoff, when no pack was sealed for its skill, or when its repository already holds the capped number of assignments.
   A turned-away task is recorded too, so the ledger lists every arrival; its brief goes out as written.
4. **Watch.** `braid canary status` verifies the ledger's chain and counts assignments by arm.
   `braid canary observe --contract <file>` reads this host's sessions since the seal.
   The contract must be the one the protocol sealed.
   For each assignment, observe finds the sessions whose user turns carry its line, typed or injected (a brief a coordinator sends through a CLI Bridge arrives as an injected turn), and reports their procedure mistakes per rule, input and output tokens, and the time from first to last event.
   A value with no evidence behind it stays null and is never counted as zero.

The ledger is a hash-chained JSONL file: each entry names the digest of the one before it, and that digest is agent-eval `hashCanonical`.
When the ledger sits in a git checkout with an `origin`, every append is a commit pushed to `origin`'s `main`, so the remote's order is the ledger's order across hosts.
The configuration (`--config`, else `BRAID_CANARY_CONFIG`, else `canary/config.json` in Braid's data directory) names the ledger file, the seed file (32 or more bytes, readable only by its owner) and the pack directory.
5. **Read out.** `braid canary readout --outcomes <file>` joins the checker's outcomes to the assignments made at or before the cutoff and calls agent-eval `decideRandomizedCanary`.
   The file is `{ outcomes, witness }`. Each outcome names one assignment's checked result, cost, trace and the digests of what was served and what checked it.
   The witness names when the checker closed and attested the cohort, and whether the confirmatory family slot was reserved before traffic.
   The freeze time is the cutoff plus the registered maturity. Braid does not compute an interval; a cohort below the decision's minimum of 40 clusters is refused by that decision.

The checker's outcomes are decided outside Braid. The readout's interval is not.

Headless clients send `learn` with an operation identifier and `action` (`status`, `task`, `propose`, `measure`, `promote`, `rollback` or `learner`).
`task` takes `check` (a string array) and optional `runId`, `family` and `timeoutSeconds`; `propose` takes `sinceDays`; `measure` takes `kinds` (a string array of candidate kinds); `promote` takes `candidateId` and `override`.
`learner` takes `step` (`status`, `measure`, `promote` or `rollback`); its `promote` takes `variant` and `override`.
Each returns the stored record the action wrote: the task, proposal, measurement, learner round or version entry, or the whole status.

## Profile picker

Each row shows profile name, description, version, tags, source, last validation result, and last used runner when available.

Rows with the same display name remain distinct by source and digest.

Search covers name, description, tags, source, runner preference, tool, skill, and connection capability.

Selecting a profile opens a compact effective-run preview before changing an active branch.

The preview shows identity, prompt summary, runner/model/effort, permission summary, tool count, MCP and Hub connections, subagents, resources, hooks, modes, confidentiality, source, digest, validation, and unsupported dimensions.

Raw prompt and secret-bearing fields remain folded until explicitly inspected.

## Profile editor

The structured and raw views edit one in-memory canonical draft.

Changes in either view validate immediately and preserve cursor and folded state when switching views.

The editor distinguishes schema errors, provider errors, security warnings, and style suggestions.

The permission editor makes inherited object policies and exact tool keys visible.

MCP command, argument, environment, working-directory, URL, and header fields are treated as security-sensitive and receive a resolved execution preview.

Hub connection capabilities are selected from the authenticated Hub contract rather than typed as unchecked strings when discovery is available.

Resource references preview immutable repository, ref, path, content digest, destination, mode, and conflict behavior.

Confidential settings explain that a request is not proof of confidential execution and that attestation evidence must be verified after placement.

Save writes to a temporary sibling with restrictive permissions, validates the written bytes, fsyncs, and atomically renames without following a planted symlink.

An external file modification since editor open produces a three-way diff and never overwrites silently.

Read-only, package, and provider-catalog profiles can be saved only as a new local profile.

## Profile import and export

Import accepts a local file, stdin, pasted canonical value, or immutable repository resource supported by the source adapter.

Import validates before adding the source reference to configuration.

An imported profile with local paths shows each resolved path relative to the profile source and workspace.

Export emits canonical JSON by default, with optional source-format preservation when lossless.

Export redacts credential values, secret environment values, confidential challenge material when classified secret, and runtime receipts that may contain secrets.

Export includes a machine-readable profile digest and schema package version.

Run admission hashes the exact validated profile but persists only its redacted snapshot and digest.

## Connection model

A connection is a Braid record containing non-secret metadata and an opaque credential reference.

```ts
type ConnectionKind = 'cli-bridge' | 'tangle-inference' | 'tangle-sandbox'

interface ConnectionRecord {
  id: string
  kind: ConnectionKind
  name: string
  endpoint?: string
  credentialRef?: string
  providerOptions: Record<string, unknown>
  createdAt: string
  updatedAt: string
  lastHealth?: ConnectionHealth
}

interface ConnectionTransportOptions {
  transport?: 'http' | 'https' | 'sse'
  lifecycle?: 'ephemeral' | 'retained'
  idleTtlSeconds?: number
  resources?: { cpu?: number; memoryMb?: number; diskMb?: number; gpu?: string }
  // Tangle Sandbox only. Names and references; values never appear.
  secrets?: string[]
  modelCredentials?:
    | {
        command: string[]
        env?: string[]
        connectionKeyEnv?: string
        connectionEndpointEnv?: string
      }
    | { cliAuth: { account: string; secretEnv: string; format: 'token' | 'bundle' | 'files' } }
  // Tangle Sandbox and Tangle inference only. Router provider routing for every model call.
  routing?: { only?: string[]; allowFallbacks?: boolean; requireModel?: boolean }
}
```

This record is a Braid storage type, not a replacement for provider configuration types.

Provider options are validated by the current adapter before save and unknown sensitive values are not accepted into the generic record.

The saved connection catalog owns endpoint, kind, account, and credential-reference identity; journal replay may contribute only newer health observations when kind, workspace, endpoint, credential reference, and provider options still describe the same execution target.

JSONL can update secret-free metadata but cannot replace or remove an existing credential reference.

Credential replacement always uses the masked secure-storage flow.

## CLI Bridge connection

The setup view accepts endpoint, optional masked bearer credential input, default execution mode, and health timeout.

Every non-loopback CLI Bridge requires protected authentication before setup can persist it, even when its unauthenticated health response is healthy or unknown.

The default local endpoint must be loopback and first-run discovery rejects unencrypted non-loopback endpoints before sending health, model, or authorization requests.

A programmatically supplied non-loopback cleartext connection remains unavailable unless the product supplies an explicit trusted transport policy.

Setup calls bridge health, current model discovery, and provider capability checks.

Detected local bridge processes are suggestions and are not trusted until endpoint and authentication checks pass.

The runner list comes from live bridge model discovery and current provider support.

Before setup persists a selection, Braid probes the selected Bridge route for an exact `OK` completion.

Other runners use one visible output token.

Pi uses at most 256 total completion tokens because hidden reasoning shares that cap.
The probe respects a smaller authored total and omits the unsupported visible-only cap.

The effective model sent to the provider remains `<runner>/<model>` according to the provider adapter rather than hand-built in a view.

Catalog discovery therefore maps `pi/tangle-router/glm-5.2` to profile runner `pi` plus profile model `tangle-router/glm-5.2`; the connection route never becomes profile identity.

Startup configuration schema 2 stores that portable model, while schema-1 configurations generated by earlier Braid builds remove one matching runner prefix during load and reject a prefix that names another runner.

After setup applies the selected profile and connection, the same composer can send immediately through the replacement production application; restart is not required.

The run details retain bridge run identifier, provider session identifier, event cursor, execution placement, bridge version, runner version, and profile materialization receipt.

If the provider adapter reports detach false, Braid blocks detached exit for that run even when the raw bridge server could survive a socket disconnect.

## Tangle inference connection

The setup view accepts the current Tangle authentication method, endpoint or network selection when exposed by the provider, account or team context, and routing preferences supported by the runtime.

Braid does not store a model-provider API key inside an `AgentProfile`.

Model and route discovery come from the current runtime/provider API and are cached only as non-authoritative metadata.

The saved connection keeps the user-facing Tangle router root, while the Runtime adapter derives the OpenAI-compatible `/v1` API root without rewriting connection identity.

Every request Braid sends to the Tangle router carries `x-tangle-client: braid/<package version>`, so the router attributes the usage to Braid.
This covers Runtime Router turns, trace-analysis model calls, connection health, model verification, and the semantic eval route probe.
Runtime Router turns receive the header through `ExecutorContext.propagatedHeaders`, so Runtime keeps its own transport, retries, and usage parsing.
The semantic eval judge's completions go through `profileChatClient`, which exposes no header option; those requests are not yet attributed (tangle-network/agent-runtime#1330).
Sandbox turns reach the router through the sandbox sidecar and are outside this contract.

The run preview distinguishes inference routing from sandbox placement and does not claim a workspace exists.

Usage and cost display only provider-reported values and label unavailable pricing.

## Tangle sandbox connection

The setup view accepts the current Tangle authentication method, account or team context, endpoint when configurable, and default non-secret placement preferences.

Workspace creation may specify environment or image, repository and Git ref, working directory, resources, provider options, and explicit secret references through the shared provider contract.

The setup preview shows repository, ref, image or environment, CPU, memory, disk, region when selectable, network policy, confidentiality request, and secret names without values.

Connection health proves authentication and provider reachability but does not create a sandbox.

New setup records default to ephemeral lifecycle.

A connection configuration can set retained lifecycle with an idle limit from 60 through 604,800 seconds.

An idle limit is rejected for an ephemeral connection, and a retained connection without one is rejected.

A Tangle Sandbox connection can set `resources` to request CPU cores, memory, disk, and a GPU class.
Braid sends that request with every ephemeral, retained, and interactive environment create.
CPU, memory, and disk must be positive integers, and disk must be a whole number of GiB.
Braid rejects provider-native resource options and resources on other connection kinds.
Headless materialization receipts include the resource request in the environment request digest.
Interactive materialization receipts include a separate digest of the resource request.
The environment view shows the requested resources beside any values the provider reports.

A Tangle Sandbox connection can set `secrets` to stored Sandbox secret names, such as a GitHub token secret for `gh`.
Braid grants those names with every ephemeral, retained, and interactive environment create, and Sandbox injects each value under its name inside the environment.
Braid never reads or stores a value; the account owner creates the secret through the Sandbox secrets API or `acct sandbox`.
Headless receipts include the names in the environment request digest, interactive receipts carry a separate digest, and retained intent recovery refuses a changed list before create.

A Tangle Sandbox connection can set `modelCredentials` so that a profile whose `model.metadata.credentialSource` is `subscription` gets a model seat.
The `command` form names a resolver that the Tangle provider runs through its `createCommandModelCredentialResolver`; Braid never spawns it.
The provider calls it when it creates the environment and again for each fresh native turn, with the exact profile and a stable create or turn identity on standard input, and the resolver prints a public stored-secret reference.
Each request names `minimumValidUntil`, `MODEL_SEAT_VALIDITY_MS` after the call (in `src/adapters/connections/tangle-model-credentials.ts`), because an access-only seat such as a Codex subscription cannot refresh inside the sandbox and its account owner refuses a request without a deadline.
A resolver refusal ends the run with its cause, such as `Tangle credential command failed (exit 1)`; the provider does not relay the resolver's own message.
A retained subscription turn therefore carries its exact profile; managed turns omit it and keep their admitted request identity.
`env` lists variables from Braid's environment that the resolver reads, and Braid refuses the create with a plain message naming any that are unset.
`connectionKeyEnv` and `connectionEndpointEnv` name the variables that receive this connection's own Sandbox key and endpoint, so the seat lands in the account that creates the sandbox.
Braid reads the key from the operating-system credential store when the resolver runs and passes it only in the resolver's private process environment.
The `cliAuth` form names a stored native login. For a bearer-authenticated subscription, use a stored Sandbox secret name and the provider’s public HTTPS API root, for example `{"apiKeyEnv":"CODING_PLAN","baseUrl":"https://plan.example/api/v4"}`. Braid uses the matching proxy declaration on the profile or reads the stored grant’s public metadata from the connected Sandbox account. It requests only the paths and methods allowed under the model API root, with the issuer’s lifetime. Sandbox checks the grant at creation. A create-only connection can carry its public grant on the profile. The bearer stays with Sandbox.
For example, Discovery Lab's account owner is `{"command": ["acct", "sandbox", "resolve"], "connectionKeyEnv": "DISCOVERY_SANDBOX_API_KEY", "connectionEndpointEnv": "DISCOVERY_SANDBOX_BASE_URL"}`.
Managed profiles ignore the reference and never contact the resolver.

A retained connection for a subscription `claude-code` profile, such as Drew's exported default, uses these `providerOptions`:

```json
{
  "lifecycle": "retained",
  "idleTtlSeconds": 1800,
  "secrets": ["GH_TOKEN"],
  "modelCredentials": {
    "command": ["acct", "sandbox", "resolve"],
    "connectionKeyEnv": "DISCOVERY_SANDBOX_API_KEY",
    "connectionEndpointEnv": "DISCOVERY_SANDBOX_BASE_URL"
  }
}
```

The idle limit sits inside the retained range in `04-runtime-contracts.md`, and `acct` must run on the host that starts Braid.
`scripts/live-required/tangle-sandbox-braid-interactive.mjs --runner claude-code --profile <file> --provider-options <this file>` proves `/interactive`, detach, reconnect and terminal input with it.

Validation accepts only names, a command, and a seat reference.
It refuses a value map, an unknown field, a duplicate or malformed name, and any string that looks like a credential, with a plain message that never quotes the value.
`secrets` and `modelCredentials` are refused on other connection kinds.
`scripts/live-required/tangle-sandbox-braid-seats.mjs` runs one retained cloud turn in the Braid terminal with both references and records the tool trace, interaction requests, canary scan, and exact sandbox cleanup.

A Tangle Sandbox or Tangle inference connection can set `routing` to pin the Tangle Router providers for every model call it makes.
`only` lists the upstream providers that may answer, `allowFallbacks: false` forbids a substitute provider, and `requireModel: true` forbids a substitute model.
For a Tangle Sandbox, Braid sends it on every environment create; the Sandbox fixes it for the environment's lifetime and accepts it only for Router-backed OpenCode.
For Tangle inference, Braid passes it to Runtime's Router executor, which sends it on every Router request, and adds it to the model verification request.
Validation refuses an empty `only`, a non-boolean flag, an unknown field, and `routing` on other connection kinds.
The protected release selects its direct Router route independently of its native Sandbox profiles. The direct proof pins one provider and model on each request. Its free lane requires a qualified model ID ending in `:free` and the Router's published zero rates. See [protected Tangle proof configuration](08-verification.md#protected-tangle-proof-configuration).

The ephemeral path deletes its environment after one turn.

The retained resolver performs no create operation.

It rejects the connection before resource creation unless exact control and provider-backed dispatch lookup are both available.

After that check passes, the first admitted turn creates one environment with a deterministic Braid name, metadata owner, provider session, and retry key.

Braid records the exact provider run reference before replay, continuation, cancellation, or cleanup can claim the environment.

A fresh Braid process can discover, replay, and cancel that exact run before or after the reference commits.

Native follow-up turns remain unavailable until the provider proves a matching context boundary.

The retained release stress requires create, active-process disconnect, fresh-process replay, hidden workspace continuity, retry-safe cancellation, exact destroy, and zero account-level active-resource delta.

Checkpoint, environment fork, and interaction response remain disabled until their provider methods and live checks pass.

Attestation status is displayed only after cryptographic verification through the current confidential-execution contract.

## Connection picker

Each connection row shows name, kind, endpoint or network, account context, health, last check time, and capabilities relevant to the selected profile.

The picker tests health only on explicit refresh or a bounded stale interval and never blocks navigation on every open.

Unauthorized, unreachable, incompatible, rate-limited, and healthy are distinct states.

Selecting a connection with a running branch affects only the next run or a new branch and does not move the existing provider session.

Removing a connection lists conversations, active runs, environments, and credential references that depend on it.

An active or detached run blocks removal unless the user first rebinds the metadata reference or acknowledges loss of control.

Removing a connection never destroys a cloud environment automatically.

Before metadata removal, Braid writes a private credential-cleanup record containing only opaque references and the mapping mode needed to validate them after restart.

One per-config process lock spans reference checks, saved-catalog publication, journal commit, protected deletion, and cleanup-record removal, so concurrent connection changes fail without displacing an earlier obligation.

Successful removal deletes an unshared credential after the journal and saved catalog commit; a process restart retries an interrupted deletion, while any surviving shared reference prevents deletion.

Custom credential mappings fail closed when their resolver is unavailable, mismatched durable and protected references retain the cleanup record, and a native keyring false-return is accepted only after a read proves the credential is absent.

## Workspace trust

Braid keys a workspace by canonical repository root and repository identity when available, otherwise by canonical absolute path.

A new workspace starts untrusted for project configuration, executable hooks, local MCP commands, profile resource writes, and environment-variable references.

Trust confirmation previews every project-controlled Braid file and executable profile capability that would become active.

Trust is stored by workspace identity and configuration digest so a material change can require review.

Opening an untrusted workspace still permits a user-selected external profile with safe provider policy.

Symlinks, path traversal, device files, FIFOs, world-writable profile sources, and repository changes during materialization are handled according to the security plan.

## Permissions and secrets in profiles

`allow`, `ask`, and `deny` values remain distinct and Braid does not broaden object policies into a global allow.

An absent permission is interpreted only by provider validation and never displayed as allowed by Braid.

Secret MCP environment values, remote headers, hook environment values, provider keys, and workspace secrets must use explicit secret references before persistence.

Where the installed canonical schema accepts `AgentProfileConfigValue`, Braid emits `AgentProfileSecretRef` and resolves it only through the private `AgentProfileSecretProvider` execution path.

If the canonical profile field currently accepts only a raw string, Braid either keeps the profile ephemeral and warns before run or requires an upstream secret-reference type before durable save.

A value is classified as protected only when Braid stores an opaque credential reference and the credential adapter confirms protected storage; masking plaintext in a view does not qualify.

## Run receipt

Every admitted run exposes one immutable receipt containing the following data.

- Braid version and build digest.
- Canonical profile package version, source reference, source revision, effective snapshot, and digest.
- Connection identifier and kind without credential value.
- Reported provider capabilities and profile validation result.
- Requested and effective runner, model, effort, mode, and selectors.
- Workspace request, environment identifier, placement, and checkpoint when present.
- Runtime run, provider session, turn, branch, and operation identifiers.
- Provider and server versions when reported.
- Materialization digest, generated paths and modes, unsupported dimensions, and normalized values.
- Start, first-event, interaction, terminal, and receive timestamps.
- Usage, cost, outcome, replay cursor, and completeness state.

Linked pre-admission and post-admission records retain the exact requested values and failure boundary even when dispatch never starts.

## Profile and connection acceptance

| ID | Required proof |
| --- | --- |
| PC-01 | Every field in the installed `AgentProfile` schema round-trips through structured and raw editors without loss. |
| PC-02 | Unknown extension namespaces round-trip, while an unknown non-preservable schema blocks save. |
| PC-03 | Selection and override precedence passes a complete table test covering command line, branch, workspace, user, and profile defaults. |
| PC-04 | Canonical harness helpers determine every runner, model, effort, snap, and ignored-selector state; no Braid compatibility table exists. |
| PC-05 | Provider validation errors block admission and accepted warning codes are captured in the immutable run receipt. |
| PC-06 | A real CLI Bridge run proves exact profile materialization and matches the displayed materialization receipt digest and generated paths. |
| PC-07 | A real Tangle sandbox run proves inline profile delivery, placement, workspace request, capability capture, and immutable snapshot digest. |
| PC-08 | Credential scanning of configuration, database, logs, exported profile, screenshots, traces, and diagnostic bundle finds zero seeded secret values. |
| PC-09 | Atomic save tests cover concurrent modification, symlink replacement, partial write, invalid written bytes, and read-only source. |
| PC-10 | Workspace trust tests prove project configuration, hooks, local MCP, and resource writes remain inactive before digest-bound approval. |
| PC-11 | Connection health distinguishes healthy, unauthorized, unreachable, incompatible, and rate-limited outcomes without creating external resources. |
| PC-12 | Removing a connection cannot silently cancel a run, destroy an environment, orphan an unacknowledged secret reference, erase historical receipts, lose a concurrent cleanup obligation, or delete through an unverified credential mapping. |

## Registered environment providers

A saved `agent-provider` connection names its installed Runtime adapter in `providerOptions.provider`.
Its existing endpoint, account, region, credential reference, workspace request and resource fields keep their current meanings.
The bundled Daytona adapter constructs a Runtime registry with the selected credential, endpoint and explicit target region. Its current exec-only contract refuses agent execution and context transfer before creating a sandbox.
The bundled E2B route refuses construction until its shared adapter can bind an explicit endpoint; it never falls back to ambient credentials or transport settings.
An embedding application can construct a Runtime provider registry through `connectionOptions.providerRegistryFactory` for any other adapter and that exact saved connection.
The callback receives only that connection's validated endpoint and origin-bound credential; it must construct adapters for the selected account and region.
Braid never loads executable provider configuration from a workspace file.

Two connections with the same provider name retain separate adapter instances.
Admission binds the connection ID and a digest of its transport configuration, and first dispatch and later controls keep the admitted adapter even after the picker changes.
After restart, a changed transport or credential reference blocks control until the admitted configuration is restored.
Legacy receipts without the digest still route by their saved connection ID.
Workspace fork and cleanup lookups use the source run's admitted connection too.

Providers own profile validation, environment creation, retained sessions and context attachment.
Braid refuses unsupported keyed execution, workspace restore and context attachment before allocation.
Exec-only adapters such as the currently published Daytona and E2B adapters do not become full agent runners by registering them.
A context handoff uses the shared selected-context request builder, the complete accepted destination profile, and a canonical receipt.
Workspace snapshots contain manifest and archive references only; the accepted plan binds the complete snapshot-reference digest.
