/**
 * Example 3: Bombadil-style autonomous DOM exploration (`explorePage`).
 *
 * Automatically discovers visible interactive controls, injects API faults,
 * enforces default browser invariants (no pageerror, console.error, 5xx, blank
 * screen, or stuck spinner), and shrinks any discovered failure.
 */
import type { Page } from '@playwright/test';
import { always, explorePage, neverCoexist } from '../index';

export async function runBombadilExplorerExample(page: Page, startUrl: string) {
  return explorePage({
    page,
    startUrl,
    name: 'example-app-bombadil',
    runs: 5,
    maxSteps: 20,
    seed: 1337,
    maxShrinkAttempts: 10,
    denyLabels: [/\b(sign out|log out|delete account)\b/i],
    faultInjection: {
      enabled: true,
      urlPattern: '**/api/**',
      allow500: true,
      allowAbort: true,
    },
    domRules: [
      neverCoexist('modal-and-error-boundary', '[role="dialog"]', '[data-testid="error-boundary"]'),
    ],
    extraProperties: [
      always('has-non-empty-title', (obs) => obs.title.trim().length > 0),
    ],
    throwOnFailure: true,
  });
}
