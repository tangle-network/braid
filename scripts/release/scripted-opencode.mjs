// The package, Bridge, OpenCode and workspace are real. Only this process can
// answer the isolated provider selected for the first-run and release journeys.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'

const provider = 'scripted'
const model = 'first-turn'
const selected = `${provider}/${model}`
export const SCRIPTED_ROUTE = `opencode/${selected}`

function stream(response, answer) {
  const chunk = {
    id: 'chatcmpl-scripted',
    object: 'chat.completion.chunk',
    created: 1,
    model,
  }
  const send = (delta, reason = null) => {
    const choices = [{ index: 0, delta, finish_reason: reason }]
    response.write(`data: ${JSON.stringify({ ...chunk, choices })}\n\n`)
  }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  send({ role: 'assistant' })
  send({ content: answer.slice(0, 1) })
  send({ content: answer.slice(1) })
  send({}, 'stop')
  response.end('data: [DONE]\n\n')
}

export async function scriptedOpenCode() {
  const markers = new Set()
  let validations = 0
  let refused = 0
  const server = createServer(async (request, response) => {
    try {
      if (
        request.method !== 'POST' ||
        request.url !== '/v1/chat/completions' ||
        request.headers.authorization !== 'Bearer local-scripted-provider'
      ) {
        response.writeHead(404).end()
        return
      }
      let body = ''
      for await (const chunk of request) body += chunk
      const input = JSON.parse(body)
      if (input.model !== model || input.stream !== true || !Array.isArray(input.messages)) {
        refused++
        response.writeHead(400).end('This endpoint accepts only the scripted stream')
        return
      }
      // Titles and auxiliary tasks can use the same local model. They do not
      // count as the primary validation or as a marker reply.
      const text = JSON.stringify(
        input.messages.filter((message) => message.role === 'user').at(-1) ?? '',
      )
      const marker =
        /Reply with exactly (FIRST_TURN_[A-F0-9]{8}_OK)/u.exec(text)?.[1] ??
        /Join these pieces: BRAID_ \+ (PACKED_(?:RESTART_)?OK)/u
          .exec(text)?.[1]
          ?.replace(/^/u, 'BRAID_')
      if (marker) markers.add(marker)
      if (text.includes('Braid model validation. Reply with exactly OK.')) validations++
      stream(response, marker ?? 'OK')
    } catch {
      refused++
      response.writeHead(400).end('Invalid scripted request')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`
  const config = JSON.stringify({
    enabled_providers: [provider],
    model: selected,
    small_model: selected,
    provider: {
      [provider]: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Local scripted provider',
        options: { baseURL, apiKey: 'local-scripted-provider' },
        models: { [model]: { name: model } },
      },
    },
  })
  return {
    async configure(environment) {
      const directory = join(environment.XDG_CONFIG_HOME, 'opencode')
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await writeFile(join(directory, 'opencode.json'), config, { flag: 'wx', mode: 0o600 })
      // The native catalog and the runner each resolve configuration. Keep
      // both in the fresh home and give neither process an external proxy.
      const deny = 'http://127.0.0.1:9'
      // The packaged Bridge installs @opencode-ai/plugin from npm on a fresh home.
      const allowed = '127.0.0.1,localhost,registry.npmjs.org'
      Object.assign(environment, {
        OPENCODE_CONFIG_CONTENT: config,
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        HTTP_PROXY: deny,
        HTTPS_PROXY: deny,
        http_proxy: deny,
        https_proxy: deny,
        NO_PROXY: allowed,
        no_proxy: allowed,
      })
      return environment
    },
    verifyMarker(value) {
      assert.ok(markers.has(value), 'The installed runner never requested this scripted marker')
      assert.equal(refused, 0, 'OpenCode sent an unsupported request')
    },
    verifyValidation() {
      assert.ok(validations > 0, 'The setup validation did not reach the scripted provider')
      assert.equal(refused, 0, 'OpenCode sent an unsupported request')
    },
    async close() {
      server.close()
      server.closeAllConnections()
      await once(server, 'close')
    },
  }
}
