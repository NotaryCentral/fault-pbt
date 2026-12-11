import type { Page } from '@playwright/test';
import {
  computeDomStateHash,
  createDefaultBrowserInvariants,
  createDomExplorerSpec,
  explorePage,
  extractDomSnapshot,
  filterInteractiveControls,
  runProperty,
  type DomSnapshot,
  type InteractiveControl,
} from './index';

/**
 * Lightweight in-memory Page simulator for testing DomExplorer's autonomous
 * exploration, guardrails, novelty guidance, and automatic shrinking in Jest (< 200ms).
 */
function createSimulatedAppPage(options: { crashOnSecretSequence?: boolean } = {}) {
  const listeners: Record<string, Set<(...args: any[]) => void>> = {
    pageerror: new Set(),
    console: new Set(),
    response: new Set(),
  };

  let screen: 'home' | 'settings' | 'danger' | 'crashed' = 'home';
  let inputText = '';
  let modalOpen = false;
  let spinner = false;
  let signedOut = false;
  let leftOrigin = false;
  const history: Array<'home' | 'settings' | 'danger'> = [];

  const emit = (event: string, payload: any) => {
    for (const fn of listeners[event] ?? []) fn(payload);
  };

  const page = {
    on: (event: string, fn: (...args: any[]) => void) => {
      listeners[event]?.add(fn);
    },
    off: (event: string, fn: (...args: any[]) => void) => {
      listeners[event]?.delete(fn);
    },
    url: () => `http://app.local/${screen}`,
    goto: async () => {
      screen = 'home';
      inputText = '';
      modalOpen = false;
      spinner = false;
      history.length = 0;
    },
    goBack: async () => {
      const prev = history.pop();
      if (prev) screen = prev;
    },
    reload: async () => undefined,
    evaluate: async () => undefined,
    locator: (selector: string) => ({
      first: () => ({
        click: async () => {
          if (selector === '[data-testid="logout"]') {
            signedOut = true;
          } else if (selector === '[data-testid="external-link"]') {
            leftOrigin = true;
          } else if (selector === '[data-testid="go-settings"]') {
            history.push(screen as any);
            screen = 'settings';
          } else if (selector === '[data-testid="open-modal"]') {
            modalOpen = true;
          } else if (selector === '[data-testid="close-modal"]') {
            modalOpen = false;
          } else if (selector === '[data-testid="trigger-crash"]') {
            if (options.crashOnSecretSequence && screen === 'settings' && modalOpen) {
              screen = 'crashed';
              emit('pageerror', new Error('Cannot read properties of undefined (reading id)'));
            }
          }
        },
        fill: async (value: string) => {
          if (selector === '[data-testid="search-input"]') {
            inputText = value;
          }
        },
        selectOption: async () => undefined,
      }),
    }),
  };

  const extractSnapshot = async (): Promise<DomSnapshot> => {
    const controls: InteractiveControl[] = [];
    if (screen === 'home') {
      controls.push(
        { id: '1', kind: 'button', selector: '[data-testid="go-settings"]', label: 'Settings' },
        { id: '2', kind: 'input', selector: '[data-testid="search-input"]', label: 'Search' },
        { id: '3', kind: 'button', selector: '[data-testid="logout"]', label: 'Sign out' },
        {
          id: '4',
          kind: 'link',
          selector: '[data-testid="external-link"]',
          label: 'External Docs',
          href: 'https://evil.example.org/phish',
        },
      );
    } else if (screen === 'settings') {
      controls.push({
        id: '5',
        kind: 'button',
        selector: '[data-testid="open-modal"]',
        label: 'Open Advanced Modal',
      });
      if (modalOpen) {
        controls.push(
          { id: '6', kind: 'button', selector: '[data-testid="close-modal"]', label: 'Close' },
          {
            id: '7',
            kind: 'button',
            selector: '[data-testid="trigger-crash"]',
            label: 'Apply Config',
          },
        );
      }
    }

    return {
      url: `http://app.local/${screen}`,
      pathname: `/${screen}`,
      title: `App - ${screen}`,
      bodyTextLength: screen === 'crashed' ? 0 : 42 + inputText.length,
      hasErrorBoundary: screen === 'crashed',
      hasSpinner: spinner,
      modalOpen,
      controls,
    };
  };

  return {
    page: page as unknown as Page,
    extractSnapshot,
    getState: () => ({ signedOut, leftOrigin, screen }),
  };
}

describe('Stage 4: DomExplorer (Bombadil-style autonomous UI explorer)', () => {
  it('filters out logout buttons, denied selectors, and cross-origin links deterministically', () => {
    const controls: InteractiveControl[] = [
      { id: '1', kind: 'button', selector: '#save', label: 'Save Changes' },
      { id: '2', kind: 'button', selector: '#out', label: 'Sign out' },
      { id: '3', kind: 'button', selector: '[data-testid="danger"]', label: 'Reset' },
      {
        id: '4',
        kind: 'link',
        selector: '#ext',
        label: 'Google',
        href: 'https://google.com',
      },
      {
        id: '5',
        kind: 'link',
        selector: '#int',
        label: 'Billing',
        href: '/settings/billing',
      },
    ];

    const kept = filterInteractiveControls(controls, {
      startOrigin: 'http://app.local',
      sameOriginOnly: true,
      denySelectors: ['danger'],
    });

    expect(kept.map((c) => c.label)).toEqual(['Save Changes', 'Billing']);
  });

  it('computes distinct state hashes across pathnames, modals, and controls', () => {
    const h1 = computeDomStateHash({ pathname: '/home', modalOpen: false, controls: [] });
    const h2 = computeDomStateHash({ pathname: '/home', modalOpen: true, controls: [] });
    const h3 = computeDomStateHash({ pathname: '/settings', modalOpen: false, controls: [] });
    expect(new Set([h1, h2, h3]).size).toBe(3);
  });

  it('explores a healthy app cleanly without ever clicking logout or external links', async () => {
    const sim = createSimulatedAppPage({ crashOnSecretSequence: false });

    const result = await explorePage({
      page: sim.page,
      startUrl: 'http://app.local/home',
      extractSnapshot: sim.extractSnapshot,
      settleMs: 0,
      runs: 10,
      maxSteps: 12,
      seed: 77,
    });

    expect(result.ok).toBe(true);
    expect(result.uniqueStatesVisited).toBeGreaterThanOrEqual(3);
    expect(sim.getState().signedOut).toBe(false);
    expect(sim.getState().leftOrigin).toBe(false);
  });

  it('autonomously discovers a hidden 3-click crash (Settings -> Open Modal -> Apply Config) and shrinks it to 3 steps', async () => {
    const sim = createSimulatedAppPage({ crashOnSecretSequence: true });

    const result = await explorePage({
      page: sim.page,
      startUrl: 'http://app.local/home',
      extractSnapshot: sim.extractSnapshot,
      settleMs: 0,
      runs: 25,
      maxSteps: 18,
      seed: 123,
      shrink: true,
      maxShrinkAttempts: 80,
    });

    expect(result.ok).toBe(false);
    expect(result.causalSummary).toContain('reason=uncaught-page-error');
    expect(result.shrunkEpisode).toBeDefined();
    expect(result.shrunkEpisode!.steps.map((s) => s.action)).toEqual([
      'click:Settings',
      'click:Open Advanced Modal',
      'click:Apply Config',
    ]);

    // Replay the shrunk choice stream deterministically in 1 run
    const replayed = await runProperty(
      createDomExplorerSpec({
        page: sim.page,
        startUrl: 'http://app.local/home',
        extractSnapshot: sim.extractSnapshot,
        settleMs: 0,
      }),
      { replayChoices: result.shrink!.shrunkChoices },
    );
    expect(replayed.ok).toBe(false);
    expect(replayed.originalEpisode!.steps.map((s) => s.action)).toEqual([
      'click:Settings',
      'click:Open Advanced Modal',
      'click:Apply Config',
    ]);
  });

  it('default browser invariants catch console errors, unexpected 5xxs, and error boundaries', () => {
    const invariants = createDefaultBrowserInvariants({
      ignoreConsoleErrors: [/harmless warning/i],
    });
    const base = {
      url: 'http://app.local/home',
      pathname: '/home',
      title: 'Home',
      bodyTextLength: 100,
      hasErrorBoundary: false,
      hasSpinner: false,
      modalOpen: false,
      controls: [],
      pageErrors: [],
      consoleErrors: ['Harmless warning ignored'],
      http5xx: [],
      transientViolations: [],
      faultInjectedCount: 0,
      stateHash: 'h',
    };

    const noConsoleErr = invariants.find((p) => p.name === 'no-console-errors')!;
    const no5xx = invariants.find((p) => p.name === 'no-unexpected-http-5xx')!;

    expect(noConsoleErr.kind === 'always' && noConsoleErr.predicate(base)).toBe(true);
    expect(
      noConsoleErr.kind === 'always' &&
        noConsoleErr.predicate({ ...base, consoleErrors: ['Fatal TypeError'] }),
    ).toEqual(expect.objectContaining({ ok: false, reason: 'console-error' }));

    // Fault-injected 500 is ignored when count <= faultInjectedCount
    expect(
      no5xx.kind === 'always' &&
        no5xx.predicate({
          ...base,
          http5xx: [{ url: 'http://app.local/api/x', status: 500 }],
          faultInjectedCount: 1,
        }),
    ).toBe(true);

    // Unexpected 500 fails immediately
    expect(
      no5xx.kind === 'always' &&
        no5xx.predicate({
          ...base,
          http5xx: [{ url: 'http://app.local/api/x', status: 500 }],
          faultInjectedCount: 0,
        }),
    ).toEqual(expect.objectContaining({ ok: false, reason: 'unexpected-http-5xx' }));
  });

  it('uses resetPage instead of reloading startUrl on subsequent episodes', async () => {
    const sim = createSimulatedAppPage({ crashOnSecretSequence: false });
    let gotoCount = 0;
    let resetCount = 0;
    const origGoto = sim.page.goto;
    (sim.page as any).goto = async (url?: string) => {
      gotoCount += 1;
      await origGoto(url ?? 'http://app.local/home');
    };

    const result = await explorePage({
      page: sim.page,
      startUrl: 'http://app.local/home',
      extractSnapshot: sim.extractSnapshot,
      settleMs: 0,
      runs: 4,
      maxSteps: 4,
      seed: 11,
      resetPage: async () => {
        resetCount += 1;
        await origGoto('http://app.local/home');
      },
    });

    expect(result.ok).toBe(true);
    expect(gotoCount).toBe(1);
    expect(resetCount).toBe(3);
  });

  it('extractDomSnapshot scopes to dialog[open], disambiguates duplicate data-testid, and skips occluded elements', async () => {
    type FakeEl = {
      tagName: string;
      id: string;
      attrs: Record<string, string>;
      textContent: string;
      rect: { left: number; top: number; width: number; height: number };
      children: FakeEl[];
      parentElement: FakeEl | null;
      getAttribute(k: string): string | null;
      hasAttribute(k: string): boolean;
      getBoundingClientRect(): { left: number; top: number; width: number; height: number };
      contains(other: FakeEl): boolean;
      querySelectorAll(sel: string): FakeEl[];
      querySelector(sel: string): FakeEl | null;
    };

    const makeEl = (
      tagName: string,
      attrs: Record<string, string>,
      textContent: string,
      rect = { left: 10, top: 10, width: 100, height: 40 },
    ): FakeEl => {
      const el: FakeEl = {
        tagName: tagName.toUpperCase(),
        id: attrs.id ?? '',
        attrs,
        textContent,
        rect,
        children: [],
        parentElement: null,
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        hasAttribute: (k) => k in attrs,
        getBoundingClientRect: () => rect,
        contains: (other) => {
          if (other === el) return true;
          return el.children.some((c) => c.contains(other));
        },
        querySelectorAll: () => [],
        querySelector: () => null,
      };
      return el;
    };

    const bgBtn = makeEl('button', { 'data-testid': 'button', 'aria-label': 'Background Action' }, 'Bg');
    const dialogClose = makeEl(
      'button',
      { 'data-testid': 'button', 'aria-label': 'Close modal' },
      'Close',
      { left: 20, top: 20, width: 80, height: 30 },
    );
    const dialogRefresh = makeEl(
      'button',
      { 'data-testid': 'button', 'aria-label': 'Refresh images' },
      'Refresh',
      { left: 20, top: 60, width: 80, height: 30 },
    );
    const occludedBtn = makeEl(
      'button',
      { 'data-testid': 'occluded-btn', 'aria-label': 'Covered' },
      'Covered',
      { left: 20, top: 120, width: 80, height: 30 },
    );
    const overlayCover = makeEl('div', {}, 'Overlay', { left: 20, top: 120, width: 80, height: 30 });
    const dialog = makeEl('dialog', { open: '' }, 'Close Refresh');
    dialog.children = [dialogClose, dialogRefresh, occludedBtn];
    dialogClose.parentElement = dialog;
    dialogRefresh.parentElement = dialog;
    occludedBtn.parentElement = dialog;

    dialog.querySelectorAll = (sel: string) => {
      if (sel.includes('button')) return [dialogClose, dialogRefresh, occludedBtn];
      return [];
    };

    const allEls = [bgBtn, dialog, dialogClose, dialogRefresh, occludedBtn, overlayCover];

    const fakeDocument = {
      title: 'Test App',
      body: { innerText: 'Close Refresh', textContent: 'Close Refresh' },
      querySelector: (sel: string) => (sel.includes('dialog[open]') ? dialog : null),
      querySelectorAll: (sel: string) => {
        if (sel === 'dialog[open]') return [dialog];
        if (sel === 'dialog[open] [data-testid="button"]') return [dialogClose, dialogRefresh];
        if (sel === 'dialog[open] [data-testid="button"][aria-label="Close modal"]') return [dialogClose];
        if (sel === 'dialog[open] [data-testid="button"][aria-label="Refresh images"]') return [dialogRefresh];
        if (sel === 'dialog[open] [data-testid="occluded-btn"]') return [occludedBtn];
        if (sel === '[data-testid="button"]') return [bgBtn, dialogClose, dialogRefresh];
        return allEls.filter(() => false);
      },
      elementFromPoint: (x: number, y: number) => {
        if (y >= 120) return overlayCover;
        if (y >= 60) return dialogRefresh;
        return dialogClose;
      },
    };

    const prevWindow = (global as any).window;
    const prevDocument = (global as any).document;
    (global as any).window = {
      innerWidth: 1024,
      innerHeight: 768,
      location: { href: 'http://app.local/room', pathname: '/room' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    };
    (global as any).document = fakeDocument;

    try {
      const fakePage = {
        evaluate: async <T, A>(fn: (arg: A) => T, arg: A) => fn(arg),
      } as unknown as Page;

      const snapshot = await extractDomSnapshot(fakePage);
      expect(snapshot.modalOpen).toBe(true);
      // Background button is excluded by dialog[open] scoping; occluded button is excluded by elementFromPoint.
      // Both duplicate data-testid="button" controls inside the dialog get unique disambiguated selectors!
      expect(snapshot.controls.map((c) => c.label)).toEqual(['Close modal', 'Refresh images']);
      expect(snapshot.controls.map((c) => c.selector)).toEqual([
        'dialog[open] [data-testid="button"][aria-label="Close modal"]',
        'dialog[open] [data-testid="button"][aria-label="Refresh images"]',
      ]);
    } finally {
      (global as any).window = prevWindow;
      (global as any).document = prevDocument;
    }
  });
});
