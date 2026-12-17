import { DiscoveryWorkerControl } from '../../app/discovery-worker-control.js'
import { canonicalDigest } from '../../domain/canonical.js'
import type { AgentAttentionState } from '../../domain/agent-attention.js'
import type { AgentEntry, AgentSource } from '../../ports/agent-attention.js'
import { RemoteSupervisorWatcher } from '../runtime/remote-supervisor.js'
import { attentionText } from './command-source.js'

function workerState(status: string): AgentAttentionState | undefined {
  switch (status) {
    case 'running':
    case 'acquiring':
    case 'queued':
    case 'pending':
      return 'working'
    case 'waiting':
      return 'needs-you'
    case 'failed':
    case 'down':
      return 'failed'
    case 'done':
    case 'completed':
    case 'cancelled':
      return 'done'
    default:
      return undefined
  }
}

// Keep identity and parent links stable even when a Runtime identifier cannot be displayed.
function workerItemId(place: string, runId: string, worker: string): string {
  const id = place + ':runtime-worker:' + runId + ':' + worker
  if (id.length <= 512 && attentionText(id, 512) === id) return id
  return 'runtime-worker:opaque:' + canonicalDigest([place, runId, worker])
}

export function discoverySource(runId: string, place: string, readOnly = false): AgentSource {
  const reader = new RemoteSupervisorWatcher()
  const control = new DiscoveryWorkerControl()
  return {
    name: 'Discovery ' + runId,
    async read() {
      const handles = await control.handles(runId)
      const { tree } = await reader.read('discovery:' + runId, handles.read)
      return tree.nodes.flatMap<AgentEntry>((node) => {
        const state = workerState(node.status)
        if (state === undefined) return []
        const canControl = Boolean(
          !readOnly && handles.control && state === 'working' && node.id !== tree.root,
        )
        const canSteer = canControl && node.status === 'running'
        const parentId = node.parent ? workerItemId(place, runId, node.parent) : undefined
        return [
          {
            row: {
              id: workerItemId(place, runId, node.id),
              binding: canonicalDigest([
                runId,
                node.id,
                node.parent ?? null,
                node.status,
                handles.read.fingerprint,
                handles.control?.fingerprint ?? null,
              ]),
              ...(parentId ? { parentId } : {}),
              ...(state !== 'needs-you'
                ? { waitsOn: null }
                : parentId
                  ? { waitsOn: { kind: 'supervisor' as const, id: parentId } }
                  : {}),
              place,
              source: 'runtime-worker' as const,
              title: attentionText(node.label, 80),
              state,
              since: null,
              reason: '',
              summary: attentionText(node.status, 40),
              ...(canSteer ? { answerEffect: 'steer' as const } : {}),
              actions: canControl ? (canSteer ? ['answer', 'cancel'] : ['cancel']) : [],
            },
            async act(intent) {
              if (!canControl || intent.kind === 'open' || (intent.kind === 'answer' && !canSteer))
                throw new Error('Worker control unavailable')
              const receipt =
                intent.kind === 'answer'
                  ? await control.steerDiscoveryWorker(
                      runId,
                      node.id,
                      intent.operationId,
                      intent.text,
                    )
                  : await control.cancelDiscoveryWorker(
                      runId,
                      node.id,
                      intent.operationId,
                      'Cancelled from Braid',
                    )
              return (
                'Runtime ' +
                receipt.status +
                ' · ' +
                attentionText(receipt.effect, 80) +
                ' · ' +
                intent.operationId
              )
            },
          },
        ]
      })
    },
    async close() {
      await Promise.all([reader.close(), control.close()])
    },
  }
}
