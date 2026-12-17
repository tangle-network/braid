# Braid 0.3.36 release notes

Open `braid agents` to see which agents have a question for you and which have finished a turn you started.

- **Asks you** shows requests that need your answer or permission.
- **Your turn** shows finished turns that the source assigns to you. Press `t` to select the oldest one, then Enter to open its terminal when available.

Each section lists the oldest wait first and puts rows with an unknown start time last. The header counts each section separately. Press `v` to see all agents, including those still working.

Braid bundles `@tangle-network/harness-sessions` 1.0.30 for local sessions. For the same starter attribution on a remote host in `BRAID_AGENT_HOSTS`, update its reader with `npm install --global @tangle-network/harness-sessions@1.0.30`.

## Install or update

```sh
npm install --global @tangle-network/braid@0.3.36
braid agents
```
