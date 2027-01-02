import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { AppError } from '../src/app/application.js'
import { createBraidApplication } from '../src/app/composition.js'
import {
  ConversationExports,
  MAX_CONVERSATION_DOCUMENT_ITEMS,
} from '../src/app/conversation-exports.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import { parseMessageId } from '../src/domain/ids.js'
import { assertBraidState } from '../src/domain/invariants.js'

async function initializedApp() {
  const app = createBraidApplication({ fixture: 'deterministic' })
  app.initialize('/workspace')
  await app.whenDurable()
  return app
}

interface MutableConversationExport {
  exportedAt: string
  contentDigest: string
  content: {
    conversation: Record<string, unknown>
    graphNodes: Array<{
      id: string
      reference: { kind: string; id: string }
      [key: string]: unknown
    }>
    graphEdges: Array<{
      id: string
      kind: string
      source: string
      destination: string
      provenance: Record<string, unknown>
      createdAt: string
    }>
    [key: string]: unknown
  }
  [key: string]: unknown
}

function parseExport(value: string): MutableConversationExport {
  return JSON.parse(value) as MutableConversationExport
}

function refreshDigest(document: MutableConversationExport): void {
  document.contentDigest = canonicalDigest(document.content)
}

async function rejectsImport(
  app: Awaited<ReturnType<typeof initializedApp>>,
  operationId: string,
  document: MutableConversationExport,
  code: string,
): Promise<void> {
  const before = app.state()
  const eventCount = app.events().length
  await assert.rejects(
    () =>
      app.conversations.imports.import({
        operationId,
        content: JSON.stringify(document),
      }),
    (error: unknown) => error instanceof AppError && error.code === code,
  )
  assert.deepEqual(app.state(), before)
  assert.equal(app.events().length, eventCount)
  assert.equal(app.storageFailure(), undefined)
}

test('conversation exports are redacted, bounded, and never overwrite a path', async () => {
  const app = await initializedApp()
  const credential = 'sk-proj-exportcanary0123456789abcdefghijklmnopqrstuvwxyz'
  await app.send({
    operationId: 'op-export-turn',
    text: `inspect ${credential}`,
  }).completion
  const controller = createApplicationUiController(app)
  const publicSurfaces = JSON.stringify({
    state: app.state(),
    events: app.events(),
    view: controller.view(),
    headless: controller.state(),
  })
  assert.equal(publicSurfaces.includes(credential), false)
  const root = await mkdtemp(join(tmpdir(), 'braid-conversation-export-'))
  await chmod(root, 0o755)
  const destination = join(root, 'conversation.json')
  const exported = await app.conversations.exports.export({
    operationId: 'op-export-json',
    format: 'json',
    destination,
  })
  assert.equal(exported.destination, destination)
  const bytes = await readFile(destination, 'utf8')
  assert.equal(bytes.includes(credential), false)
  assert.match(bytes, /redacted/iu)
  assert.equal((await stat(destination)).mode & 0o777, 0o600)
  assert.equal((await stat(root)).mode & 0o777, 0o755)
  const replay = await app.conversations.exports.export({
    operationId: 'op-export-json',
    format: 'json',
    destination,
  })
  assert.equal(replay.replayed, true)

  await assert.rejects(
    () =>
      app.conversations.exports.export({
        operationId: 'op-export-other',
        format: 'json',
        destination,
      }),
    (error: unknown) => error instanceof Error,
  )
  const symlinkPath = join(root, 'symlink.json')
  await symlink(destination, symlinkPath)
  await assert.rejects(
    () =>
      app.conversations.exports.export({
        operationId: 'op-export-symlink',
        format: 'json',
        destination: symlinkPath,
      }),
    (error: unknown) => error instanceof Error,
  )
})

test('excess metadata prevents JSON export while Markdown retains visible messages', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'braid-oversized-export-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = await initializedApp()
  await app.send({ operationId: 'op-export-large-turn', text: 'inspect output' }).completion
  const state = app.state()
  const part = state.messageParts[0]
  assert.ok(part)
  const largeResult = {
    ...part,
    kind: 'tool-result' as const,
    status: 'completed' as const,
    summary: 'Large tool result',
    output: Array<number>(MAX_CONVERSATION_DOCUMENT_ITEMS).fill(0),
  }
  let receipts = 0
  const exporter = new ConversationExports({
    state: () => ({ ...state, messageParts: [largeResult] }),
    now: () => part.createdAt,
    commit: async () => {
      receipts++
    },
  })
  const json = join(root, 'conversation.json')
  await assert.rejects(
    exporter.export({ operationId: 'op-large-json', format: 'json', destination: json }),
    (error: unknown) => error instanceof AppError && error.code === 'EXPORT_TOO_LARGE',
  )
  await assert.rejects(stat(json), { code: 'ENOENT' })
  assert.equal(receipts, 0)

  const destination = join(root, 'conversation.md')
  const markdown = await exporter.export({
    operationId: 'op-large-markdown',
    format: 'markdown',
    destination,
  })
  const file = await readFile(destination, 'utf8')
  assert.match(file, /inspect output/u)
  assert.ok(file.includes(markdown.contentDigest))
  assert.equal(Buffer.byteLength(file), markdown.bytes + 1)
  assert.equal(receipts, 1)
})

test('Markdown enforces the byte limit on the rendered transcript', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'braid-oversized-markdown-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = await initializedApp()
  await app.send({ operationId: 'op-transcript-turn', text: 'inspect output' }).completion
  const state = app.state()
  const message = state.messages.find((item) => item.role === 'user')
  assert.ok(message)
  const text = 'ordinary text '.repeat(2048)
  const messages = Array.from({ length: 80 }, (_, i) => ({
    ...message,
    id: parseMessageId(`message-export-${i}`),
    text,
  }))
  const exporter = new ConversationExports({
    state: () => ({ ...state, messages }),
    now: () => message.createdAt,
    commit: async () => assert.fail('Oversized transcript recorded a receipt'),
  })
  const destination = join(root, 'conversation.md')
  await assert.rejects(
    exporter.export({ operationId: 'op-transcript-md', format: 'markdown', destination }),
    (error: unknown) => error instanceof AppError && error.code === 'EXPORT_TOO_LARGE',
  )
  await assert.rejects(stat(destination), { code: 'ENOENT' })
})

test('conversation import round-trips history offline and retries exactly once', async () => {
  const app = await initializedApp()
  const sourceConversationId = app.state().conversationId
  await app.send({ operationId: 'op-import-source-turn', text: 'portable history' }).completion
  const exported = await app.conversations.exports.export({
    operationId: 'op-import-source-export',
    format: 'json',
  })
  assert(exported.content)
  const sourceState = app.state()
  const sourceMessages = sourceState.messages.filter(
    (message) => message.conversationId === sourceConversationId,
  )
  const imported = await app.conversations.imports.import({
    operationId: 'op-import-round-trip',
    content: exported.content,
  })
  const replay = await app.conversations.imports.import({
    operationId: 'op-import-round-trip',
    content: exported.content,
  })
  const state = app.state()
  const importedConversation = state.conversations.find(
    (conversation) => conversation.id === imported.conversationId,
  )
  const importedBranches = state.branches.filter(
    (branch) => branch.conversationId === imported.conversationId,
  )
  const importedMessages = state.messages.filter(
    (message) => message.conversationId === imported.conversationId,
  )
  const importedTurns = state.turns.filter(
    (turn) => turn.conversationId === imported.conversationId,
  )
  const importedRunIds = new Set(importedTurns.flatMap((turn) => turn.runIds))
  const importedRuns = state.runs.filter((run) => importedRunIds.has(run.id))
  const sourceMessageIds = new Set(sourceMessages.map((message) => message.id))
  const sourceDigestEdges = state.graphEdges.filter(
    (edge) => edge.provenance.sourceDigest === exported.contentDigest,
  )

  assert.notEqual(imported.conversationId, sourceConversationId)
  assert.equal(imported.contentDigest, exported.contentDigest)
  assert.equal(replay.replayed, true)
  assert.deepEqual(replay, { ...imported, replayed: true })
  assert.equal(importedConversation?.title, 'New conversation')
  assert.deepEqual(
    importedMessages.map((message) => message.text),
    sourceMessages.map((message) => message.text),
  )
  assert.deepEqual(
    importedMessages.map((message) => message.parts.map((part) => [part.kind, part.text])),
    sourceMessages.map((message) => message.parts.map((part) => [part.kind, part.text])),
  )
  assert.equal(
    importedMessages.some((message) => sourceMessageIds.has(message.id)),
    false,
  )
  assert.equal(
    importedBranches.every(
      (branch) =>
        branch.connectionId === undefined &&
        branch.bindingId === undefined &&
        branch.environmentId === undefined &&
        branch.profileId === undefined &&
        branch.profileSnapshotId === undefined &&
        Object.keys(branch.overrides).length === 0,
    ),
    true,
  )
  assert.equal(
    importedBranches.every(
      (branch) =>
        state.drafts.find((draft) => draft.id === branch.draftId)?.text === '' &&
        state.queues.find((queue) => queue.id === branch.queueId)?.entryIds.length === 0,
    ),
    true,
  )
  assert.equal(
    importedRuns.every(
      (run) =>
        run.providerSessionId === undefined &&
        run.environmentId === undefined &&
        run.bindingId === undefined &&
        run.connectionId === undefined &&
        run.replayCursor === undefined &&
        run.interactions.length === 0 &&
        run.capabilities.controls.cancel === false &&
        run.capabilities.controls.steer === false &&
        run.receipt.admissionStatus === 'unavailable',
    ),
    true,
  )
  assert.equal(state.activeRunId, null)
  assert.equal(
    app
      .events()
      .filter(
        (event) =>
          event.event.kind === 'conversation.imported' &&
          event.event.operation.id === 'op-import-round-trip',
      ).length,
    1,
  )
  assert.equal(sourceDigestEdges.length > 0, true)
  assert.equal(
    sourceDigestEdges.every(
      (edge) =>
        edge.provenance.operationId === undefined && edge.provenance.receiptId === undefined,
    ),
    true,
  )
  assertBraidState(state)
})

test('conversation import preserves histories larger than the default structured array limit', async () => {
  const app = await initializedApp()
  const sourceConversationId = app.state().conversationId
  for (let index = 0; index < 129; index += 1) {
    await app.send({ operationId: `op-import-scale-send-${index}`, text: `turn ${index}` })
      .completion
  }
  const sourceMessages = app
    .state()
    .messages.filter((message) => message.conversationId === sourceConversationId)
  assert.equal(sourceMessages.length, 258)

  const exported = await app.conversations.exports.export({
    operationId: 'op-import-scale-export',
    format: 'json',
  })
  assert(exported.content)
  const imported = await app.conversations.imports.import({
    operationId: 'op-import-scale-import',
    content: exported.content,
  })
  const importedMessages = app
    .state()
    .messages.filter((message) => message.conversationId === imported.conversationId)

  assert.equal(imported.messages, 258)
  assert.deepEqual(
    importedMessages.map((message) => message.text),
    sourceMessages.map((message) => message.text),
  )
  assertBraidState(app.state())
})

test('conversation import rejects tampering, unsafe data, hostile graphs, and operation conflicts', async () => {
  const app = await initializedApp()
  await app.send({ operationId: 'op-import-attack-source', text: 'safe source' }).completion
  const exported = await app.conversations.exports.export({
    operationId: 'op-import-attack-export',
    format: 'json',
  })
  assert(exported.content)
  const baseline = app.state()

  const tampered = parseExport(exported.content)
  tampered.contentDigest = '0'.repeat(64)
  await rejectsImport(app, 'op-import-tampered', tampered, 'IMPORT_DIGEST_MISMATCH')

  const secret = parseExport(exported.content)
  secret.content.conversation.title =
    'api_key=sk-proj-importcanary0123456789abcdefghijklmnopqrstuvwxyz'
  refreshDigest(secret)
  await rejectsImport(app, 'op-import-secret', secret, 'IMPORT_REDACTION_REQUIRED')

  const dangling = parseExport(exported.content)
  const danglingEdge = dangling.content.graphEdges[0]
  assert(danglingEdge)
  danglingEdge.destination = 'node-missing'
  refreshDigest(dangling)
  await rejectsImport(app, 'op-import-dangling', dangling, 'IMPORT_INVALID')

  const cyclic = parseExport(exported.content)
  const conversationNode = cyclic.content.graphNodes.find(
    (node) => node.reference.kind === 'conversation',
  )
  const branchNode = cyclic.content.graphNodes.find((node) => node.reference.kind === 'branch')
  assert(conversationNode && branchNode)
  cyclic.content.graphEdges.push({
    id: 'edge-import-cycle',
    kind: 'attached',
    source: branchNode.id,
    destination: conversationNode.id,
    provenance: {},
    createdAt: cyclic.exportedAt,
  })
  refreshDigest(cyclic)
  await rejectsImport(app, 'op-import-cycle', cyclic, 'IMPORT_INVALID')

  const deep = parseExport(exported.content)
  let nested: Record<string, unknown> = {}
  for (let index = 0; index < 30; index += 1) nested = { child: nested }
  deep.content.conversation.retention = nested
  refreshDigest(deep)
  await rejectsImport(app, 'op-import-deep', deep, 'IMPORT_TOO_COMPLEX')

  const invalidReceiptDate = parseExport(exported.content)
  const importedRuns = invalidReceiptDate.content.runs as Array<{
    receipt?: { admittedAt?: unknown }
  }>
  assert(importedRuns[0]?.receipt)
  importedRuns[0].receipt.admittedAt = 'not-a-date'
  refreshDigest(invalidReceiptDate)
  await rejectsImport(app, 'op-import-invalid-receipt-date', invalidReceiptDate, 'IMPORT_INVALID')

  await assert.rejects(
    () =>
      app.conversations.imports.import({
        operationId: 'op-import-oversize',
        content: 'x'.repeat(2 * 1024 * 1024 + 1),
      }),
    (error: unknown) => error instanceof AppError && error.code === 'IMPORT_TOO_LARGE',
  )

  const accepted = await app.conversations.imports.import({
    operationId: 'op-import-conflict',
    content: exported.content,
  })
  const changed = parseExport(exported.content)
  changed.content.conversation.title = 'Different valid import'
  refreshDigest(changed)
  await assert.rejects(
    () =>
      app.conversations.imports.import({
        operationId: 'op-import-conflict',
        content: JSON.stringify(changed),
      }),
    (error: unknown) => error instanceof AppError && error.code === 'OPERATION_ID_CONFLICT',
  )
  assert.notEqual(accepted.conversationId, baseline.conversationId)
  assert.equal(app.storageFailure(), undefined)
  assertBraidState(app.state())
})

test('conversation import reads only regular no-follow files', async () => {
  const app = await initializedApp()
  const exported = await app.conversations.exports.export({
    operationId: 'op-import-file-export',
    format: 'json',
  })
  assert(exported.content)
  const root = await mkdtemp(join(tmpdir(), 'braid-conversation-import-'))
  const source = join(root, 'conversation.json')
  const link = join(root, 'conversation-link.json')
  await writeFile(source, exported.content, { mode: 0o600 })
  await symlink(source, link)
  const result = await app.conversations.imports.import({
    operationId: 'op-import-file',
    source,
  })
  assert.equal(result.contentDigest, exported.contentDigest)
  await assert.rejects(
    () =>
      app.conversations.imports.import({
        operationId: 'op-import-file-link',
        source: link,
      }),
    (error: unknown) => error instanceof AppError && error.code === 'IMPORT_SOURCE_UNSAFE',
  )
  await unlink(source)
  const replay = await app.conversations.imports.import({
    operationId: 'op-import-file',
    source,
  })
  assert.equal(replay.replayed, true)
  assert.deepEqual(replay, { ...result, replayed: true })
})

test('conversation import rejects cyclic, orphaned, and cross-linked records atomically', async () => {
  const app = await initializedApp()
  await app.send({ operationId: 'op-import-relations-source', text: 'linked history' }).completion
  const exported = await app.conversations.exports.export({
    operationId: 'op-import-relations-export',
    format: 'json',
  })
  assert(exported.content)

  const cyclic = parseExport(exported.content)
  const cyclicConversation = cyclic.content.conversation
  const cyclicBranches = cyclic.content.branches as Array<Record<string, unknown>>
  const firstBranch = cyclicBranches[0]
  assert(firstBranch)
  const secondBranchId = 'branch-import-cycle-second'
  const secondBranch: Record<string, unknown> = { ...firstBranch, id: secondBranchId }
  firstBranch.source = {
    conversationId: cyclicConversation.id,
    branchId: secondBranchId,
  }
  secondBranch.source = {
    conversationId: cyclicConversation.id,
    branchId: firstBranch.id,
  }
  cyclicBranches.push(secondBranch)
  refreshDigest(cyclic)
  await rejectsImport(app, 'op-import-relations-cycle', cyclic, 'IMPORT_INVALID')

  const crossBoundary = parseExport(exported.content)
  const boundaryConversation = crossBoundary.content.conversation
  const boundaryBranches = crossBoundary.content.branches as Array<Record<string, unknown>>
  const boundaryMessages = crossBoundary.content.messages as Array<Record<string, unknown>>
  const boundarySource = boundaryBranches[0]
  const foreignMessage = boundaryMessages[0]
  assert(boundarySource && foreignMessage)
  const emptyBranchId = 'branch-import-boundary-empty'
  boundaryBranches.push({ ...boundarySource, id: emptyBranchId })
  boundarySource.source = {
    conversationId: boundaryConversation.id,
    branchId: emptyBranchId,
    throughMessageId: foreignMessage.id,
  }
  refreshDigest(crossBoundary)
  await rejectsImport(app, 'op-import-relations-boundary', crossBoundary, 'IMPORT_INVALID')

  const orphanRun = parseExport(exported.content)
  const runs = orphanRun.content.runs as Array<Record<string, unknown>>
  const sourceRun = runs[0]
  assert(sourceRun)
  runs.push({ ...sourceRun, id: 'run-import-orphan' })
  refreshDigest(orphanRun)
  await rejectsImport(app, 'op-import-relations-orphan', orphanRun, 'IMPORT_INVALID')

  const crossedCitation = parseExport(exported.content)
  const citationConversation = crossedCitation.content.conversation
  const citationMessages = crossedCitation.content.messages as Array<{ id: string }>
  const citationParts = crossedCitation.content.messageParts as Array<{
    id: string
    messageId: string
  }>
  const citedMessage = citationMessages[0]
  const foreignPart = citationParts.find((part) => part.messageId !== citedMessage?.id)
  assert(citedMessage && foreignPart)
  const analyses = crossedCitation.content.analyses as Array<Record<string, unknown>>
  analyses.push({
    id: 'analysis-import-crossed-citation',
    source: {
      conversationId: citationConversation.id,
      branchId: citationConversation.activeBranchId,
      digest: 'b'.repeat(64),
      complete: true,
    },
    status: 'completed',
    findings: [
      {
        id: 'finding-import-crossed-citation',
        text: 'Mismatched evidence must not be accepted',
        citations: [
          {
            id: 'citation-import-crossed',
            messageId: citedMessage.id,
            partId: foreignPart.id,
          },
        ],
        supported: true,
      },
    ],
    createdAt: crossedCitation.exportedAt,
    updatedAt: crossedCitation.exportedAt,
  })
  refreshDigest(crossedCitation)
  await rejectsImport(app, 'op-import-relations-citation', crossedCitation, 'IMPORT_INVALID')
})

test('conversation import retains normalized part provenance without enabling replay', async () => {
  const app = await initializedApp()
  await app.send({ operationId: 'op-import-part-source', text: 'part provenance' }).completion
  const exported = await app.conversations.exports.export({
    operationId: 'op-import-part-export',
    format: 'json',
  })
  assert(exported.content)
  const document = parseExport(exported.content)
  const messages = document.content.messages as Array<{
    parts: Array<{ source?: Record<string, unknown> }>
  }>
  const sourcePart = messages.flatMap((message) => message.parts).find((part) => part.source)
  assert(sourcePart?.source)
  sourcePart.source.cursor = 'cursor-historical-only'
  refreshDigest(document)

  const imported = await app.conversations.imports.import({
    operationId: 'op-import-part-provenance',
    content: JSON.stringify(document),
  })
  const importedMessages = app
    .state()
    .messages.filter((message) => message.conversationId === imported.conversationId)

  assert.equal(
    importedMessages.some((message) =>
      message.parts.some((part) => part.source?.cursor === 'cursor-historical-only'),
    ),
    true,
  )
  assert.equal(
    app
      .state()
      .runs.some(
        (run) => run.conversationId === imported.conversationId && run.lastCursor !== undefined,
      ),
    false,
  )
})

test('conversation import retains event-only analysis citations as historical evidence', async () => {
  const app = await initializedApp()
  await app.send({
    operationId: 'op-import-event-citation-source',
    text: 'message-backed evidence',
  }).completion
  const exported = await app.conversations.exports.export({
    operationId: 'op-import-event-citation-export',
    format: 'json',
  })
  assert(exported.content)
  const document = parseExport(exported.content)
  const sourceConversation = document.content.conversation
  const sourceConversationId = sourceConversation.id
  const sourceBranchId = sourceConversation.activeBranchId
  assert.equal(typeof sourceConversationId, 'string')
  assert.equal(typeof sourceBranchId, 'string')
  const sourceMessages = document.content.messages as Array<{ id: string }>
  const sourceMessageId = sourceMessages[0]?.id
  assert.equal(typeof sourceMessageId, 'string')
  const analyses = document.content.analyses as Array<Record<string, unknown>>
  analyses.push({
    id: 'analysis-event-citation',
    source: {
      conversationId: sourceConversationId,
      branchId: sourceBranchId,
      digest: 'a'.repeat(64),
      complete: true,
    },
    status: 'completed',
    findings: [
      {
        id: 'finding-event-citation',
        text: 'The retained event supports this finding',
        citations: [{ id: 'citation-event-only', eventId: 'event-imported-history' }],
        supported: true,
      },
      {
        id: 'finding-message-citation',
        text: 'The imported message supports this finding',
        citations: [{ id: 'citation-message', messageId: sourceMessageId }],
        quoted: true,
      },
    ],
    createdAt: document.exportedAt,
    updatedAt: document.exportedAt,
  })
  refreshDigest(document)

  const result = await app.conversations.imports.import({
    operationId: 'op-import-event-citation',
    content: JSON.stringify(document),
  })
  const analysis = app
    .state()
    .analyses.find((candidate) => candidate.source.conversationId === result.conversationId)

  assert.equal(analysis?.findings[0]?.quoted, false)
  assert.equal(analysis?.findings[0]?.citations[0]?.eventId !== undefined, true)
  assert.equal(analysis?.findings[1]?.quoted, true)
  assert.equal(analysis?.findings[1]?.citations[0]?.messageId !== undefined, true)
})

test('conversation deletion purges owned data and retains an honest tombstone', async () => {
  const app = await initializedApp()
  const fallbackId = app.state().conversationId
  const target = await app.conversations.lifecycle.create({
    operationId: 'op-delete-target-create',
    title: 'Delete me',
  })
  await app.send({ operationId: 'op-delete-target-turn', text: 'private target text' }).completion
  const targetBranchIds = new Set(
    app
      .state()
      .branches.filter((branch) => branch.conversationId === target.id)
      .map((branch) => branch.id),
  )

  const tombstone = await app.conversations.lifecycle.delete({
    operationId: 'op-delete-target',
    conversationId: target.id,
  })
  const state = app.state()
  assert.equal(tombstone.deletedAt !== undefined, true)
  assert.equal(state.conversationId, fallbackId)
  assert.equal(
    state.conversations.find((conversation) => conversation.id === target.id)?.title,
    'Deleted conversation',
  )
  assert.equal(
    state.branches.some((branch) => targetBranchIds.has(branch.id)),
    false,
  )
  assert.equal(
    state.messages.some((message) => message.conversationId === target.id),
    false,
  )
  assert.equal(JSON.stringify(state).includes('private target text'), false)
  assertBraidState(state)
})
