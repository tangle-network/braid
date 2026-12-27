import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { resolveTangleSandboxRetainedConnection } from '../src/adapters/runtime/production-tangle-sandbox-backend.js'
import { createProviderRetainedPlan } from '../src/adapters/runtime/provider-retained-run.js'
import * as tangleProvider from '@tangle-network/agent-provider-tangle'
import { validateAttachments } from '../src/app/run-admission-validation.js'
import { ConnectionRegistry } from '../src/app/connections.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createAdmissionReceipt } from '../src/domain/receipts.js'
import { createConnectionId } from '../src/domain/ids.js'
import { FakeTangleRetainedSandbox } from './support/tangle-retained-sandbox.js'

test('retained Tangle sends the selected bytes after the source path changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'braid-attached-'))
  try {
    const image = join(directory, 'drawing.png')
    const bytes = Buffer.alloc(32 * 1024, 7)
    await writeFile(image, bytes)
    const sandbox = new FakeTangleRetainedSandbox()
    const client = sandbox.client()
    const getBackend = client.getBackend!
    const connection: ConnectionRecord = {
      id: createConnectionId('connection-attachments'), kind: 'tangle-sandbox', name: 'Sandbox',
      endpoint: 'https://sandbox.tangle.tools',
      providerOptions: { transport: 'https', lifecycle: 'retained', idleTtlSeconds: 900 },
      createdAt: '2026-10-14T12:00:00.000Z', updatedAt: '2026-10-14T12:00:00.000Z',
      lastHealth: { status: 'unknown' },
    }
    const selection = { connection: { connectionId: connection.id } }
    const options = {
      connections: new ConnectionRegistry([connection]), select: () => selection,
      sandboxClient: {
        ...client, async getBackend(type: string) {
          const entry = await getBackend(type)
          return entry && { ...entry, capabilities: { ...entry.capabilities, imageInput: true, attachedImage: true, fileInput: true } }
        },
      },
    }
    const input = {
      operationId: 'operation-attachment', runId: 'run/attachment', turnId: 'turn/attachment',
      text: 'Read the image', profile: defineAgentProfile({
        name: 'Attachment proof', harness: 'opencode', model: { provider: 'openai', default: 'openai/gpt-5' },
      }),
      attachments: [
        { type: 'image' as const, path: image, mediaType: 'image/png' },
        { type: 'file' as const, filename: 'remote.txt', url: 'https://example.org/remote.txt' },
      ],
      connectionId: connection.id, signal: new AbortController().signal,
    }
    const prepare = () => resolveTangleSandboxRetainedConnection(options, input, selection, connection.id)
    const prepared = await prepare()
    const plan = createProviderRetainedPlan(prepared, input.runId)
    if (!('tangleTurnAttachmentUrl' in tangleProvider)) {
      assert.throws(() => validateAttachments(input.attachments, plan.capabilities), {
        code: 'ATTACHMENTS_UNSUPPORTED',
      })
      assert.equal(plan.materializationReceipt.attachmentDigests, undefined)
      assert.equal(sandbox.dispatches.length, 0)
      assert.notEqual(process.env.HC_CANDIDATE_TESTS, '1', 'the packed provider must advertise byte delivery')
      // A persisted admitted turn may reach the resend path after a provider downgrade.
      await assert.rejects(
        plan.start({ ...input, onRetainedAdmission: async () => {} }),
        /no longer accepts.*attachments/u,
      )
      assert.equal(sandbox.createCalls.length, 0)
      return
    }
    validateAttachments(input.attachments, plan.capabilities)
    await writeFile(image, Buffer.alloc(bytes.length, 8))
    const receipt = JSON.stringify(plan.materializationReceipt)
    const digest = createHash('sha256').update(bytes).digest('hex')
    assert.ok(receipt.includes(digest), 'admission binds the selected file content')
    assert.ok(!receipt.includes(bytes.toString('base64')), 'receipts omit file contents')
    await plan.start({ ...input, onRetainedAdmission: async () => {} })
    const sent = JSON.parse(sandbox.dispatches[0]!.prompt)
    assert.deepEqual(sent[1], {
      type: 'image', filename: 'drawing.png', mediaType: 'image/png',
      url: `data:image/png;base64,${bytes.toString('base64')}`,
    })
    assert.deepEqual(sent[2], input.attachments[1])

    const admitted = createAdmissionReceipt({
      ...input,
      capabilities: plan.capabilities,
      materializationReceipt: plan.materializationReceipt,
      conversationId: 'conversation-attachment',
      branchId: 'branch-attachment',
      admittedAt: connection.createdAt,
    })
    await rm(image)
    const cold = await resolveTangleSandboxRetainedConnection(
      options, input, selection, connection.id, { receipt: admitted },
    )
    assert.deepEqual(cold.materializationReceipt.attachmentDigests, [digest, null])
    // Queries only reconstruct the handle. An actual send must verify the old path.
    await writeFile(image, 'replacement')
    const recovered = createProviderRetainedPlan(cold, input.runId)
    await assert.rejects(
      recovered.start({ ...input, onRetainedAdmission: async () => {} }),
      /changed since admission/u,
    )
    assert.equal(sandbox.dispatches.length, 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
