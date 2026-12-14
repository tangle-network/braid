/**
 * Braid's default coding profile: OpenCode on GLM-5.3 through Tangle Router, the route the retained
 * cloud proofs use. `braid --profile coding-agent` selects it, so a Tangle Sandbox user needs no
 * hand-written profile; copy it to `.braid/profile.json` to change it.
 */
export default {
  name: 'coding-agent',
  version: '1.0.0',
  description:
    'A general coding agent: OpenCode with GLM-5.3 through Tangle Router, for a Tangle Sandbox or any connection that serves that route.',
  tags: ['coding', 'default'],
  harness: 'opencode',
  model: {
    provider: 'tangle-router',
    default: 'tangle-router/glm-5.3',
  },
  prompt: {
    instructions: [
      'Inspect the repository before changing it.',
      'Make the smallest change that does what was asked, run the project checks that cover it, and report what changed and what the checks showed.',
    ],
  },
}
