# Braid 0.3.28 release notes

A new machine's setup confirm no longer waits for OpenCode's plugin package to install: the install now runs while the setup screen is open. Braid installs CLI Bridge 0.4.6.

## First answer

- **The install moved off the confirm step.** On Braid 0.3.27, a clean machine reached its first keyless OpenCode answer in 20.7 s on average (15.8 and 25.5 s), down from 84.3 s on 0.3.25.
  - The confirm step runs one OpenCode turn. On a clean beelink1 home that first turn took 7.3 s, against 3.7 s for each later turn. The extra 3.6 s was the one npm install of `@opencode-ai/plugin` that CLI Bridge 0.4.5 introduced.
  - CLI Bridge 0.4.6 starts that install when its health probe reads OpenCode's version, during the model listing the setup screen waits for, and the first turn joins it (cli-bridge #529).
  - Gate beelink1-7be462fd3252cb3871851717202d3b88: with a cold npm cache and a fresh home, the package is in place after the listing and before any turn. On 0.4.5 it is not.

## Known issues

- If npm is missing or cannot reach its registry, the Bridge leaves OpenCode to install the package itself, as before, and the first OpenCode turn on a clean machine waits for it.
- A release's first-turn check can stall when OpenCode's free model does not answer (board #11489).
