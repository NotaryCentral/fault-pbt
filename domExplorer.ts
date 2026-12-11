import type { ConsoleMessage, Page, Response as PlaywrightResponse } from '@playwright/test';
import type { ChoiceStream } from './choiceStream';
import {
  attachPageInvariants,
  type PageInvariantGuard,
  type TransientDomRule,
  type TransientDomViolation,
} from './domMutationGuard';
import { FaultBus } from './faultBus';
import { attachFaultBus, type PlaywrightFaultAttachment } from './playwrightFaultAdapter';
import {
  checkProperty,
  runProperty,
  type PropertyRunResult,
  type RunContext,
  type RunPropertyOptions,
  type ScheduledAction,
  type StatefulSpec,
} from './scheduler';
import { always, when, type TemporalProperty } from './temporal';

export type InteractiveControlKind =
  | 'button'
  | 'link'
  | 'input'
  | 'textarea'
  | 'checkbox'
  | 'select';

export interface InteractiveControl {
  readonly id: string;
  readonly kind: InteractiveControlKind;
  readonly selector: string;
  readonly label: string;
  readonly href?: string;
  readonly inputType?: string;
  readonly options?: string[];
  readonly checked?: boolean;
}

export interface DistortedImageInfo {
  readonly src: string;
  readonly alt?: string;
  readonly naturalRatio: number;
  readonly renderedRatio: number;
  readonly distortionRatio: number;
  readonly inIframe: boolean;
}

export interface DomSnapshot {
  readonly url: string;
  readonly pathname: string;
  readonly title: string;
  readonly bodyTextLength: number;
  readonly hasErrorBoundary: boolean;
  readonly hasSpinner: boolean;
  readonly modalOpen: boolean;
  readonly controls: InteractiveControl[];
  readonly distortedImages?: DistortedImageInfo[];
}

export interface DomExplorerObservation extends DomSnapshot {
  readonly pageErrors: string[];
  readonly consoleErrors: string[];
  readonly http5xx: Array<{ url: string; status: number }>;
  readonly transientViolations: TransientDomViolation[];
  readonly faultInjectedCount: number;
  readonly stateHash: string;
}

export interface DomExplorerEnv {
  readonly page: Page;
  readonly faultBus: FaultBus;
  readonly startOrigin: string;
  readonly pageErrors: string[];
  readonly consoleErrors: string[];
  readonly http5xx: Array<{ url: string; status: number }>;
  readonly transientViolations: TransientDomViolation[];
  readonly lastSnapshot: DomSnapshot | null;
}

export interface DefaultBrowserInvariantOptions {
  /** Regexes for console.error messages to ignore. */
  ignoreConsoleErrors?: RegExp[];
  /** Ignore HTTP 5xx responses caused by intentional FaultBus injections. Default `true`. */
  ignoreFaultInjected5xx?: boolean;
  /** Maximum steps a loading spinner may remain visible continuously. Default `5`. */
  maxSpinnerSteps?: number;
  /** Minimum body text length below which a loaded page is treated as blank. Default `1`. */
  minBodyTextLength?: number;
  /**
   * When set (e.g. `1.15`), fails if any visible `<img>` (including inside same-origin
   * iframes) without `object-fit: contain|cover|scale-down` renders with an aspect-ratio
   * distortion greater than this factor.
   */
  maxImageAspectRatioDrift?: number;
}

export interface DomExplorerOptions {
  readonly page: Page;
  readonly startUrl: string;
  readonly name?: string;
  readonly traceTag?: string;
  /** Only follow links matching `startUrl`'s origin. Default `true`. */
  readonly sameOriginOnly?: boolean;
  /** Regexes for control labels that the explorer must never click (e.g. Sign out). */
  readonly denyLabels?: RegExp[];
  /** CSS selectors that the explorer must never interact with. */
  readonly denySelectors?: string[];
  /** Maximum interactive controls considered per state. Default `40`. */
  readonly maxControls?: number;
  /** Input text pool drawn via ChoiceStream when filling text inputs. */
  readonly inputValues?: readonly string[];
  /** Allow browser back navigation as an exploratory action. Default `true`. */
  readonly allowBackNavigation?: boolean;
  /** Allow page reload as an exploratory action. Default `false`. */
  readonly allowReload?: boolean;
  /** Milliseconds to wait for DOM settling after each action. Default `40`. */
  readonly settleMs?: number;
  /** Optional FaultBus configuration for interleaving network faults with UI exploration. */
  readonly faultInjection?: {
    enabled: boolean;
    urlPattern?: string | RegExp;
    allow500?: boolean;
    allowAbort?: boolean;
  };
  /** Customize default browser invariants. */
  readonly invariants?: DefaultBrowserInvariantOptions;
  /** Continuous in-page MutationObserver rules evaluated on every DOM frame (catches 1-frame flashes). */
  readonly domRules?: TransientDomRule[];
  /** Global variable names on `window` that must never be truthy (e.g. dev bypass flags). */
  readonly forbidGlobals?: string[];
  /** Additional domain-specific temporal properties checked alongside defaults. */
  readonly extraProperties?: TemporalProperty<DomExplorerObservation>[];
  /** Additional custom domain actions interleaved with auto-discovered UI actions. */
  readonly extraActions?: (
    env: DomExplorerEnv,
    obs: DomExplorerObservation,
    ctx: RunContext,
  ) => readonly ScheduledAction<DomExplorerEnv>[];
  /** Optional custom extractor (useful for JSDOM unit tests or custom shadow-DOM apps). */
  readonly extractSnapshot?: (page: Page) => Promise<DomSnapshot>;
  /** Optional custom setup hook executed right after navigating to `startUrl`. */
  readonly afterNavigate?: (page: Page, ctx: RunContext) => Promise<void> | void;
  /**
   * Optional fast reset hook used instead of a full `page.goto(startUrl)` on
   * subsequent episodes and shrink attempts (after the initial navigation).
   */
  readonly resetPage?: (page: Page, ctx: RunContext) => Promise<void> | void;
}

export const DEFAULT_DENY_LABELS: readonly RegExp[] = [
  /\b(log\s*out|sign\s*out|logout|signout)\b/i,
  /\bdelete\s+account\b/i,
];

export const DEFAULT_INPUT_VALUES: readonly string[] = [
  'Test Entry',
  '',
  '   ',
  'a@example.com',
  '0',
  '<script>window.__xss=1</script>',
];

const ERROR_BOUNDARY_RE =
  /something went wrong|unexpected application error|unhandled runtime error|application error: a client-side exception/i;

/**
 * Deterministic state hash combining pathname, modal presence, and sorted control
 * identities so `scheduler.ts` novelty weighting steers exploration toward unvisited UI states.
 */
export function computeDomStateHash(snapshot: Pick<DomSnapshot, 'pathname' | 'modalOpen' | 'controls'>): string {
  const controlSig = snapshot.controls
    .slice(0, 20)
    .map((c) => `${c.kind}:${c.label.slice(0, 24)}`)
    .join('|');
  return `${snapshot.pathname}#m=${snapshot.modalOpen ? 1 : 0}#n=${snapshot.controls.length}#${controlSig}`;
}

export function filterInteractiveControls(
  controls: readonly InteractiveControl[],
  options: {
    startOrigin: string;
    sameOriginOnly?: boolean;
    denyLabels?: readonly RegExp[];
    denySelectors?: readonly string[];
    maxControls?: number;
  },
): InteractiveControl[] {
  const sameOriginOnly = options.sameOriginOnly ?? true;
  const denyLabels = options.denyLabels ?? DEFAULT_DENY_LABELS;
  const denySelectors = options.denySelectors ?? [];
  const maxControls = options.maxControls ?? 40;

  const filtered = controls.filter((control) => {
    if (denyLabels.some((re) => re.test(control.label))) {
      return false;
    }
    if (denySelectors.some((sel) => control.selector.includes(sel))) {
      return false;
    }
    if (control.kind === 'link' && control.href && sameOriginOnly) {
      if (/^(mailto:|tel:|javascript:)/i.test(control.href)) return false;
      try {
        const resolved = new URL(control.href, options.startOrigin);
        if (resolved.origin !== options.startOrigin) return false;
      } catch {
        return false;
      }
    }
    return true;
  });

  // Sort deterministically so replay choice indices stay aligned across runs.
  filtered.sort((a, b) => {
    const keyA = `${a.kind}:${a.selector}:${a.label}`;
    const keyB = `${b.kind}:${b.selector}:${b.label}`;
    return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
  });

  return filtered.slice(0, maxControls);
}

/**
 * Built-in Bombadil-style browser invariants enabled by default in `createDomExplorerSpec`.
 */
export function createDefaultBrowserInvariants(
  options: DefaultBrowserInvariantOptions = {},
): TemporalProperty<DomExplorerObservation>[] {
  const ignoreConsole = options.ignoreConsoleErrors ?? [];
  const ignoreFault5xx = options.ignoreFaultInjected5xx ?? true;
  const maxSpinnerSteps = options.maxSpinnerSteps ?? 5;
  const minBodyTextLength = options.minBodyTextLength ?? 1;

  return [
    always<DomExplorerObservation>('no-uncaught-page-errors', (obs) =>
      obs.pageErrors.length === 0
        ? true
        : {
            ok: false,
            reason: 'uncaught-page-error',
            context: { count: obs.pageErrors.length, first: obs.pageErrors[0].slice(0, 80) },
          },
    ),
    always<DomExplorerObservation>('no-console-errors', (obs) => {
      const relevant = obs.consoleErrors.filter(
        (msg) => !ignoreConsole.some((re) => re.test(msg)),
      );
      return relevant.length === 0
        ? true
        : {
            ok: false,
            reason: 'console-error',
            context: { count: relevant.length, first: relevant[0].slice(0, 80) },
          };
    }),
    always<DomExplorerObservation>('no-unexpected-http-5xx', (obs) => {
      if (ignoreFault5xx && obs.http5xx.length <= obs.faultInjectedCount) {
        return true;
      }
      return obs.http5xx.length === 0
        ? true
        : {
            ok: false,
            reason: 'unexpected-http-5xx',
            context: { status: obs.http5xx[0].status, count: obs.http5xx.length },
          };
    }),
    always<DomExplorerObservation>('no-blank-or-crashed-screen', (obs) => {
      if (obs.hasErrorBoundary) {
        return { ok: false, reason: 'react-error-boundary', context: { path: obs.pathname } };
      }
      if (obs.bodyTextLength < minBodyTextLength && obs.controls.length === 0) {
        return { ok: false, reason: 'blank-screen', context: { path: obs.pathname } };
      }
      return true;
    }),
    when<DomExplorerObservation>('spinner-visible', (obs) => obs.hasSpinner).thenEventually(
      'spinner-clears',
      (obs) => !obs.hasSpinner,
      { withinSteps: maxSpinnerSteps, reason: 'stuck-loading-spinner' },
    ),
    always<DomExplorerObservation>('no-transient-dom-violations', (obs) =>
      obs.transientViolations.length === 0
        ? true
        : {
            ok: false,
            reason: obs.transientViolations[0].reason,
            context: {
              rule: obs.transientViolations[0].rule,
              count: obs.transientViolations.length,
            },
          },
    ),
    ...(options.maxImageAspectRatioDrift
      ? [
          always<DomExplorerObservation>('no-distorted-images', (obs) => {
            const threshold = options.maxImageAspectRatioDrift!;
            const offender = (obs.distortedImages ?? []).find((img) => img.distortionRatio > threshold);
            if (!offender) return true;
            return {
              ok: false,
              reason: 'distorted-image-aspect-ratio',
              context: {
                distortion: offender.distortionRatio,
                naturalRatio: offender.naturalRatio,
                renderedRatio: offender.renderedRatio,
                inIframe: offender.inIframe,
              },
            };
          }),
        ]
      : []),
  ];
}

/**
 * Extracts visible, enabled interactive controls and health telemetry from a live Playwright Page.
 */
export async function extractDomSnapshot(page: Page): Promise<DomSnapshot> {
  return page.evaluate((errorReSource) => {
    const errorRe = new RegExp(errorReSource, 'i');
    const isVisible = (el: Element): boolean => {
      const html = el as HTMLElement;
      const style = window.getComputedStyle(html);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
      const rect = html.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const isOccluded = (el: Element): boolean => {
      if (typeof document.elementFromPoint !== 'function') return false;
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      if (cx < 0 || cy < 0 || cx >= window.innerWidth || cy >= window.innerHeight) {
        return false;
      }
      const hit = document.elementFromPoint(cx, cy);
      if (!hit) return false;
      return hit !== el && !el.contains(hit) && !hit.contains(el);
    };

    const isDisabled = (el: Element): boolean =>
      el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';

    const escapeAttr = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

    const openDialogs = Array.from(document.querySelectorAll('dialog[open]')).filter(isVisible);
    const openAriaModals =
      openDialogs.length === 0
        ? Array.from(document.querySelectorAll('[aria-modal="true"], [role="dialog"]')).filter(
            (el) =>
              isVisible(el) &&
              el.querySelector('button, a[href], input, textarea, select, [role="button"]') !== null,
          )
        : [];
    const activeModalRoot: ParentNode =
      openDialogs.length > 0
        ? openDialogs[openDialogs.length - 1]
        : openAriaModals.length > 0
          ? openAriaModals[openAriaModals.length - 1]
          : document;
    const modalPrefix = openDialogs.length > 0 ? 'dialog[open] ' : '';

    const isUnique = (selector: string): boolean => {
      try {
        return document.querySelectorAll(selector).length === 1;
      } catch {
        return false;
      }
    };

    const buildSelector = (el: Element): string => {
      const tag = el.tagName.toLowerCase();
      const testId = el.getAttribute('data-testid');
      const ariaLabel = el.getAttribute('aria-label');
      const name = el.getAttribute('name');

      if (el.id && isUnique(`#${CSS.escape(el.id)}`)) {
        return `#${CSS.escape(el.id)}`;
      }
      if (testId) {
        const direct = `${modalPrefix}[data-testid="${escapeAttr(testId)}"]`;
        if (isUnique(direct)) return direct;
        if (ariaLabel) {
          const combined = `${modalPrefix}[data-testid="${escapeAttr(testId)}"][aria-label="${escapeAttr(ariaLabel)}"]`;
          if (isUnique(combined)) return combined;
        }
      }
      if (ariaLabel) {
        const byAria = `${modalPrefix}${tag}[aria-label="${escapeAttr(ariaLabel)}"]`;
        if (isUnique(byAria)) return byAria;
      }
      if (name) {
        const byName = `${modalPrefix}${tag}[name="${escapeAttr(name)}"]`;
        if (isUnique(byName)) return byName;
      }

      // Fallback stable CSS path walking up until unique (anchoring at unique id or data-testid)
      const parts: string[] = [];
      let curr: Element | null = el;
      let depth = 0;
      while (curr && curr !== document.body && curr !== activeModalRoot && depth < 30) {
        depth += 1;
        const currTag = curr.tagName.toLowerCase();
        if (curr.id && isUnique(`#${CSS.escape(curr.id)}`)) {
          parts.unshift(`#${CSS.escape(curr.id)}`);
          break;
        }
        const currTestId = curr.getAttribute('data-testid');
        if (currTestId && isUnique(`[data-testid="${escapeAttr(currTestId)}"]`)) {
          parts.unshift(`[data-testid="${escapeAttr(currTestId)}"]`);
          break;
        }
        const parentEl: Element | null = curr.parentElement;
        if (!parentEl) break;
        const siblings = Array.from(parentEl.children).filter(
          (child: Element) => child.tagName === curr!.tagName,
        );
        const index = siblings.indexOf(curr) + 1;
        parts.unshift(siblings.length > 1 ? `${currTag}:nth-of-type(${index})` : currTag);
        const candidate = modalPrefix ? `${modalPrefix}${parts.join(' > ')}` : parts.join(' > ');
        if (isUnique(candidate)) {
          return candidate;
        }
        curr = parentEl;
      }
      const path = parts.join(' > ') || tag;
      const qualified = modalPrefix && !path.startsWith('#') ? `${modalPrefix}${path}` : path;
      return isUnique(qualified) ? qualified : '';
    };

    const getLabel = (el: Element): string => {
      const aria = el.getAttribute('aria-label')?.trim();
      if (aria) return aria;
      const placeholder = el.getAttribute('placeholder')?.trim();
      if (placeholder) return placeholder;
      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (text) return text.slice(0, 60);
      return el.getAttribute('data-testid') || el.id || el.tagName.toLowerCase();
    };

    const candidates = activeModalRoot.querySelectorAll(
      'button, a[href], input, textarea, select, [role="button"], [role="tab"], [role="link"], [role="checkbox"], [role="switch"]',
    );

    const seenSelectors = new Set<string>();
    const controls: InteractiveControl[] = [];

    for (const el of Array.from(candidates)) {
      if (!isVisible(el) || isDisabled(el) || isOccluded(el)) continue;
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role');
      const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : undefined;
      if (inputType === 'hidden' || inputType === 'file') continue;

      let kind: InteractiveControlKind = 'button';
      if (tag === 'a' || role === 'link') {
        kind = 'link';
      } else if (tag === 'textarea') {
        kind = 'textarea';
      } else if (tag === 'select') {
        kind = 'select';
      } else if (
        inputType === 'checkbox' ||
        inputType === 'radio' ||
        role === 'checkbox' ||
        role === 'switch'
      ) {
        kind = 'checkbox';
      } else if (tag === 'input' && inputType !== 'submit' && inputType !== 'button') {
        kind = 'input';
      }

      const selector = buildSelector(el);
      if (!selector || seenSelectors.has(selector)) continue;
      seenSelectors.add(selector);

      const options =
        kind === 'select'
          ? Array.from((el as HTMLSelectElement).options)
              .filter((o) => !o.disabled)
              .map((o) => o.value)
          : undefined;

      controls.push({
        id: selector,
        kind,
        selector,
        label: getLabel(el),
        href: tag === 'a' ? el.getAttribute('href') ?? undefined : undefined,
        inputType,
        options,
        checked:
          kind === 'checkbox'
            ? Boolean((el as HTMLInputElement).checked || el.getAttribute('aria-checked') === 'true')
            : undefined,
      });
    }

    const bodyText = (document.body?.innerText ?? document.body?.textContent ?? '').trim();
    const modalOpen = Boolean(
      document.querySelector('[role="dialog"], [aria-modal="true"], dialog[open]'),
    );
    const hasSpinner = Array.from(
      activeModalRoot.querySelectorAll('[role="progressbar"], [aria-busy="true"], [data-testid*="spinner"]'),
    ).some((el) => isVisible(el) && !isOccluded(el));

    const distortedImages: DistortedImageInfo[] = [];
    const scanDocImages = (doc: Document, inIframe: boolean) => {
      if (typeof doc.querySelectorAll !== 'function') return;
      const win = doc.defaultView || window;
      for (const node of Array.from(doc.querySelectorAll('img'))) {
        const img = node as HTMLImageElement;
        if (!img.complete || img.naturalWidth < 8 || img.naturalHeight < 8) continue;
        const style = win.getComputedStyle(img);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
        const fit = (style.objectFit || '').toLowerCase();
        if (fit === 'contain' || fit === 'cover' || fit === 'scale-down') continue;
        const rect = img.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8) continue;
        const naturalRatio = img.naturalWidth / img.naturalHeight;
        const renderedRatio = rect.width / rect.height;
        const distortionRatio = Math.max(renderedRatio / naturalRatio, naturalRatio / renderedRatio);
        if (distortionRatio > 1.08) {
          distortedImages.push({
            src: (img.currentSrc || img.src || '').slice(0, 120),
            alt: img.alt || undefined,
            naturalRatio: Number(naturalRatio.toFixed(3)),
            renderedRatio: Number(renderedRatio.toFixed(3)),
            distortionRatio: Number(distortionRatio.toFixed(3)),
            inIframe,
          });
        }
      }
    };
    scanDocImages(document, false);
    if (typeof document.querySelectorAll === 'function') {
      for (const frame of Array.from(document.querySelectorAll('iframe'))) {
        try {
          const frameDoc = (frame as HTMLIFrameElement).contentDocument;
          if (frameDoc) scanDocImages(frameDoc, true);
        } catch {
          // Cross-origin iframe; ignore.
        }
      }
    }

    return {
      url: window.location.href,
      pathname: window.location.pathname,
      title: document.title,
      bodyTextLength: bodyText.length,
      hasErrorBoundary: errorRe.test(bodyText),
      hasSpinner,
      modalOpen,
      controls,
      distortedImages,
    };
  }, ERROR_BOUNDARY_RE.source);
}

async function settlePage(page: Page, settleMs: number): Promise<void> {
  if (settleMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, settleMs));
  }
  if (typeof page.evaluate === 'function') {
    await page
      .evaluate(
        () =>
          new Promise<void>((resolve) => {
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            } else {
              resolve();
            }
          }),
      )
      .catch(() => undefined);
  }
}

/**
 * Builds an autonomous Bombadil-style Playwright DOM Explorer spec plugged directly
 * into Stage 1–3 (`ChoiceStream`, `Shrinker`, `TemporalMonitor`, and `FaultBus`).
 */
export function createDomExplorerSpec(
  options: DomExplorerOptions,
): StatefulSpec<DomExplorerEnv, DomExplorerObservation> {
  const startOrigin = new URL(options.startUrl).origin;
  const inputValues = options.inputValues ?? DEFAULT_INPUT_VALUES;
  const allowBackNavigation = options.allowBackNavigation ?? true;
  const allowReload = options.allowReload ?? false;
  const settleMs = options.settleMs ?? 40;
  const extract = options.extractSnapshot ?? extractDomSnapshot;

  const defaultProps = createDefaultBrowserInvariants(options.invariants);
  const allProperties = [...defaultProps, ...(options.extraProperties ?? [])];

  // Track per-episode cleanup handles so teardown always detaches listeners cleanly.
  const cleanups = new WeakMap<DomExplorerEnv, () => Promise<void>>();
  let hasNavigatedOnce = false;

  return {
    name: options.name ?? 'dom-explorer',
    traceTag: options.traceTag ?? 'DOM-EXPLORER',
    setup: async (ctx) => {
      const faultBus = new FaultBus({ rng: ctx.choices.asRng() });
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      const http5xx: Array<{ url: string; status: number }> = [];
      const transientViolations: TransientDomViolation[] = [];

      const onPageError = (err: Error) => {
        pageErrors.push(err?.message || String(err));
      };
      const onConsole = (msg: ConsoleMessage) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      };
      const onResponse = (res: PlaywrightResponse) => {
        if (res.status() >= 500) {
          http5xx.push({ url: res.url(), status: res.status() });
        }
      };

      const page = options.page;
      if (typeof page.on === 'function') {
        page.on('pageerror', onPageError);
        page.on('console', onConsole);
        page.on('response', onResponse);
      }

      let mutationGuard: PageInvariantGuard | null = null;
      if ((options.domRules?.length ?? 0) > 0 || (options.forbidGlobals?.length ?? 0) > 0) {
        mutationGuard = await attachPageInvariants(page, {
          domRules: options.domRules,
          forbidGlobals: options.forbidGlobals,
        });
      }

      let attachment: PlaywrightFaultAttachment | null = null;
      if (options.faultInjection?.enabled) {
        attachment = await attachFaultBus(page, faultBus, {
          urlPattern: options.faultInjection.urlPattern ?? '**/api/**',
          defaultCorsHeaders: true,
        });
      }

      if (hasNavigatedOnce && options.resetPage) {
        await options.resetPage(page, ctx);
      } else {
        await page.goto(options.startUrl, { waitUntil: 'domcontentloaded' });
        hasNavigatedOnce = true;
        if (options.afterNavigate) {
          await options.afterNavigate(page, ctx);
        }
      }
      await settlePage(page, settleMs);

      const env: DomExplorerEnv = {
        page,
        faultBus,
        startOrigin,
        pageErrors,
        consoleErrors,
        http5xx,
        transientViolations,
        lastSnapshot: null,
      };

      const mutationGuardsByEnv = (cleanups as unknown as { guards?: WeakMap<DomExplorerEnv, PageInvariantGuard> });
      if (mutationGuard) {
        if (!mutationGuardsByEnv.guards) mutationGuardsByEnv.guards = new WeakMap();
        mutationGuardsByEnv.guards.set(env, mutationGuard);
      }

      cleanups.set(env, async () => {
        if (typeof page.off === 'function') {
          page.off('pageerror', onPageError);
          page.off('console', onConsole);
          page.off('response', onResponse);
        }
        await mutationGuard?.dispose();
        await attachment?.dispose();
        await faultBus.dispose();
      });

      return env;
    },
    teardown: async (env) => {
      const cleanup = cleanups.get(env);
      if (cleanup) {
        cleanups.delete(env);
        await cleanup();
      }
    },
    observe: async (env): Promise<DomExplorerObservation> => {
      const guard = (cleanups as unknown as { guards?: WeakMap<DomExplorerEnv, PageInvariantGuard> })
        .guards?.get(env);
      if (guard) {
        const drained = await guard.drainTransientDomViolations();
        if (drained.length > 0) {
          env.transientViolations.push(...drained);
        }
      }

      const raw = await extract(env.page);
      const controls = filterInteractiveControls(raw.controls, {
        startOrigin: env.startOrigin,
        sameOriginOnly: options.sameOriginOnly,
        denyLabels: options.denyLabels,
        denySelectors: options.denySelectors,
        maxControls: options.maxControls,
      });
      const snapshot: DomSnapshot = { ...raw, controls };
      (env as { lastSnapshot: DomSnapshot | null }).lastSnapshot = snapshot;

      const faultInjectedCount = env.faultBus
        .getEvents()
        .filter((e) => e.kind === 'responded' && (e.status ?? 0) >= 500).length;

      return {
        ...snapshot,
        pageErrors: [...env.pageErrors],
        consoleErrors: [...env.consoleErrors],
        http5xx: [...env.http5xx],
        transientViolations: [...env.transientViolations],
        faultInjectedCount,
        stateHash: computeDomStateHash(snapshot),
      };
    },
    stateHash: (obs) => obs.stateHash,
    properties: allProperties,
    actions: (env, obs, ctx) => {
      const actions: ScheduledAction<DomExplorerEnv>[] = [];

      // 1. Auto-discovered interactive DOM controls
      for (const control of obs.controls) {
        if (control.kind === 'button' || control.kind === 'link') {
          actions.push({
            name: `click:${control.label.slice(0, 32)}`,
            actor: 'browser',
            weight: 3,
            run: async (e) => {
              await e.page.locator(control.selector).first().click({ timeout: 3_000 });
              await settlePage(e.page, settleMs);
              return { selector: control.selector, label: control.label.slice(0, 32) };
            },
          });
        } else if (control.kind === 'checkbox') {
          actions.push({
            name: `toggle:${control.label.slice(0, 32)}`,
            actor: 'browser',
            weight: 2,
            run: async (e) => {
              await e.page.locator(control.selector).first().click({ timeout: 3_000 });
              await settlePage(e.page, settleMs);
              return { selector: control.selector };
            },
          });
        } else if (control.kind === 'input' || control.kind === 'textarea') {
          actions.push({
            name: `fill:${control.label.slice(0, 32)}`,
            actor: 'browser',
            weight: 2,
            run: async (e, choices: ChoiceStream) => {
              const value = choices.pick(inputValues);
              await e.page.locator(control.selector).first().fill(value, { timeout: 3_000 });
              await settlePage(e.page, settleMs);
              return { selector: control.selector, valueLen: value.length };
            },
          });
        } else if (control.kind === 'select' && control.options && control.options.length > 0) {
          actions.push({
            name: `select:${control.label.slice(0, 32)}`,
            actor: 'browser',
            weight: 2,
            run: async (e, choices: ChoiceStream) => {
              const value = choices.pick(control.options!);
              await e.page.locator(control.selector).first().selectOption(value, { timeout: 3_000 });
              await settlePage(e.page, settleMs);
              return { selector: control.selector, value };
            },
          });
        }
      }

      // 2. Navigation exploration actions
      if (allowBackNavigation && obs.url !== options.startUrl) {
        actions.push({
          name: 'navigate-back',
          actor: 'browser',
          weight: 1,
          run: async (e) => {
            await e.page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
            await settlePage(e.page, settleMs);
            return { url: e.page.url() };
          },
        });
      }

      if (allowReload) {
        actions.push({
          name: 'reload-page',
          actor: 'browser',
          weight: 1,
          run: async (e) => {
            await e.page.reload({ waitUntil: 'domcontentloaded' });
            await settlePage(e.page, settleMs);
            return { reloaded: true };
          },
        });
      }

      // 3. Optional FaultBus chaos actions unified with DOM exploration!
      if (options.faultInjection?.enabled) {
        if (options.faultInjection.allow500 !== false) {
          actions.push({
            name: 'arm-next-api-500',
            actor: 'fault-bus',
            weight: 1,
            run: (e) => {
              e.faultBus.addRule({
                url: options.faultInjection?.urlPattern ?? '**/api/**',
                maxHits: 1,
                action: {
                  type: 'respond',
                  response: { status: 500, contentType: 'application/json', body: { error: 'Injected 500' } },
                },
              });
              return { fault: '500' };
            },
          });
        }
        if (options.faultInjection.allowAbort !== false) {
          actions.push({
            name: 'arm-next-api-abort',
            actor: 'fault-bus',
            weight: 1,
            run: (e) => {
              e.faultBus.addRule({
                url: options.faultInjection?.urlPattern ?? '**/api/**',
                maxHits: 1,
                action: { type: 'abort' },
              });
              return { fault: 'abort' };
            },
          });
        }
      }

      // 4. Optional user-supplied domain actions
      if (options.extraActions) {
        actions.push(...options.extraActions(env, obs, ctx));
      }

      return actions;
    },
  };
}

/**
 * Zero-config 1-line entrypoint: autonomously explores a live web app,
 * checks default browser invariants, and shrinks any discovered violation.
 */
export async function explorePage(
  options: DomExplorerOptions & RunPropertyOptions & { throwOnFailure?: boolean },
): Promise<PropertyRunResult<DomExplorerObservation>> {
  const spec = createDomExplorerSpec(options);
  const runOpts: RunPropertyOptions = {
    runs: options.runs ?? 5,
    maxSteps: options.maxSteps ?? 25,
    seed: options.seed ?? 42,
    shrink: options.shrink ?? true,
    maxShrinkAttempts: options.maxShrinkAttempts ?? 12,
    sameFailureOnly: options.sameFailureOnly ?? true,
    replayChoices: options.replayChoices,
    noveltyGuidance: options.noveltyGuidance ?? true,
  };

  if (options.throwOnFailure) {
    return checkProperty(spec, runOpts);
  }
  return runProperty(spec, runOpts);
}
