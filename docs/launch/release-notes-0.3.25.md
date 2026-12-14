# Braid 0.3.25 release notes

Braid 0.3.25 runs the same code as 0.3.24. What changed is how a release is checked: the package now has to complete a new user's first turn before it is published, and the release run mints and revokes its own proof keys.

## Release checks

- **A new user's first turn runs on the package before it is published.** Until now the release installed the package and ran `braid --version`, which loads neither Braid's storage nor the CLI Bridge, so a package that could not run a turn still passed. Each release now installs the exact package the way a new user does (a fresh home directory, npm prefix and cache, and npm 11's default policy of running no dependency's install script), installs OpenCode, starts the CLI Bridge that ships inside Braid, and sends one prompt on OpenCode's keyless default model through `braid rpc`. The run has to complete and return the prompt's marker. This runs on Linux x64 and macOS arm64, on the candidate before publishing and on the registry package after.
- **A release mints its own proof keys.** The live proofs that gate a release ran on a Router key and a Sandbox key that someone minted by hand and had to renew before they expired. The release command now mints a pair for each run, limited to a small spending cap and the models the proofs call, and revokes both when the run ends, whether it published, failed or was stopped.

## Known issues

These are unchanged from 0.3.24.

- **A model change on a live CLI Bridge session is refused.** Start a new conversation on the other model (`/new`), or set the model back (`/model <previous>`).
- **A subagent that Claude Code starts in the background can lose its reply.** When Claude Code starts a subagent in the background and ends its turn, the child task shows as completed and the subagent's reply does not reach the conversation. A subagent the runner waits for arrives with its reply.
