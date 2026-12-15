# Braid 0.3.29 release notes

A new user who picks Tangle Sandbox or Tangle Inference in setup now gets a profile that runs there and bills their Tangle account. Until now, both picks failed on the first task.

## Paying for a run

- **Tangle Sandbox runs the bundled `coding-agent` profile** (OpenCode on `tangle-router/glm-5.3`; #417).
  - On 0.3.28 and earlier, picking Tangle Sandbox kept the keyless OpenCode route. The sandbox ran it from its shared address, and the first task failed 7.7 s after sending with "Free usage exceeded, subscribe to Go". That pointed the user at OpenCode's subscription, and the account was charged compute but no model use.
  - Setup now selects `coding-agent` when Tangle Sandbox is picked and no profile was chosen first. A profile chosen by hand still wins.
- **Tangle Inference runs the new bundled `router-chat` profile** (`cli-base`, GLM-5.3 through Tangle Router; #418).
  - Picking Tangle Inference used to fail at once with `CONNECTION_MODEL_HARNESS_MISMATCH`, because setup offered no profile that connection can run.
  - `braid --profile router-chat` also works.
- **The key prompt names the key and where to create it.** It used to read only "credential · Tangle Sandbox".

Measured live on the release-proof account: on Tangle Sandbox with `coding-agent`, a task reaches its first answer in 7.5 to 8.4 s (n=4).

## First run

- **Setup checks the preselected agent while you read the review** (#420).
  - The check is one real model turn. It used to start when you pressed Enter, so you waited for the whole turn.
  - It now starts when the review is drawn. In two Tangle Sandbox runs, after an 8 s read Enter reached the composer in 0.02 to 0.10 s, against 2.1 to 3.5 s before.
  - Nothing is saved or activated without a passing check of exactly the selection you apply. A changed selection gets its own check.
- **The setup screen arrives sooner** (#420). On a first run Braid now starts the local Bridge before loading its own modules, so Braid's share of the setup screen fell from 1.4 to 2.3 s to 0.17 to 0.27 s in the same runs.

- **A spent free quota now leads to the paid route** (#421). When OpenCode's keyless route answers "Free usage exceeded, subscribe to Go", Braid adds a next step. The step names the bundled Tangle profile and Setup's Tangle connection. Setup opened from the command palette after a restart also offers both bundled Tangle profiles now; before, its list held only the active profile.

## Known issues

- A release's first-turn check can stall when OpenCode's free model does not answer (board #11489).
