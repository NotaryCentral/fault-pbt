import {
  always,
  eventually,
  never,
  TemporalMonitor,
  TemporalViolationError,
  waitUntil,
  when,
} from './index';

interface SyncState {
  duplicates: number;
  consoleErrors: number;
  committed: boolean;
  rendered: boolean;
  pendingCount: number;
}

describe('TemporalMonitor', () => {
  it('evaluates always and never invariants on every observation', () => {
    const monitor = new TemporalMonitor<SyncState>(
      [
        always(
          'no-duplicates',
          (s) =>
            s.duplicates === 0
              ? true
              : { ok: false, reason: 'duplicate-dom-node', context: { duplicates: s.duplicates } },
        ),
        never('console-errors', (s) => s.consoleErrors > 0),
      ],
      { traceTag: 'SYNC' },
    );

    const step1 = monitor.observe(
      { duplicates: 0, consoleErrors: 0, committed: false, rendered: false, pendingCount: 1 },
      { label: 'click-sent' },
    );
    expect(step1.ok).toBe(true);

    const step2 = monitor.observe({
      duplicates: 2,
      consoleErrors: 0,
      committed: true,
      rendered: true,
      pendingCount: 0,
    });
    expect(step2.ok).toBe(false);
    expect(step2.newViolations).toHaveLength(1);
    expect(step2.newViolations[0].reason).toBe('duplicate-dom-node');
    expect(step2.newViolations[0].step).toBe(2);

    expect(() => monitor.assertHealthy()).toThrow(TemporalViolationError);
    try {
      monitor.assertHealthy();
    } catch (error) {
      const err = error as TemporalViolationError;
      expect(err.report.causalSummary).toMatch(
        /^\[SYNC-TRACE\] 1 -> 2 \[FAIL\] reason=duplicate-dom-node/,
      );
      expect(err.report.causalSummary).toContain('duplicates=2');
    }
  });

  it('tracks eventually obligations across step and time budgets', () => {
    let now = 1000;
    const monitor = new TemporalMonitor<SyncState>(
      [
        eventually('drains-outbox', (s) => s.pendingCount === 0, {
          withinSteps: 3,
          withinMs: 500,
          reason: 'outbox-stalled',
        }),
      ],
      { now: () => now },
    );

    monitor.observe({ duplicates: 0, consoleErrors: 0, committed: false, rendered: false, pendingCount: 2 });
    now += 100;
    monitor.observe({ duplicates: 0, consoleErrors: 0, committed: true, rendered: false, pendingCount: 1 });
    now += 100;
    monitor.observe({ duplicates: 0, consoleErrors: 0, committed: true, rendered: true, pendingCount: 0 });

    const report = monitor.assertFinalized();
    expect(report.ok).toBe(true);
    expect(report.pendingObligations).toHaveLength(0);
    expect(report.causalSummary).toMatch(/^\[TEMPORAL-TRACE\] 1 -> 2 -> 3 \[OK\]/);
  });

  it('fails eventually obligation when step budget expires or trace finalizes unsatisfied', () => {
    const expired = new TemporalMonitor<SyncState>([
      eventually('renders-signature', (s) => s.rendered, {
        withinSteps: 2,
        reason: 'signature-never-rendered',
      }),
    ]);

    expired.observe({ duplicates: 0, consoleErrors: 0, committed: true, rendered: false, pendingCount: 1 });
    expired.observe({ duplicates: 0, consoleErrors: 0, committed: true, rendered: false, pendingCount: 1 });
    const step3 = expired.observe({
      duplicates: 0,
      consoleErrors: 0,
      committed: true,
      rendered: false,
      pendingCount: 1,
    });
    expect(step3.ok).toBe(false);
    expect(step3.newViolations[0].reason).toBe('signature-never-rendered');

    const unfinalized = new TemporalMonitor<SyncState>([
      eventually('renders-signature', (s) => s.rendered, { reason: 'signature-missing-at-end' }),
    ]);
    unfinalized.observe({ duplicates: 0, consoleErrors: 0, committed: true, rendered: false, pendingCount: 1 });
    expect(() => unfinalized.assertFinalized()).toThrow(/reason=signature-missing-at-end/);
  });

  it('enforces response properties (when trigger -> thenEventually goal)', () => {
    const monitor = new TemporalMonitor<SyncState>([
      when<SyncState>('server-committed', (s) => s.committed).thenEventually(
        'observer-renders',
        (s) => s.rendered,
        { withinSteps: 2, reason: 'committed-signature-not-rendered' },
      ),
    ]);

    // Before commit: no obligation opened
    monitor.observe({ duplicates: 0, consoleErrors: 0, committed: false, rendered: false, pendingCount: 1 });
    expect(monitor.getPendingObligations()).toHaveLength(0);

    // Step 2: commit triggers obligation
    monitor.observe({ duplicates: 0, consoleErrors: 0, committed: true, rendered: false, pendingCount: 1 });
    expect(monitor.getPendingObligations()).toHaveLength(1);

    // Step 3: rendered satisfies obligation within 1 step (<= 2)
    monitor.observe({ duplicates: 0, consoleErrors: 0, committed: true, rendered: true, pendingCount: 0 });
    expect(monitor.getPendingObligations()).toHaveLength(0);
    expect(monitor.assertFinalized().ok).toBe(true);
  });

  it('violates response properties when deadline passes without goal', () => {
    const monitor = new TemporalMonitor<SyncState>(
      [
        when<SyncState>('server-committed', (s) => s.committed).thenEventually(
          'observer-renders',
          (s) => s.rendered,
          { withinSteps: 1, reason: 'ghost-signature-after-commit' },
        ),
      ],
      { failFast: true },
    );

    monitor.observe({ duplicates: 0, consoleErrors: 0, committed: true, rendered: false, pendingCount: 1 });
    expect(() =>
      monitor.observe({ duplicates: 0, consoleErrors: 0, committed: true, rendered: false, pendingCount: 1 }),
    ).toThrow(/reason=ghost-signature-after-commit/);
  });

  it('waitFor / waitUntil fails fast on safety invariant violation instead of waiting for timeout', async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const states: SyncState[] = [
      { duplicates: 0, consoleErrors: 0, committed: false, rendered: false, pendingCount: 1 },
      { duplicates: 1, consoleErrors: 0, committed: true, rendered: false, pendingCount: 1 },
      { duplicates: 0, consoleErrors: 0, committed: true, rendered: true, pendingCount: 0 },
    ];
    let idx = 0;

    await expect(
      waitUntil(
        () => states[Math.min(idx++, states.length - 1)],
        (s) => s.rendered,
        {
          timeoutMs: 30_000,
          intervalMs: 100,
          now: () => clock,
          sleep: async (ms) => {
            sleeps.push(ms);
            clock += ms;
          },
          invariants: [
            always('no-duplicates', (s) =>
              s.duplicates === 0 ? true : { ok: false, reason: 'transient-duplicate-detected' },
            ),
          ],
        },
      ),
    ).rejects.toThrow(/reason=transient-duplicate-detected/);

    // Stopped immediately on tick 2 (only 1 sleep of 100ms, never waited 30s)
    expect(sleeps).toEqual([100]);
  });

  it('waitFor converges cleanly when invariants hold and goal becomes true', async () => {
    let clock = 0;
    let tick = 0;
    const finalState = await waitUntil(
      () => {
        tick += 1;
        return {
          duplicates: 0,
          consoleErrors: 0,
          committed: tick >= 2,
          rendered: tick >= 3,
          pendingCount: Math.max(0, 3 - tick),
        };
      },
      (s) => s.rendered && s.pendingCount === 0,
      {
        timeoutMs: 5000,
        intervalMs: [25, 50],
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        invariants: [always('no-duplicates', (s) => s.duplicates === 0)],
      },
    );

    expect(finalState.rendered).toBe(true);
    expect(tick).toBe(3);
  });

  it('waitFor reports a bounded causal timeout error when goal never converges', async () => {
    let clock = 0;
    await expect(
      waitUntil(
        () => ({ duplicates: 0, consoleErrors: 0, committed: true, rendered: false, pendingCount: 1 }),
        (s) => (s.rendered ? true : { ok: false, reason: 'still-not-rendered' }),
        {
          timeoutMs: 200,
          intervalMs: 100,
          message: 'Wait for signature paint',
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
        },
      ),
    ).rejects.toThrow(/Wait for signature paint: \[TEMPORAL-TRACE\].*\[FAIL\] reason=still-not-rendered/);
  });
});
