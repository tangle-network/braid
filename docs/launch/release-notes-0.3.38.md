# Braid 0.3.38 release notes

One very large tool result, such as an edit of a big file, used to end the whole run. It is now shortened and the run goes on.

- The CLI Bridge cuts a tool result over 65,536 characters. It keeps the beginning and the end, and a marker says how much was left out.
- A run that fails after a lot of output now says why. Braid used to cut the reason along with the rest of the output and report "no cause was recorded".
- A run shows as working again as soon as its last approval is answered.
- An operation id that was already used for something else is reported as that, not as a storage failure.
- Text after `/steer`, `/interactive`, `/queue`, `/ask` and `/feedback` reaches the agent exactly as you typed it.

Braid now installs CLI Bridge 0.4.13: 0.4.11 plus the two size fixes (cli-bridge #600 and #602).

## Install or update

```sh
npm install --global @tangle-network/braid@0.3.38
braid
```
