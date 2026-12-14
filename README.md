<h1 align="center">Braid</h1>

<p align="center">
  <b>Run Claude Code, Codex, Pi or OpenCode from one terminal, and check what any finished run proved.</b>
  <br>
  Switch agents mid-conversation, or branch the conversation to try another approach.
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/braid-hero-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/braid-hero-light.png">
    <img src="docs/assets/braid-hero.gif" width="880" alt="Braid in a terminal on a small JavaScript project. Claude Code reads the code and the tests, edits src/slugify.js and runs npm test: all six tests pass. /ask then reviews the run and lists three findings, each quoting the test run, the test file or the source, and the finding about inputs that are still untested is sent into the conversation. Waits are cut; the clock in the title bar shows real elapsed time.">
  </picture>
</p>

## Install Braid

In your project's folder:

```bash
npm install --global @tangle-network/braid
braid
```

Braid works with the coding agents you have already installed and signed in to: [Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), [Pi](https://github.com/earendil-works/pi) and [OpenCode](https://github.com/anomalyco/opencode).
It installs and starts [CLI Bridge](https://github.com/drewstone/cli-bridge), which connects them; you do not run it yourself.
Setup picks a signed-in agent and model for you: press Enter to start, then type a task.
If no agent can run yet, setup lists each one with the command that fixes it.
`/help` searches every command.

Braid runs on macOS and Linux. It needs the Node.js version listed under `engines` in its [package.json](package.json), and says which version it needs if yours is older.
On Linux without a keyring, such as a server or container, the setup review says Braid will keep its database key in `~/.config/braid/database.key`, readable only by you, and creates it when you apply.
Braid is free, and local runs use your own agent subscriptions.
To work in a cloud sandbox instead, [create a Tangle account](https://sandbox.tangle.tools/?utm_source=github&utm_medium=readme&utm_campaign=braid-readme) and run `braid --profile coding-agent`; [cloud setup](docs/getting-started.md#use-a-tangle-cloud-sandbox) has the details. Cloud runs bill to that account.

## Check what a run proved

```text
/ask What did this run prove, and what is still untested?
```

A separate review reads the finished run and lists its findings.
Each finding quotes the part of the run it rests on, such as the edit or the test run.
Nothing reaches your conversation until you press `p` and pick a finding to send.
A review makes its own model calls through your current connection, and Braid downloads a Python analysis environment the first time.
[Set up reviews](docs/getting-started.md#review-a-finished-run) before your first one; a cloud sandbox connection cannot run them.

## Switch agents mid-conversation

```text
/runner opencode
/model zai-coding-plan/glm-5.4
```

`/runner` picks the agent for the next turn and `/model` picks its model.
When OpenCode takes over a conversation that Claude Code started, Braid opens a new OpenCode session with the conversation copied in, and the transcript says "Continued on OpenCode with this conversation".
Messages and tool calls carry over as text; the previous agent's private reasoning does not.
If part of the conversation cannot be carried over, or the agent you pick cannot take over a conversation at all, Braid refuses the turn and says why.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/braid-switch-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/braid-switch-light.png">
    <img src="docs/assets/braid-switch-light.png" width="760" alt="After the review, /runner opencode and /model zai-coding-plan/glm-5.4 switch the next turn to OpenCode. The sent finding appears above the request to fix the gap with a test. Braid notes that OpenCode continued with this conversation; OpenCode makes non-string input throw a TypeError, keeps non-Latin letters, adds three tests and reports all nine passing. Waits are cut; the clock shows real elapsed time.">
  </picture>
</p>

## Branch to try another approach

```text
/fork
/graph
```

`/fork` starts a branch from the conversation so far.
Its preview shows what the branch keeps, including whether it shares your project files, before you confirm.
Add `--runner opencode` to give the branch to another agent. `/graph` maps the conversation's branches and hand-offs.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/braid-fork-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/braid-fork-light.png">
    <img src="docs/assets/braid-fork-light.png" width="760" alt="/fork previews a new branch that keeps the conversation and shares the project files. After confirming, the status line shows branch 2, and /graph shows the main branch and the new one.">
  </picture>
</p>

## Docs

- [Set up local agents and cloud sandboxes](docs/getting-started.md)
- [Keep a cloud run working after you close Braid](docs/getting-started.md#keep-a-cloud-workspace-between-turns)
- [See what forks, agent switches and reviews carry over](docs/06-conversations-forks-and-analysis.md)
- [Check where Braid stores your conversations and keys](docs/07-security-and-privacy.md)
- [Drive Braid from another program with `braid rpc`](docs/components/headless-and-accessibility.md)
- [Contribute to Braid](AGENTS.md)

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
