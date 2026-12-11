import type { Page } from '@playwright/test';
import {
  always,
  attachPageInvariants,
  createAdvanceTimeAction,
  createManualVirtualClock,
  neverCoexist,
  neverVisibleDuring,
  noTransientDuplicateAttribute,
  PageInvariantViolationError,
  runProperty,
  type StatefulSpec,
  type VirtualClock,
} from './index';

describe('VirtualClock & shrinkable advance-time actions', () => {
  it('discovers a timer-expiry bug and shrinks advance-time to the exact threshold boundary', async () => {
    interface TimerEnv {
      clock: VirtualClock;
      startedAt: number | null;
      graceExpiredWithoutHandling: boolean;
    }

    const spec: StatefulSpec<TimerEnv, { expired: boolean; elapsed: number }> = {
      name: 'grace-timer-boundary',
      traceTag: 'CLOCK-PBT',
      setup: () => ({
        clock: createManualVirtualClock({ startMs: 1_000 }),
        startedAt: null,
        graceExpiredWithoutHandling: false,
      }),
      observe: (env) => {
        const elapsed = env.startedAt === null ? 0 : env.clock.now() - env.startedAt;
        return {
          expired: env.graceExpiredWithoutHandling,
          elapsed,
        };
      },
      actions: (env) => [
        {
          name: 'start-handoff',
          actor: 'signer',
          weight: 2,
          run: (e) => {
            if (e.startedAt === null) {
              e.startedAt = e.clock.now();
            }
            return { startedAt: e.startedAt };
          },
        },
        createAdvanceTimeAction<TimerEnv>((e) => e.clock, {
          minMs: 1_000,
          maxMs: 60_000,
          stepMs: 1_000,
          weight: 3,
          afterAdvance: (_delta, now) => {
            // Simulated bug: fails once elapsed >= 45_000ms
            if (env.startedAt !== null && now - env.startedAt >= 45_000) {
              env.graceExpiredWithoutHandling = true;
            }
          },
        }),
      ],
      properties: [
        always('handoff-timer-handled', (obs) =>
          !obs.expired
            ? true
            : { ok: false, reason: 'handoff-grace-expired', context: { elapsed: obs.elapsed } },
        ),
      ],
    };

    const result = await runProperty(spec, {
      runs: 40,
      maxSteps: 15,
      seed: 42,
      shrink: true,
      maxShrinkAttempts: 150,
    });

    expect(result.ok).toBe(false);
    expect(result.causalSummary).toContain('reason=handoff-grace-expired');
    expect(result.shrunkEpisode).toBeDefined();
    expect(result.shrunkEpisode!.steps.map((s) => s.action)).toEqual([
      'start-handoff',
      'advance-time',
    ]);
    // Shrinker binary-searches deltaMs down to the exact 45,000ms boundary!
    expect(result.shrunkEpisode!.steps[1].context?.deltaMs).toBe(45_000);
  });
});

describe('attachPageInvariants (Hybrid Mode + MutationObserver + Bypass Guard)', () => {
  it('catches 1-frame transient coexistence flashes, duplicate attributes, and forbidden bypass globals via JSDOM', async () => {
    const { JSDOM } = require('jsdom');
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://app.local/customer/credential-analysis',
      runScripts: 'outside-only',
    });
    const w = dom.window;

    // Make JSDOM elements report visible bounding boxes when not display:none
    const markVisible = (el: HTMLElement) => {
      el.getBoundingClientRect = () => ({ width: 200, height: 60, x: 0, y: 0, top: 0, left: 0, right: 200, bottom: 60, toJSON: () => ({}) });
    };

    const previousWindow = global.window;
    const previousDocument = global.document;
    const previousMutationObserver = global.MutationObserver;
    (global as any).window = w;
    (global as any).document = w.document;
    (global as any).MutationObserver = w.MutationObserver;

    const listeners: Record<string, Set<(...args: any[]) => void>> = {
      pageerror: new Set(),
      console: new Set(),
      response: new Set(),
    };
    const fakePage = {
      on: (event: string, fn: (...args: any[]) => void) => listeners[event]?.add(fn),
      off: (event: string, fn: (...args: any[]) => void) => listeners[event]?.delete(fn),
      url: () => w.location.href,
      addInitScript: jest.fn(async () => undefined),
      evaluate: async (fn: Function, arg?: unknown) => fn(arg),
    };

    try {
      const guard = await attachPageInvariants(fakePage as unknown as Page, {
        domRules: [
          neverCoexist(
            '[data-testid="signing-room-entry-status"]',
            '[data-testid="customer-required-media-modal"]',
            { reason: 'reconnect-modal-flashed-during-redirect' },
          ),
          neverVisibleDuring('[data-testid="fatal-banner"]', {
            urlPattern: /credential-analysis/,
            reason: 'fatal-banner-on-credential-screen',
          }),
          noTransientDuplicateAttribute('data-annotation-id'),
        ],
        forbidGlobals: ['__E2E_BYPASS_CUSTOMER_REQUIRED_MEDIA__'],
        traceTag: 'SIGNER-HYBRID',
      });

      // 1. Healthy state passes
      await guard.assertHealthy();

      // 2. Simulate a 1-frame transient flash: both redirect spinner & reconnect modal appear,
      // then the modal is IMMEDIATELY removed before assertHealthy() is called!
      const spinner = w.document.createElement('div');
      spinner.setAttribute('data-testid', 'signing-room-entry-status');
      markVisible(spinner);
      const modal = w.document.createElement('div');
      modal.setAttribute('data-testid', 'customer-required-media-modal');
      markVisible(modal);

      w.document.body.appendChild(spinner);
      w.document.body.appendChild(modal);
      await Promise.resolve(); // MutationObserver fires on microtask!
      modal.remove(); // Modal is already GONE by the time the test checks!
      await Promise.resolve();

      // Ordinary Playwright expect(modal).toBeHidden() would PASS here—but our guard CAUGHT IT!
      await expect(guard.assertHealthy()).rejects.toThrow(PageInvariantViolationError);
      try {
        await guard.assertHealthy();
      } catch (err) {
        const error = err as PageInvariantViolationError;
        expect(error.causalSummary).toMatch(
          /^\[SIGNER-HYBRID-TRACE\] 1 \[FAIL\] reason=reconnect-modal-flashed-during-redirect/,
        );
      }

      // 3. Transient duplicate attribute (2 nodes with same data-annotation-id, then removed)
      const dup1 = w.document.createElement('div');
      dup1.setAttribute('data-annotation-id', 'sig-1');
      markVisible(dup1);
      const dup2 = w.document.createElement('div');
      dup2.setAttribute('data-annotation-id', 'sig-1');
      markVisible(dup2);
      w.document.body.append(dup1, dup2);
      await Promise.resolve();
      dup2.remove();

      // 4. Forbidden bypass global silently flipped on
      (globalThis as Record<string, unknown>).__E2E_BYPASS_CUSTOMER_REQUIRED_MEDIA__ = true;
      const violations = await guard.getViolations();
      const reasons = violations.map((v) => v.reason);
      expect(reasons).toContain('reconnect-modal-flashed-during-redirect');
      expect(reasons).toContain('transient-duplicate-data-annotation-id');
      expect(reasons).toContain('forbidden-bypass-global-active');

      await guard.dispose();
    } finally {
      delete (globalThis as Record<string, unknown>).__E2E_BYPASS_CUSTOMER_REQUIRED_MEDIA__;
      (global as any).window = previousWindow;
      (global as any).document = previousDocument;
      (global as any).MutationObserver = previousMutationObserver;
      w.close();
    }
  });
});
