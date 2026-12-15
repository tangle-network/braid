/**
 * Braid's profile for Tangle Inference: GLM-5.3 through Tangle Router as a direct chat, with no
 * coding runner, tools or workspace. Tangle Inference runs only `cli-base` profiles, so setup
 * selects this one when a user picks that connection; `braid --profile router-chat` selects it too.
 */
export default {
  name: 'router-chat',
  version: '1.0.0',
  description:
    'A direct chat with GLM-5.3 through Tangle Router, billed to your Tangle account: no coding runner, tools or workspace.',
  tags: ['chat', 'tangle-inference'],
  harness: 'cli-base',
  model: {
    provider: 'tangle-router',
    default: 'glm-5.3',
  },
}
