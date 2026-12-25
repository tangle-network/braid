#!/bin/bash
# Proof only, never on a branch. $1 names the CLI Bridge commit to build and pack; without it the
# Bridge package Braid installs runs.
set -o pipefail
here=$PWD
d=$(mktemp -d)
export BRAID_TEST_DIST="$here/.test-dist-gate" PROOF_CAPTURE_ROOT="$d/rec"
npm install --silent --no-audit --no-fund --prefix "$d/claude" @anthropic-ai/claude-code@2.1.358 || exit 11
export CLAUDE_BIN="$d/claude/node_modules/.bin/claude"
"$CLAUDE_BIN" --version || exit 12
if [ -n "$1" ]; then
  git init -q "$d/bridge" && cd "$d/bridge" || exit 13
  git fetch -q --depth 1 https://github.com/drewstone/cli-bridge "$1" && git checkout -q FETCH_HEAD || exit 14
  pnpm install --frozen-lockfile > "$d/install.log" 2>&1 || { tail -20 "$d/install.log"; exit 15; }
  pnpm build > "$d/build.log" 2>&1 || { tail -20 "$d/build.log"; exit 16; }
  pack=$(npm pack --ignore-scripts --silent --pack-destination "$d" | tail -1)
  npm install --silent --no-audit --no-fund --prefix "$d/packed" "$d/$pack" || exit 17
  export BRAID_TEST_BRIDGE_ENTRY="$d/packed/node_modules/@tangle-network/cli-bridge/bin/cli-bridge.mjs"
  echo "BRIDGE $(git rev-parse HEAD) packed as $pack"
fi
cd "$here" || exit 18
pnpm run build && pnpm exec tsc -p tsconfig.test.json --outDir .test-dist-gate || exit 19
timeout -k 5 260 node --test --test-force-exit --test-reporter=spec .test-dist-gate/test/proof-real-claude-background.test.js
status=$?
for frame in "$d"/rec/*.txt; do echo "=== $(basename "$frame")"; cat "$frame"; done
for cast in "$d"/rec/*.cast; do echo "=== CAST $(basename "$cast")"; gzip -9c "$cast" | base64 -w0; echo; done
exit $status
