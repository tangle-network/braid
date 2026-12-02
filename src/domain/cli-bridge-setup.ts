/** The getting-started section that explains how to install or start CLI Bridge. */
export const CLI_BRIDGE_SETUP_URL =
  'https://github.com/tangle-network/braid/blob/main/docs/getting-started.md#start-cli-bridge'

/** The first sentence of the notice shown when no bridge answers and none can be started. */
export const CLI_BRIDGE_MISSING_SENTENCE = 'A CLI Bridge must be installed or running.'

/** The one notice Braid shows when no bridge answers and `cli-bridge` is not on PATH. */
export const CLI_BRIDGE_MISSING_NOTICE = `${CLI_BRIDGE_MISSING_SENTENCE} Setup: ${CLI_BRIDGE_SETUP_URL}`
