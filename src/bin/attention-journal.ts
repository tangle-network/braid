import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentEntry, AgentSource } from '../ports/agent-attention.js'
import { conversationAttention, runAttention } from '../domain/attention.js'
import { attentionText } from '../adapters/attention/command-source.js'
import { openTerminal, type AgentHost } from '../adapters/attention/commands.js'
import type { CliOptions } from './args.js'

/** Open through the journal's existing protected, read-only composition on each snapshot. */
export function journalSource(options: CliOptions, host: AgentHost): AgentSource {
  return {
    name: 'Braid conversations',
    async read() {
      if (!existsSync(options.config ?? join(options.workspace, '.braid', 'config.json'))) return []
      const [{ openConfiguredApplication }, { createRuntimeStartupOptions }] = await Promise.all([
        import('./open-application.js'),
        import('./runtime-startup-options.js'),
      ])
      const { startupOptions, credentialContext } = createRuntimeStartupOptions(
        { ...options, readOnly: true },
        options.workspace,
      )
      // Reading the journal requires its encryption context, but never the provider's live profile catalog.
      const handle = await openConfiguredApplication(startupOptions).catch((error: unknown) => {
        credentialContext?.dispose()
        throw error
      })
      try {
        const state = handle.app.state()
        const runs = runAttention(state)
        return state.conversations
          .filter((c) => !c.deletedAt && !c.archived)
          .map<AgentEntry>((c) => {
            const active = conversationAttention(runs, c.id)
            const run = state.runs.find((r) => r.id === active?.runId)
            const id = String(c.id)
            return {
              row: {
                id: host.place + ':braid-conversation:' + id,
                binding: id,
                place: host.place,
                source: 'braid-conversation',
                title: attentionText(c.title, 80),
                state:
                  active?.state === 'waiting'
                    ? 'needs-you'
                    : active?.state === 'working'
                      ? 'working'
                      : 'idle',
                waitsOn: active?.state === 'waiting' ? { kind: 'owner' } : null,
                reason: active?.need ?? '',
                since: run?.updatedAt ?? c.updatedAt,
                summary: '',
                ...(active?.secret ? { answerSecret: true as const } : {}),
                actions: ['open'],
              },
              act: (_intent, signal) =>
                openTerminal(
                  host,
                  process.execPath,
                  [
                    process.argv[1]!,
                    '--workspace',
                    options.workspace,
                    ...(options.config ? ['--config', options.config] : []),
                    ...(options.databaseKeyFile
                      ? ['--database-key-file', options.databaseKeyFile]
                      : []),
                    ...(options.readOnly ? ['--read-only'] : []),
                    '--conversation',
                    id,
                  ],
                  signal,
                ),
            }
          })
      } finally {
        await handle.close()
      }
    },
  }
}
