import { assertPresentableFrame, presentableFrameProblems } from './live-demo/public-safety.mjs'

export function isRunningWorkStripRow(line) {
  return /^(?:focus|work) .+ · running(?: ·|\s|$)/u.test(line.trimStart())
}

/**
 * The README and recordings show these screens. Fixture captures name their
 * deterministic provider, so they run the presentable-frame patterns without the
 * fixture-word check that live public captures also apply.
 */
export function assertPresentableFixtureFrame(screen, options = {}) {
  const problems = presentableFrameProblems(screen, options)
  if (problems.length > 0)
    throw new Error(`Frame is not presentable:\n${problems.join('\n')}\n${screen}`)
}

/**
 * The review screen a README frame shows: findings first, receipt behind `i`. Sending a finding
 * needs a durable analysis, which test/review-screen.test.ts drives through the real root.
 */
function analysisDefinition(columns, normalized) {
  return {
    name: columns === 80 ? 'analysis' : `analysis-${columns}`,
    columns,
    rows: 24,
    uiFixture: 'analysis',
    presentableFrame: {},
    run: async (terminal) => {
      terminal.input('/ask What did this run prove, and what is still untested?')
      terminal.input('\r')
      await terminal.waitFor(
        () => normalized(terminal.screen()).includes('findings, all quoted'),
        'review summary',
      )
      const { point, record } = await terminal.captureState()
      terminal.input('i')
      terminal.input('\u001b[F')
      await terminal.waitFor(
        () =>
          normalized(terminal.screen()).includes('source complete') &&
          normalized(terminal.screen()).includes('analysis time'),
        'review receipt',
      )
      terminal.input('i')
      await terminal.waitFor(
        () => normalized(terminal.screen()).includes('findings, all quoted'),
        'review summary again',
      )
      // The flag guards the captured summary; this guards the summary after the receipt closes.
      assertPresentableFrame(terminal.screen())
      await terminal.closeNormally()
      return { point, record }
    },
  }
}

export function createStateDefinitions(normalized) {
  return [
    ...[40, 80, 120].map((columns) => commandPaletteDefinition(columns, normalized)),
    ...[40, 80, 120, 200].map((columns) => cancellationUnavailableDefinition(columns, normalized)),
    ...[40, 80, 120, 200].map((columns) => forkPreviewDefinition(columns, normalized)),
    ...[40, 80, 120, 200].map((columns) => conversationForkPreviewDefinition(columns, normalized)),
    ...[40, 80, 120, 200].map((columns) => connectionForkPreviewDefinition(columns, normalized)),
    ...[
      [90, 24],
      [120, 40],
    ].flatMap(([columns, rows]) => presentableStatusDefinitions(columns, rows, normalized)),
    {
      name: 'empty',
      columns: 80,
      rows: 24,
      run: async (terminal) => {
        const { point, record } = await terminal.captureState()
        await terminal.closeNormally()
        return { point, record }
      },
    },
    {
      name: 'active-streaming',
      columns: 80,
      rows: 24,
      environment: { BRAID_FIXTURE_CHUNK_DELAY_MS: '1000' },
      run: async (terminal) => {
        terminal.input('W6 active streaming')
        terminal.input('\r')
        await terminal.waitFor(
          () => normalized(terminal.screen()).includes('working'),
          'active work',
        )
        const { point, record } = await terminal.captureState()
        terminal.input('/cancel')
        terminal.input('\r')
        await terminal.waitFor(
          () =>
            normalized(terminal.screen()).includes('cancelled') ||
            normalized(terminal.screen()).includes('completed') ||
            normalized(terminal.screen()).includes('failed'),
          'cancellation',
        )
        await terminal.closeNormally()
        return { point, record }
      },
    },
    {
      name: 'multi-run',
      columns: 80,
      rows: 24,
      environment: { BRAID_FIXTURE_CHUNK_DELAY_MS: '10000' },
      run: async (terminal) => {
        terminal.input('/new Parallel run A')
        terminal.input('\r')
        await new Promise((resolve) => setTimeout(resolve, 100))
        terminal.input('parallel run A')
        terminal.input('\r')
        await terminal.waitFor(
          () => normalized(terminal.screen()).includes('working'),
          'first active run',
        )
        terminal.input('/new Parallel run B')
        terminal.input('\r')
        await new Promise((resolve) => setTimeout(resolve, 100))
        terminal.input('parallel run B')
        terminal.input('\r')
        await terminal.waitFor(
          () => terminal.screen().split('\n').filter(isRunningWorkStripRow).length >= 2,
          'two Work Strip rows',
        )
        const before = await terminal.captureState()
        const switchedFrom = before.record.view?.focusedRunId
        const activityRuns = (before.record.view?.activity ?? [])
          .filter((item) => item.kind === 'run')
          .slice()
          .reverse()
        const targetIndex = activityRuns.findIndex((item) => item.runId !== switchedFrom)
        const targetRunId = activityRuns[targetIndex]?.runId
        const targetTitle = activityRuns[targetIndex]?.title
        if (typeof targetRunId !== 'string' || typeof targetTitle !== 'string') {
          throw new Error('multi-run capture could not resolve the background Activity row')
        }
        if (targetIndex !== 1) {
          throw new Error(`multi-run capture expected one background row, received ${targetIndex}`)
        }
        terminal.input('\u001bOQ')
        await terminal.waitFor(() => /^\s*activity\b/iu.test(terminal.screen()), 'activity browser')
        terminal.input('\t')
        await new Promise((resolve) => setTimeout(resolve, 250))
        terminal.input('\u001b[B')
        await new Promise((resolve) => setTimeout(resolve, 250))
        await terminal.waitForStable('background Activity row')
        const selectedLine = terminal
          .screen()
          .split('\n')
          .find((line) => /^\s*›\s/u.test(line))
        if (!selectedLine?.includes(targetTitle)) {
          throw new Error(
            `multi-run capture could not select ${JSON.stringify(targetTitle)} in Activity; selected=${JSON.stringify(selectedLine ?? '')}`,
          )
        }
        terminal.input('\r')
        await terminal.waitForStable('background focus selection')
        terminal.input('\u001b[D')
        await terminal.waitForStable('activity list return')
        terminal.input('\u001b')
        await new Promise((resolve) => setTimeout(resolve, 250))
        await terminal.waitFor(
          () => !/^\s*runs\b/iu.test(terminal.screen()),
          'activity browser dismissal',
        )
        const { point, record } = await terminal.captureState()
        await terminal.closeWithSignal()
        return { point, record, switchedFrom, targetRunId }
      },
    },
    {
      name: 'supervision',
      columns: 80,
      rows: 24,
      uiFixture: 'supervision',
      run: async (terminal) => {
        terminal.input('/activity')
        terminal.input('\r')
        await terminal.waitFor(
          () => normalized(terminal.screen()).includes('stream and replay'),
          'supervisor activity',
        )
        // Activity starts on the all scope. Cycle until the worker scope is visible.
        for (let attempt = 0; attempt < 4; attempt += 1) {
          if (/^\s*workers\b/iu.test(terminal.screen())) break
          const previousHeading = terminal.screen().split('\n', 1)[0]
          terminal.input('\t')
          await terminal.waitFor(
            () => terminal.screen().split('\n', 1)[0] !== previousHeading,
            `worker activity scope ${attempt + 1}`,
          )
        }
        await terminal.waitFor(
          () => /^\s*workers\b/iu.test(terminal.screen()),
          'worker activity filter',
        )
        await terminal.waitFor(
          () => normalized(terminal.screen()).includes('a/r'),
          'worker attach control',
        )
        const { point, record } = await terminal.captureState()
        await terminal.closeNormally()
        return { point, record }
      },
    },
    {
      name: 'interaction',
      columns: 80,
      rows: 24,
      uiFixture: 'interaction',
      run: async (terminal) => {
        await terminal.waitFor(
          () => normalized(terminal.screen()).includes('Allow the fixture tool'),
          'interaction fixture',
        )
        const { point, record } = await terminal.captureState()
        await terminal.closeNormally()
        return { point, record }
      },
    },
    {
      name: 'automation',
      columns: 80,
      rows: 24,
      run: async (terminal) => {
        terminal.input('/automate')
        terminal.input('\r')
        await terminal.waitFor(
          () => normalized(terminal.screen()).includes('automation rules'),
          'automation rule manager',
        )
        const { point, record } = await terminal.captureState()
        await terminal.closeNormally()
        return { point, record }
      },
    },
    {
      name: 'graph-or-analysis',
      columns: 80,
      rows: 24,
      presentableFrame: {},
      run: async (terminal) => {
        terminal.input('\u0007')
        await terminal.waitFor(
          () => normalized(terminal.screen()).includes('conversation graph'),
          'graph',
        )
        const { point, record } = await terminal.captureState()
        await terminal.closeNormally()
        return { point, record }
      },
    },
    ...[80, 90].map((columns) => analysisDefinition(columns, normalized)),
    {
      name: 'comparison',
      columns: 80,
      rows: 24,
      uiFixture: 'comparison',
      run: async (terminal) => {
        terminal.input('/compare run-route-serial run-route-parallel')
        terminal.input('\r')
        await terminal.waitFor(
          () => normalized(terminal.screen()).includes('/compare · frozen runs'),
          'comparison result',
        )
        const { point, record } = await terminal.captureState()
        await terminal.closeNormally()
        return { point, record }
      },
    },
    {
      name: 'profile',
      columns: 80,
      rows: 24,
      run: async (terminal) => {
        terminal.input('/profile')
        terminal.input('\r')
        await terminal.waitFor(
          () =>
            normalized(terminal.screen()).includes('Braid starter') &&
            normalized(terminal.screen()).includes('trusted · read-only'),
          'profile editor',
        )
        const { point, record } = await terminal.captureState()
        await terminal.closeNormally()
        return { point, record }
      },
    },
    {
      name: 'narrow',
      columns: 40,
      rows: 12,
      run: async (terminal) => {
        const { point, record } = await terminal.captureState()
        await terminal.closeNormally()
        return { point, record }
      },
    },
    {
      name: 'failure-or-reconnect',
      columns: 80,
      rows: 24,
      environment: { BRAID_FIXTURE_FAILURE: '1' },
      run: async (terminal) => {
        terminal.input('W6 failure state')
        terminal.input('\r')
        await terminal.waitFor(() => normalized(terminal.screen()).includes('failed'), 'failure')
        const { point, record } = await terminal.captureState()
        await terminal.closeNormally()
        return { point, record }
      },
    },
  ]
}

function forkPreviewDefinition(columns, normalized) {
  return {
    name: columns === 80 ? 'fork-preview' : `fork-preview-${columns}`,
    columns,
    rows: columns === 40 ? 12 : columns === 80 ? 24 : columns === 120 ? 40 : 60,
    uiFixture: 'fork',
    presentableFrame: {},
    run: async (terminal) => {
      terminal.input('/fork')
      await terminal.waitFor(
        () => normalized(terminal.screen()).includes('/fork'),
        'fork command draft',
      )
      await terminal.waitForStable('fork command draft')
      terminal.input('\r')
      await terminal.waitFor(
        () =>
          normalized(terminal.screen()).includes('enter/y create fork') &&
          normalized(terminal.screen()).includes('confidential request: nitro · sealed'),
        `confidential fork fixture screen=${normalized(terminal.screen())}`,
      )
      const { point, record } = await terminal.captureState()
      await terminal.closeNormally()
      return { point, record }
    },
  }
}

function conversationForkPreviewDefinition(columns, normalized) {
  const rows = columns === 40 ? 12 : columns === 80 ? 24 : columns === 120 ? 40 : 60
  return {
    name: `conversation-fork-preview-${columns}`,
    columns,
    rows,
    presentableFrame: {},
    run: async (terminal) => {
      terminal.input('/fork')
      await terminal.waitFor(
        () => normalized(terminal.screen()).includes('/fork'),
        'conversation fork command draft',
      )
      terminal.input('\r')
      await terminal.waitFor(
        () =>
          normalized(terminal.screen()).includes('same conversation · new branch') &&
          normalized(terminal.screen()).includes('from main · ') &&
          normalized(terminal.screen()).includes('to branch 2') &&
          normalized(terminal.screen()).includes('enter/y create fork'),
        'conversation fork preview',
      )
      const { point, record } = await terminal.captureState()
      await terminal.closeNormally()
      return { point, record }
    },
  }
}

function connectionForkPreviewDefinition(columns, normalized) {
  return {
    name: `connection-fork-preview-${columns}`,
    columns,
    rows: columns === 40 ? 12 : columns === 80 ? 24 : columns === 120 ? 40 : 60,
    uiFixture: 'product-demo',
    // This preview is about choosing a connection, so it may name one.
    presentableFrame: { allowConnectionName: true },
    run: async (terminal) => {
      terminal.input('/connection select connection-local-cli-bridge')
      await terminal.waitForStable('connection selection draft')
      terminal.input('\r')
      await terminal.waitForStable('connection selection submitted')
      // A settled screen can precede the durable write; read the state until it lands.
      const deadline = Date.now() + 5_000
      let selected = await terminal.captureState()
      while (
        selected.record.state?.runConfiguration?.connectionId !== 'connection-local-cli-bridge' &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        selected = await terminal.captureState()
      }
      if (selected.record.state?.runConfiguration?.connectionId !== 'connection-local-cli-bridge')
        throw new Error(
          `keyboard connection selection did not update the durable catalog: ${selected.point.screen}`,
        )
      await terminal.waitForStable('selected connection rendered')
      terminal.input('/fork --connection connection-local-cli-bridge')
      await terminal.waitForStable('connection fork command draft')
      terminal.input('\r')
      await terminal.waitFor(
        () => normalized(terminal.screen()).includes('fork preview'),
        'connection fork preview',
      )
      const { point, record } = await terminal.captureState()
      const preview = record.view?.forkPreview
      if (
        preview?.allowed !== false ||
        !preview.fields.some(
          (field) =>
            field.label === 'connection' && field.destination === 'connection-local-cli-bridge',
        )
      )
        throw new Error('connection fork fixture did not preserve its destination or fail closed')
      terminal.input('\r')
      await terminal.waitForStable('unavailable fork ignores confirmation')
      const afterConfirm = await terminal.captureState()
      if (afterConfirm.record.state?.revision !== record.state?.revision)
        throw new Error('an unavailable fork admitted a durable operation')
      terminal.input('\u001b')
      await terminal.waitFor(
        () => !normalized(terminal.screen()).includes('fork preview'),
        'cancel connection fork preview',
      )
      await terminal.closeNormally()
      return { point, record }
    },
  }
}

function cancellationUnavailableDefinition(columns, normalized) {
  return {
    name: `cancellation-unavailable-${columns}`,
    columns,
    rows: columns === 40 ? 12 : columns === 80 ? 24 : columns === 120 ? 40 : 60,
    environment: { BRAID_FIXTURE_CHUNK_DELAY_MS: '10000' },
    uiFixture: 'cancellation-unavailable',
    run: async (terminal) => {
      terminal.input('W6 provider cancellation unavailable')
      terminal.input('\r')
      await terminal.waitFor(
        () => normalized(terminal.screen()).includes('working'),
        'active work with provider cancellation unavailable',
      )
      terminal.input('/cancel')
      terminal.input('\r')
      await terminal.waitFor(
        () =>
          normalized(terminal.screen()).includes('/cancel') &&
          normalized(terminal.screen()).includes('provider cancellation') &&
          normalized(terminal.screen()).includes('unavailable'),
        `provider cancellation unavailable notice screen=${normalized(terminal.screen())}`,
      )
      const { point, record } = await terminal.captureState()
      await terminal.closeWithSignal()
      return { point, record }
    },
  }
}

function commandPaletteDefinition(columns, normalized) {
  return {
    name: `command-palette-${columns}`,
    columns,
    rows: columns === 40 ? 12 : 24,
    run: async (terminal) => {
      await terminal.waitForStable('before command palette')
      terminal.input('\u0010')
      await terminal.waitFor(
        () =>
          normalized(terminal.screen()).includes('Commands') &&
          normalized(terminal.screen()).includes('←/esc close'),
        `full-screen command palette screen=${normalized(terminal.screen())}`,
      )
      const { point, record } = await terminal.captureState()
      await terminal.closeNormally()
      return { point, record }
    },
  }
}

// The README records at 90x24; 120x40 is the first wide layout. A definition with
// `presentableFrame` must pass the public frame guard (scripts/live-demo/public-safety.mjs):
// no ids, hosts, limits, usage or connection names. `{ allowConnectionName: true }` admits
// the connection name on setup screens. capture:frames runs the guard on every such state.
function presentableStatusDefinitions(columns, rows, normalized) {
  const size = `${columns}x${rows}`
  return [
    {
      name: `empty-${size}`,
      columns,
      rows,
      presentableFrame: {},
      run: async (terminal) => {
        const { point, record } = await terminal.captureState()
        await terminal.closeNormally()
        return { point, record }
      },
    },
    {
      name: `active-streaming-${size}`,
      columns,
      rows,
      environment: { BRAID_FIXTURE_CHUNK_DELAY_MS: '1000' },
      presentableFrame: {},
      run: async (terminal) => {
        terminal.input('W6 active streaming')
        terminal.input('\r')
        await terminal.waitFor(
          () => normalized(terminal.screen()).includes('working · Ctrl+C stop'),
          'active work status',
        )
        const { point, record } = await terminal.captureState()
        terminal.input('/cancel')
        terminal.input('\r')
        await terminal.waitFor(
          () =>
            normalized(terminal.screen()).includes('cancelled') ||
            normalized(terminal.screen()).includes('completed') ||
            normalized(terminal.screen()).includes('failed'),
          'cancellation',
        )
        await terminal.closeNormally()
        return { point, record }
      },
    },
  ]
}
