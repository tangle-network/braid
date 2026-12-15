# Start a Braid conversation

Braid runs on Linux and macOS with Node.js 22.19 or newer.
Choose local execution to use a coding tool on your machine, or Tangle Sandbox for a cloud workspace.

## Use a local coding agent

Install and sign in to the coding tool you want to use: Claude Code, Codex, OpenCode or Pi.
Then install Braid and open your project:

```bash
npm install --global @tangle-network/braid
cd your-project
braid
```

Setup finds the agents you are signed in to and preselects one with a model.
When one is ready, setup opens on its review screen: press Enter to apply it, then type a task.
While that screen is up, Braid checks the preselected agent with one short model request ("Reply with exactly OK"), so Enter applies it without a further wait once the check has passed.
A different choice is checked when you press Enter, and nothing is saved until the choice you apply has passed its own check.
Once setup says **selection applied**, typing goes straight to the conversation; no separate Close is needed.

```text
Find where this project handles authentication. Explain the flow and cite the files. Do not edit anything.
```

If no agent can run yet, setup lists each one with its state and the command that fixes it, such as `codex login`.
Run that command, then choose **Retry discovery**.

### Start CLI Bridge

Braid connects to your coding agents through [CLI Bridge](https://github.com/drewstone/cli-bridge), which is installed with Braid.
When nothing answers at the bridge address (by default `http://127.0.0.1:3344`), Braid starts the bridge it was installed with; without that package it starts a `cli-bridge` command on your `PATH`.
The bridge runs in the background on the loopback address, logs to `cli-bridge/cli-bridge.log` in Braid's data directory, serves Claude Code, Codex, OpenCode and Pi unless `BRIDGE_BACKENDS` is set, and keeps running after Braid exits.
If it cannot start, setup shows the log's full path and its last line.
Braid never starts a second bridge when one answers, and never stops one.

To run a bridge yourself, for example from a checkout, start it before Braid and keep it running:

```bash
git clone https://github.com/drewstone/cli-bridge.git
cd cli-bridge
pnpm install
BRIDGE_BACKENDS=codex pnpm start
```

Choose only backends you have installed and configured; a listed model does not establish available account quota.
For Pi on Linux, CLI Bridge also requires bubblewrap and its documented `fs-jail` setup; the [CLI Bridge installation guide](https://github.com/drewstone/cli-bridge#install) covers it.

## Use a Tangle cloud sandbox

[Create a Tangle account and API key](https://sandbox.tangle.tools/).
Your account needs available credit for inference and compute; installing Braid does not fund it.

Install Braid if you have not installed it yet:

```bash
npm install --global @tangle-network/braid
```

Cloud setup needs no profile file: Braid ships a default coding profile, `coding-agent`, which runs OpenCode on GLM-5.3 through Tangle Router.
In the project where you want to use Braid, run `braid`, choose **← change connection**, then **Tangle Sandbox**.
Setup selects `coding-agent` for the sandbox unless you chose another profile first, and the key prompt names where to create a key.
To start from that profile directly, run:

```bash
braid --profile coding-agent
```

Setup names this command when no coding agent runs on your machine.
To change the runner, model or instructions, save your own profile as `.braid/profile.json` and run `braid --profile .braid/profile.json`.
The `harness` field in a profile means the coding program that runs the task; a profile never stores an API key.
Use a model your account can access from the [Tangle model catalog](https://router.tangle.tools/models).

Select **coding-agent**, then **Tangle Sandbox**.
Enter your key in the masked prompt.
Review the workspace source and connection before applying them.
A cloud workspace does not automatically receive your local files or browser sessions.

### Keep a cloud workspace between turns

Setup defaults to an **ephemeral** sandbox connection, which deletes its environment after one turn.
To keep the workspace between turns, select **Tangle Sandbox** and open the **files · lifetime** page with Ctrl+L.
Choose **retained**, then enter the idle timeout in seconds, such as `1800`.
Review the workspace source, lifetime, and masked credential before applying the selection.
You can reopen Setup to inspect or change these values before sending a task.
Retained execution requires provider support and is subject to the configured idle timeout and account limits.

During a retained run, `/detach` leaves the run with its provider.
Reopen the same workspace and conversation with `braid --conversation <id>`, then use `/reconnect`.
A local conversation record alone does not keep a cloud workspace alive.

## Review a finished run

Use `/ask` for a question about the last completed or failed run.
A Tangle Sandbox connection cannot run this analysis.
For a sandbox run, first use `/connection` to select a configured Local CLI Bridge or Tangle Inference connection.
Then ask your question:

```text
/ask What changed, what checks passed, and what is still unverified? Cite the run.
```

This starts a separate analysis with its own model usage.
Braid may need to download its managed Python analysis environment on first use.
The analysis route must have working credentials and available quota.
See [trace analysis](06-conversations-forks-and-analysis.md#ask-contract) for source selection, recipes, comparison, and promoting findings.
The [recorded coding example](examples/coding-review.md) shows the resulting citations.

## Setup has no profiles

The profile chooser uses workspace profiles and compatible models advertised by CLI Bridge.
If neither source is available, setup has nothing to select.

- **Local execution:** sign in to one of the agents setup lists, using the command it shows, then choose **Retry discovery**.
  If the bridge itself failed, setup shows its log's full path and last line.
- **Cloud execution:** run `braid --profile coding-agent` to use the bundled coding profile.
- **Existing profile:** Braid also reads `braid.profile.json` in the workspace, or a JSON file passed with `--profile <path>`.

A profile must name a compatible runner and model before it can run.
An unsupported combination stays unavailable rather than silently selecting a different model.

## A saved credential needs replacement

In the same workspace, run:

```bash
braid --reauthenticate
```

Keep the same `--config` and `--database-key-file` options if you use them.
Select the connection, enter its credential in the masked prompt, and review the destination before applying it.
This preserves the existing conversation database.

## Linux has no operating-system keyring

Braid needs secure storage for credentials and the conversation database key.
On a Linux server or container without a keyring, the setup review says Braid will create its database key at `~/.config/braid/database.key` (under `$XDG_CONFIG_HOME` when set), readable only by you.
Applying setup creates it and saves its path, so later launches need no flag; nothing is written before you apply.
Setup refuses, and names the fix, when that path is a symbolic link, readable by other users, owned by someone else, or inside your project.
To use your own key file instead, create it and pass it once:

```bash
mkdir -p ~/.config/braid && (umask 077 && head -c 32 /dev/urandom > ~/.config/braid/database.key)
braid --database-key-file ~/.config/braid/database.key
```

Non-interactive starts such as `braid rpc` never create a key file; pass `--database-key-file` to them. [Security and storage](07-security-and-privacy.md#local-state-encryption) describes the protected key-file and file-descriptor options.
Do not put a database key inside the agent's workspace or regenerate it for an existing database.

## Start without the setup screens

Pass the profile, connection, and first task on the command line:

```bash
braid --profile ./agent.json --connection <id> --prompt "Find where this project handles authentication."
```

`--profile` accepts a profile file or the name of a profile bundled with the package.
`--prompt` sends one message after connection setup finishes.

For an unattended start, add `--plain --config <file> --database-key-file <file>`.
Keep the key file at mode `0600` outside the workspace, as [security and storage](07-security-and-privacy.md#local-state-encryption) describes.

To reach a loopback CLI Bridge without a saved credential, set `BRAID_CLI_BRIDGE_ENDPOINT` and `BRAID_CLI_BRIDGE_AUTH` in the environment.
Braid sends the credential only to that endpoint's origin, and a saved credential reference takes precedence.
Never pass a bearer value as a command argument or put it in the configuration file.

To open an existing Runtime graph without starting a turn, pass `--remote-env NAME`, where the environment variable `NAME` holds Runtime's read capability as JSON.
In `braid rpc`, use `refresh_supervision` and `send` instead.

## More controls

Use `/help <word>` to search the command registry.

| Task | Entry point |
| --- | --- |
| Select another profile, connection, or reasoning effort | `/profile`, `/connection`, `/effort` |
| Answer a waiting question, permission, or plan | `/approve`, `/reject` |
| View and focus concurrent work | `/activity`, then select a run |
| Send live guidance to a supported active run | `/steer <text>` |
| Open a retained native terminal | `/interactive`, `/attach` |
| Run named analyses or compare saved sources | `/analyze`, `/compare` |

Actions depend on the selected provider's capabilities.
Braid explains a missing capability before accepting the action.
