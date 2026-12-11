/**
 * Example 2: Playwright 1-frame transient flash guard + FaultBus.
 *
 * Uses an in-page MutationObserver (`attachPageInvariants`) to fail immediately if
 * a forbidden error/reconnect modal appears even for a single animation frame during
 * an intentional redirect or handoff.
 */
import type { Page } from '@playwright/test';
import {
  attachFaultBus,
  attachPageInvariants,
  FaultBus,
  neverCoexist,
  neverVisibleDuring,
} from '../index';

export async function runFlashGuardExample(page: Page, appUrl: string) {
  const faultBus = new FaultBus();
  const network = await attachFaultBus(page, faultBus, { urlPattern: '**/api/**' });
  const guard = await attachPageInvariants(page, {
    domRules: [
      neverVisibleDuring(
        'no-reconnect-flash-during-redirect',
        '[data-testid="reconnect-modal"]',
        '[data-testid="redirecting-banner"]',
      ),
      neverCoexist(
        'preview-never-coexists-with-privacy-blocked',
        '[data-testid="image-preview"]',
        '[data-testid="privacy-blocked"]',
      ),
    ],
  });

  try {
    await page.goto(appUrl, { waitUntil: 'domcontentloaded' });
    // Trigger your app flow here...
    await guard.assertNoViolations();
  } finally {
    await guard.dispose();
    await network.dispose();
    await faultBus.dispose();
  }
}
