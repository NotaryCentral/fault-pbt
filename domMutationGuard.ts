import type { ConsoleMessage, Page, Response as PlaywrightResponse } from '@playwright/test';
import type { VirtualClock } from './virtualClock';

export type TransientDomRule =
  | {
      kind: 'never-coexist';
      name: string;
      selectorA: string;
      selectorB: string;
      reason: string;
    }
  | {
      kind: 'never-visible-during';
      name: string;
      selector: string;
      urlPattern: string;
      urlFlags?: string;
      reason: string;
    }
  | {
      kind: 'no-duplicate-attribute';
      name: string;
      attribute: string;
      selector: string;
      reason: string;
    };

export interface TransientDomViolation {
  rule: string;
  kind: TransientDomRule['kind'] | 'forbidden-global';
  reason: string;
  url: string;
  timestamp: number;
  detail: string;
}

export interface PageInvariantViolation {
  source: 'dom-mutation' | 'pageerror' | 'console-error' | 'http-5xx' | 'forbidden-global';
  reason: string;
  detail: string;
  url?: string;
  timestamp: number;
}

export interface PageInvariantsOptions {
  /** Declarative rules checked continuously on EVERY DOM mutation frame in-page. */
  domRules?: TransientDomRule[];
  /** Global variable names on `window` that must NEVER be truthy (e.g. dev E2E bypass flags). */
  forbidGlobals?: string[];
  /** Regexes for `console.error` messages to ignore. */
  ignoreConsoleErrors?: RegExp[];
  /** Predicate returning true to ignore an expected HTTP 5xx (e.g. FaultBus-injected 500). */
  ignoreHttp5xx?: (url: string, status: number) => boolean;
  /** Subsystem tag for causal trace output. Default `'PAGE-GUARD'`. */
  traceTag?: string;
}

export interface PageInvariantGuard {
  /** Drains any transient violations observed in-page since the last drain. */
  drainTransientDomViolations(): Promise<TransientDomViolation[]>;
  /** Returns all violations collected so far (including freshly drained in-page violations). */
  getViolations(): Promise<PageInvariantViolation[]>;
  /** Throws `PageInvariantViolationError` with a causal trace if any violation occurred. */
  assertHealthy(): Promise<void>;
  /** Detaches Playwright listeners and stops the in-page MutationObserver. */
  dispose(): Promise<void>;
}

function toKebab(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'dom-invariant-violated';
}

/**
 * Fails the exact millisecond both `selectorA` and `selectorB` are simultaneously
 * visible in the DOM—even for a single 16ms frame during route transitions.
 */
export function neverCoexist(
  selectorA: string,
  selectorB: string,
  options: { name?: string; reason?: string } = {},
): TransientDomRule {
  const name = options.name ?? `never-coexist(${selectorA}, ${selectorB})`;
  return {
    kind: 'never-coexist',
    name,
    selectorA,
    selectorB,
    reason: toKebab(options.reason ?? 'forbidden-elements-coexisted'),
  };
}

/**
 * Fails the exact millisecond `selector` becomes visible while `location.href`
 * matches `urlPattern`.
 */
export function neverVisibleDuring(
  selector: string,
  options: { urlPattern: string | RegExp; name?: string; reason?: string },
): TransientDomRule {
  const isRegExp = options.urlPattern instanceof RegExp;
  return {
    kind: 'never-visible-during',
    name: options.name ?? `never-visible(${selector})`,
    selector,
    urlPattern: isRegExp ? (options.urlPattern as RegExp).source : String(options.urlPattern),
    urlFlags: isRegExp ? (options.urlPattern as RegExp).flags : 'i',
    reason: toKebab(options.reason ?? 'forbidden-element-flashed'),
  };
}

/**
 * Fails the exact millisecond 2+ visible DOM nodes simultaneously share the same
 * non-empty value for `attribute` (e.g. `data-annotation-id`), catching 1-frame
 * transient duplicate/ghost nodes before they get cleaned up.
 */
export function noTransientDuplicateAttribute(
  attribute: string,
  options: { selector?: string; name?: string; reason?: string } = {},
): TransientDomRule {
  return {
    kind: 'no-duplicate-attribute',
    name: options.name ?? `no-duplicate-${attribute}`,
    attribute,
    selector: options.selector ?? `[${attribute}]`,
    reason: toKebab(options.reason ?? `transient-duplicate-${attribute}`),
  };
}

export class PageInvariantViolationError extends Error {
  readonly violations: PageInvariantViolation[];
  readonly causalSummary: string;

  constructor(causalSummary: string, violations: PageInvariantViolation[]) {
    const details = violations
      .slice(0, 8)
      .map((v, idx) => `  ${idx + 1}. [${v.source}] ${v.reason}: ${v.detail}`)
      .join('\n');
    super(`${causalSummary}\nViolations:\n${details}`);
    this.name = 'PageInvariantViolationError';
    this.violations = violations;
    this.causalSummary = causalSummary;
  }
}

interface WatcherInstallPayload {
  rules: TransientDomRule[];
  forbidGlobals: string[];
}

/**
 * Browser-side function serialized into `page.addInitScript` and `page.evaluate`.
 * Must remain self-contained (zero outer closure references).
 */
function installInPageDomWatcher(payload: WatcherInstallPayload): void {
  const win = window as unknown as Record<string, any>;
  if (win.__faultPbtWatcher?.stop) {
    win.__faultPbtWatcher.stop();
  }

  const violations: TransientDomViolation[] = [];
  const seenKeys = new Set<string>();
  let stopped = false;

  const isVisible = (el: Element | null): boolean => {
    if (!el || !el.isConnected) return false;
    const html = el as HTMLElement;
    const style = window.getComputedStyle(html);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = html.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const record = (entry: Omit<TransientDomViolation, 'url' | 'timestamp'>) => {
    const dedupeKey = `${entry.rule}::${entry.reason}::${entry.detail}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    violations.push({
      ...entry,
      url: window.location.href,
      timestamp: Date.now(),
    });
    if (violations.length > 100) violations.shift();
  };

  const evaluateAll = () => {
    if (stopped) return;

    for (const globalName of payload.forbidGlobals) {
      if (Boolean((globalThis as Record<string, unknown>)[globalName])) {
        record({
          rule: `forbid-global:${globalName}`,
          kind: 'forbidden-global',
          reason: 'forbidden-bypass-global-active',
          detail: `Global "${globalName}" is truthy and may mask real UI regressions`,
        });
      }
    }

    for (const rule of payload.rules) {
      if (rule.kind === 'never-coexist') {
        const aVisible = Array.from(document.querySelectorAll(rule.selectorA)).some(isVisible);
        if (!aVisible) continue;
        const bVisible = Array.from(document.querySelectorAll(rule.selectorB)).some(isVisible);
        if (bVisible) {
          record({
            rule: rule.name,
            kind: rule.kind,
            reason: rule.reason,
            detail: `${rule.selectorA} and ${rule.selectorB} were simultaneously visible`,
          });
        }
      } else if (rule.kind === 'never-visible-during') {
        const re = new RegExp(rule.urlPattern, rule.urlFlags || 'i');
        if (!re.test(window.location.href)) continue;
        if (Array.from(document.querySelectorAll(rule.selector)).some(isVisible)) {
          record({
            rule: rule.name,
            kind: rule.kind,
            reason: rule.reason,
            detail: `${rule.selector} became visible while on ${window.location.href}`,
          });
        }
      } else if (rule.kind === 'no-duplicate-attribute') {
        const counts = new Map<string, number>();
        for (const el of Array.from(document.querySelectorAll(rule.selector))) {
          if (!isVisible(el)) continue;
          const val = el.getAttribute(rule.attribute)?.trim();
          if (!val) continue;
          const next = (counts.get(val) ?? 0) + 1;
          counts.set(val, next);
          if (next === 2) {
            record({
              rule: rule.name,
              kind: rule.kind,
              reason: rule.reason,
              detail: `Duplicate visible ${rule.attribute}="${val}"`,
            });
          }
        }
      }
    }
  };

  const attachObserver = () => {
    const root = document.documentElement || document;
    const observer = new MutationObserver(() => evaluateAll());
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'hidden', 'aria-hidden', 'open', 'data-testid'],
    });
    evaluateAll();
    return observer;
  };

  let observer: MutationObserver | null = null;
  if (document.documentElement) {
    observer = attachObserver();
  } else {
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        if (!stopped && !observer) observer = attachObserver();
      },
      { once: true },
    );
  }

  // Also check on a lightweight rAF sample while mounted to catch JS-only global flips
  // or style transitions that didn't mutate watched attributes.
  let rafId = 0;
  const tick = () => {
    if (stopped) return;
    evaluateAll();
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick);
    }
  };
  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(tick);
  }

  win.__faultPbtWatcher = {
    evaluateNow: evaluateAll,
    drain: () => {
      evaluateAll();
      return violations.splice(0);
    },
    stop: () => {
      stopped = true;
      observer?.disconnect();
      observer = null;
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    },
  };
}

/**
 * Hybrid / Monitor-Only Mode: attaches continuous temporal + MutationObserver
 * invariants to ANY existing linear Playwright E2E test or shared fixture.
 *
 * Catches 1-frame transient modal flashes, duplicate DOM nodes, active dev-bypass
 * globals, uncaught page errors, console errors, and unexpected HTTP 5xxs at any
 * millisecond during the journey.
 */
export async function attachPageInvariants(
  page: Page,
  options: PageInvariantsOptions = {},
): Promise<PageInvariantGuard> {
  const domRules = options.domRules ?? [];
  const forbidGlobals = options.forbidGlobals ?? [];
  const ignoreConsole = options.ignoreConsoleErrors ?? [];
  const traceTag = options.traceTag ?? 'PAGE-GUARD';

  const collected: PageInvariantViolation[] = [];

  const onPageError = (err: Error) => {
    collected.push({
      source: 'pageerror',
      reason: 'uncaught-page-error',
      detail: (err?.message || String(err)).slice(0, 160),
      url: typeof page.url === 'function' ? page.url() : undefined,
      timestamp: Date.now(),
    });
  };

  const onConsole = (msg: ConsoleMessage) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (ignoreConsole.some((re) => re.test(text))) return;
    collected.push({
      source: 'console-error',
      reason: 'console-error',
      detail: text.slice(0, 160),
      url: typeof page.url === 'function' ? page.url() : undefined,
      timestamp: Date.now(),
    });
  };

  const onResponse = (res: PlaywrightResponse) => {
    if (res.status() < 500) return;
    if (options.ignoreHttp5xx?.(res.url(), res.status())) return;
    collected.push({
      source: 'http-5xx',
      reason: 'unexpected-http-5xx',
      detail: `HTTP ${res.status()} from ${res.url()}`,
      url: res.url(),
      timestamp: Date.now(),
    });
  };

  if (typeof page.on === 'function') {
    page.on('pageerror', onPageError);
    page.on('console', onConsole);
    page.on('response', onResponse);
  }

  const payload: WatcherInstallPayload = { rules: domRules, forbidGlobals };
  if (domRules.length > 0 || forbidGlobals.length > 0) {
    if (typeof page.addInitScript === 'function') {
      await page.addInitScript(installInPageDomWatcher, payload);
    }
    if (typeof page.evaluate === 'function') {
      await page.evaluate(installInPageDomWatcher, payload).catch(() => undefined);
    }
  }

  const drainTransientDomViolations = async (): Promise<TransientDomViolation[]> => {
    if (domRules.length === 0 && forbidGlobals.length === 0) return [];
    if (typeof page.evaluate !== 'function') return [];
    const drained = await page
      .evaluate(() => {
        const watcher = (window as unknown as Record<string, any>).__faultPbtWatcher;
        return watcher && typeof watcher.drain === 'function' ? watcher.drain() : [];
      })
      .catch(() => [] as TransientDomViolation[]);

    for (const v of drained) {
      collected.push({
        source: v.kind === 'forbidden-global' ? 'forbidden-global' : 'dom-mutation',
        reason: v.reason,
        detail: v.detail,
        url: v.url,
        timestamp: v.timestamp,
      });
    }
    return drained;
  };

  const getViolations = async (): Promise<PageInvariantViolation[]> => {
    await drainTransientDomViolations();
    return [...collected];
  };

  return {
    drainTransientDomViolations,
    getViolations,
    async assertHealthy(): Promise<void> {
      const violations = await getViolations();
      if (violations.length === 0) return;
      const first = violations[0];
      const causalSummary = `[${traceTag}-TRACE] 1 [FAIL] reason=${first.reason} | source=${first.source} | violations=${violations.length}`;
      throw new PageInvariantViolationError(causalSummary, violations);
    },
    async dispose(): Promise<void> {
      if (typeof page.off === 'function') {
        page.off('pageerror', onPageError);
        page.off('console', onConsole);
        page.off('response', onResponse);
      }
      if (typeof page.evaluate === 'function') {
        await page
          .evaluate(() => {
            (window as unknown as Record<string, any>).__faultPbtWatcher?.stop?.();
          })
          .catch(() => undefined);
      }
    },
  };
}

/**
 * Wraps Playwright's native `page.clock` as a `VirtualClock` so browser-tier
 * specs can schedule and shrink elapsed timer advances alongside UI actions.
 */
export function createPlaywrightVirtualClock(
  page: Page,
  startMs = Date.now(),
): VirtualClock {
  let current = startMs;
  let installed = false;
  return {
    now: () => current,
    async install() {
      if (installed) return;
      installed = true;
      await page.clock.install({ time: current });
    },
    async advanceBy(ms: number) {
      if (ms < 0) throw new RangeError(`Cannot advance clock by negative ms: ${ms}`);
      if (!installed) {
        await this.install!();
      }
      current += ms;
      await page.clock.fastForward(ms);
    },
  };
}
