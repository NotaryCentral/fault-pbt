import type {
  FaultAction,
  FaultDecision,
  FaultEvent,
  FaultEventKind,
  FaultRule,
  FaultTransport,
  HeldExchange,
  HttpMethod,
  RequestPredicate,
  RequestSnapshot,
  ResponseSnapshot,
  SyntheticResponse,
  UpstreamResponseHandle,
  UrlMatcher,
} from './types';

export interface FaultBusOptions {
  enabled?: boolean;
  /** URLs that should never be faulted by any rule unless bypassed. */
  excludeUrls?: UrlMatcher[];
  /** Injectable RNG in [0, 1) for deterministic probabilistic faults and PBT choice streams. */
  rng?: () => number;
  /** Maximum retained events in the bounded history ring buffer. Default 240. */
  maxHistory?: number;
  /** Optional logger for diagnostic output. */
  logger?: (message: string) => void;
  /** Injectable clock for deterministic tests. Default `Date.now`. */
  now?: () => number;
  /** Injectable sleeper for deterministic delay tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface FaultRuleHandle {
  readonly id: string;
  readonly rule: Readonly<FaultRule>;
  readonly hits: number;
  enable(): void;
  disable(): void;
  remove(): void;
  resetHits(): void;
}

export interface WaitForHeldOptions {
  ruleId?: string;
  holdId?: string;
  phase?: 'request' | 'response';
  timeoutMs?: number;
}

export interface BarrierOptions {
  id?: string;
  url?: UrlMatcher;
  method?: HttpMethod | HttpMethod[];
  when?: RequestPredicate;
  /** Optional synthetic response served once released (and for subsequent requests after release). */
  response?: SyntheticResponse;
  /** Optional description for traces. */
  description?: string;
}

export interface RequestBarrier {
  readonly id: string;
  readonly requests: number;
  readonly firstRequestAt: number;
  readonly releasedAt: number;
  readonly isReleased: boolean;
  waitForRequest(timeoutMs?: number): Promise<void>;
  release(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  dispose(): Promise<void>;
}

export function matchesUrl(url: string, matcher?: UrlMatcher): boolean {
  if (!matcher) return true;
  if (typeof matcher === 'function') return matcher(url);
  if (matcher instanceof RegExp) return matcher.test(url);
  if (matcher.includes('*')) {
    const regexStr = matcher
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '.*')
      .replace(/(?<!\.)\*/g, '[^/]*');
    return new RegExp(`^${regexStr}$`).test(url);
  }
  return url.includes(matcher);
}

function matchesMethod(method: string, filter?: HttpMethod | HttpMethod[]): boolean {
  if (!filter) return true;
  const upper = method.toUpperCase();
  if (Array.isArray(filter)) {
    return filter.some((item) => item.toUpperCase() === upper);
  }
  return filter.toUpperCase() === upper;
}

interface InternalRule {
  rule: FaultRule;
  hits: number;
  sequenceIndex: number;
  removed: boolean;
}

interface InternalHeldExchange extends HeldExchange {
  readonly workPromise: Promise<void>;
  settle(resolution: HeldResolution): void;
}

type HeldResolution =
  | { kind: 'deliver'; response?: SyntheticResponse }
  | { kind: 'abort'; errorCode?: string };

interface HeldWaiter {
  filter: WaitForHeldOptions;
  resolve: (exchange: HeldExchange) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Transport-agnostic declarative fault controller.
 *
 * Unifies deterministic faults, probabilistic chaos, pre-flight request barriers,
 * post-commit response holds/losses, and multi-step fault sequences under a single
 * inspectable and replayable surface.
 */
export class FaultBus {
  private enabled: boolean;
  private paused = false;
  private excludeUrls: UrlMatcher[];
  private rng: () => number;
  private readonly maxHistory: number;
  private readonly logger?: (message: string) => void;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private readonly rules: InternalRule[] = [];
  private readonly events: FaultEvent[] = [];
  private readonly held = new Set<InternalHeldExchange>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly heldWaiters = new Set<HeldWaiter>();
  private readonly barriers = new Set<RequestBarrier>();
  private readonly requestListeners = new Set<(request: RequestSnapshot) => void>();

  private ruleSeq = 0;
  private eventSeq = 0;
  private holdSeq = 0;

  constructor(options: FaultBusOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.excludeUrls = [...(options.excludeUrls ?? [])];
    this.rng = options.rng ?? Math.random;
    this.maxHistory = options.maxHistory ?? 240;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  public isEnabled(): boolean {
    return this.enabled && !this.paused;
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  public pause(): void {
    this.paused = true;
  }

  public resume(): void {
    this.paused = false;
  }

  public setRng(rng: () => number): void {
    this.rng = rng;
  }

  public isUrlExcluded(url: string): boolean {
    return this.excludeUrls.some((matcher) => matchesUrl(url, matcher));
  }

  /**
   * Registers a passive observer invoked for every request entering `handle()`,
   * regardless of whether any fault rule matches. Returns an unsubscribe function.
   */
  public onRequest(listener: (request: RequestSnapshot) => void): () => void {
    this.requestListeners.add(listener);
    return () => {
      this.requestListeners.delete(listener);
    };
  }

  public addRule(input: Omit<FaultRule, 'id'> & { id?: string }): FaultRuleHandle {
    this.ruleSeq += 1;
    const rule: FaultRule = {
      id: input.id ?? `rule_${this.ruleSeq}`,
      enabled: input.enabled ?? true,
      ...input,
    };
    const entry: InternalRule = {
      rule,
      hits: 0,
      sequenceIndex: 0,
      removed: false,
    };
    this.rules.push(entry);

    const bus = this;
    return {
      get id() {
        return rule.id;
      },
      get rule() {
        return rule;
      },
      get hits() {
        return entry.hits;
      },
      enable() {
        rule.enabled = true;
      },
      disable() {
        rule.enabled = false;
      },
      remove() {
        bus.removeRule(rule.id);
      },
      resetHits() {
        entry.hits = 0;
        entry.sequenceIndex = 0;
      },
    };
  }

  public removeRule(id: string): boolean {
    const idx = this.rules.findIndex((entry) => entry.rule.id === id);
    if (idx === -1) return false;
    this.rules[idx].removed = true;
    this.rules.splice(idx, 1);
    return true;
  }

  public clearRules(): void {
    for (const entry of this.rules) {
      entry.removed = true;
    }
    this.rules.length = 0;
  }

  public getHeld(filter: Pick<WaitForHeldOptions, 'ruleId' | 'holdId' | 'phase'> = {}): HeldExchange[] {
    const result: HeldExchange[] = [];
    for (const item of this.held) {
      if (this.matchesHeldFilter(item, filter)) {
        result.push(item);
      }
    }
    return result;
  }

  public waitForHeld(options: WaitForHeldOptions = {}): Promise<HeldExchange> {
    for (const existing of this.held) {
      const ready = existing.phase === 'request' || existing.response !== undefined;
      if (ready && this.matchesHeldFilter(existing, options)) {
        return Promise.resolve(existing);
      }
    }
    const timeoutMs = options.timeoutMs ?? 15_000;
    return new Promise<HeldExchange>((resolve, reject) => {
      const waiter: HeldWaiter = {
        filter: options,
        resolve,
        reject,
      };
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        waiter.timer = setTimeout(() => {
          this.heldWaiters.delete(waiter);
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for held exchange (ruleId=${options.ruleId ?? '*'}, holdId=${options.holdId ?? '*'}, phase=${options.phase ?? '*'})`,
            ),
          );
        }, timeoutMs);
      }
      this.heldWaiters.add(waiter);
    });
  }

  /**
   * Creates a reusable pre-flight request barrier (generalizing StampImageGate & PlacementAssetGate).
   *
   * Holds all concurrent matching requests until `release()` or `abort()` is called.
   * After `release()`, any later matching requests are served immediately without blocking.
   */
  public createBarrier(options: BarrierOptions = {}): RequestBarrier {
    const barrierId = options.id ?? `barrier_${++this.ruleSeq}`;
    let requestCount = 0;
    let firstRequestAt = 0;
    let releasedAt = 0;
    let released = false;
    let aborted = false;
    let abortErrorCode: string | undefined;

    const requestWaiters = new Set<() => void>();
    let releaseGate!: () => void;
    const gatePromise = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const pendingWorks = new Set<Promise<void>>();

    const heldExchanges = new Set<HeldExchange>();

    // Use a dedicated rule that records hits, holds while !released, and fulfills/passes after release.
    const ruleHandle = this.addRule({
      id: barrierId,
      url: options.url,
      method: options.method,
      when: options.when,
      description: options.description ?? `barrier(${barrierId})`,
      onMatch: () => {
        requestCount += 1;
        if (!firstRequestAt) firstRequestAt = this.now();
        for (const notify of Array.from(requestWaiters)) {
          requestWaiters.delete(notify);
          notify();
        }
      },
      action: {
        type: 'hold-request',
        holdId: barrierId,
        response: options.response,
      },
    });

    // Subscribe to held exchanges created for this barrier so releasing the barrier
    // releases all concurrent held requests and immediately transitions the rule
    // to non-blocking fulfillment/passthrough for subsequent requests.
    const attachExchange = (exchange: HeldExchange) => {
      heldExchanges.add(exchange);
      if (released) {
        const work = exchange.release().finally(() => {
          heldExchanges.delete(exchange);
          pendingWorks.delete(work);
        });
        pendingWorks.add(work);
      } else if (aborted) {
        const work = exchange.abort(abortErrorCode).finally(() => {
          heldExchanges.delete(exchange);
          pendingWorks.delete(work);
        });
        pendingWorks.add(work);
      } else {
        const work = gatePromise
          .then(() => (aborted ? exchange.abort(abortErrorCode) : exchange.release()))
          .finally(() => {
            heldExchanges.delete(exchange);
            pendingWorks.delete(work);
          });
        pendingWorks.add(work);
      }
    };

    const bus = this;
    const onExchangeHeld = (exchange: HeldExchange) => {
      if (exchange.holdId === barrierId) {
        attachExchange(exchange);
      }
    };
    this.barrierListeners.add(onExchangeHeld);

    const barrier: RequestBarrier = {
      get id() {
        return barrierId;
      },
      get requests() {
        return requestCount;
      },
      get firstRequestAt() {
        return firstRequestAt;
      },
      get releasedAt() {
        return releasedAt;
      },
      get isReleased() {
        return released;
      },
      waitForRequest(timeoutMs = 15_000): Promise<void> {
        if (requestCount > 0) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const onArrive = () => {
            if (timer) clearTimeout(timer);
            resolve();
          };
          requestWaiters.add(onArrive);
          if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
            timer = setTimeout(() => {
              requestWaiters.delete(onArrive);
              reject(new Error(`Barrier "${barrierId}" timed out after ${timeoutMs}ms waiting for a request`));
            }, timeoutMs);
          }
        });
      },
      async release(): Promise<void> {
        if (!released && !aborted) {
          released = true;
          releasedAt = bus.now();
          // Switch rule from blocking hold-request to immediate response or pass-through
          // so subsequent bitmap/asset fetches after release never stall.
          (ruleHandle.rule as FaultRule).action = options.response
            ? { type: 'respond', response: options.response }
            : { type: 'pass' };
          releaseGate();
        }
        await Promise.all(Array.from(pendingWorks));
      },
      async abort(errorCode = 'failed'): Promise<void> {
        if (!released && !aborted) {
          aborted = true;
          abortErrorCode = errorCode;
          releasedAt = bus.now();
          (ruleHandle.rule as FaultRule).action = { type: 'abort', errorCode };
          releaseGate();
        }
        await Promise.all(Array.from(pendingWorks));
      },
      async dispose(): Promise<void> {
        await barrier.release();
        bus.barrierListeners.delete(onExchangeHeld);
        ruleHandle.remove();
        bus.barriers.delete(barrier);
      },
    };

    this.barriers.add(barrier);
    return barrier;
  }

  private readonly barrierListeners = new Set<(exchange: HeldExchange) => void>();

  /**
   * Core transport-agnostic handler invoked by Playwright, Fetch, or in-memory adapters.
   */
  public async handle(request: RequestSnapshot, transport: FaultTransport): Promise<FaultDecision> {
    for (const listener of this.requestListeners) {
      listener(request);
    }

    if (!this.isEnabled() || this.isUrlExcluded(request.url)) {
      await transport.fallback();
      return { matched: false, actionType: 'pass' };
    }

    const matchedEntry = this.findMatchingRule(request);
    if (!matchedEntry) {
      await transport.fallback();
      return { matched: false, actionType: 'pass' };
    }

    const { rule } = matchedEntry;
    matchedEntry.hits += 1;
    rule.onMatch?.(request);
    this.recordEvent(rule.id, 'matched', request, { detail: rule.description });

    const action = this.resolveAction(matchedEntry);
    const work = this.executeAction(rule, action, request, transport);
    const tracked = work.then(
      () => undefined,
      () => undefined,
    );
    this.inFlight.add(tracked);
    try {
      return await work;
    } finally {
      this.inFlight.delete(tracked);
    }
  }

  public async releaseAll(mode: 'deliver' | 'abort' = 'deliver'): Promise<void> {
    const activeBarriers = Array.from(this.barriers);
    for (const barrier of activeBarriers) {
      if (mode === 'abort') {
        await barrier.abort();
      } else {
        await barrier.release();
      }
    }
    const exchanges = Array.from(this.held);
    await Promise.all(
      exchanges.map((exchange) =>
        mode === 'abort' ? exchange.abort() : exchange.release(),
      ),
    );
    await Promise.all(Array.from(this.inFlight));
  }

  public async dispose(): Promise<void> {
    this.clearRules();
    for (const waiter of Array.from(this.heldWaiters)) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(new Error('FaultBus disposed while waiting for held exchange'));
      this.heldWaiters.delete(waiter);
    }
    await this.releaseAll('deliver');
  }

  public getEvents(): readonly FaultEvent[] {
    return [...this.events];
  }

  public clearEvents(): void {
    this.events.length = 0;
  }

  public formatCausalTrace(tag = 'FAULT-BUS'): string {
    const errors = this.events.filter((e) => e.kind === 'error');
    const stepCount = Math.max(1, this.events.length);
    const steps =
      stepCount <= 6
        ? Array.from({ length: stepCount }, (_, i) => i + 1).join(' -> ')
        : `1 -> ... -> ${stepCount}`;
    if (errors.length > 0) {
      return `[${tag}-TRACE] ${steps} [FAIL] reason=fault-handler-error | events=${this.events.length} | held=${this.held.size} | rule=${errors[0].ruleId}`;
    }
    return `[${tag}-TRACE] ${steps} [OK] | events=${this.events.length} | held=${this.held.size} | rules=${this.rules.length}`;
  }

  private findMatchingRule(request: RequestSnapshot): InternalRule | undefined {
    for (const entry of this.rules) {
      const { rule } = entry;
      if (entry.removed || rule.enabled === false) continue;
      if (rule.maxHits !== undefined && entry.hits >= rule.maxHits) continue;
      if (!matchesMethod(request.method, rule.method)) continue;
      if (!matchesUrl(request.url, rule.url)) continue;
      if (rule.when && !rule.when(request)) continue;
      if (rule.probability !== undefined && rule.probability < 1) {
        if (this.rng() >= rule.probability) continue;
      }
      return entry;
    }
    return undefined;
  }

  private resolveAction(entry: InternalRule): FaultAction {
    const action = entry.rule.action;
    if (action.type !== 'sequence') return action;
    if (action.steps.length === 0) return { type: 'pass' };
    const idx = entry.sequenceIndex;
    entry.sequenceIndex += 1;
    if (idx < action.steps.length) {
      return action.steps[idx];
    }
    if (action.repeatLast) {
      return action.steps[action.steps.length - 1];
    }
    return { type: 'pass' };
  }

  private async executeAction(
    rule: FaultRule,
    action: FaultAction,
    request: RequestSnapshot,
    transport: FaultTransport,
  ): Promise<FaultDecision> {
    switch (action.type) {
      case 'pass': {
        await transport.fallback();
        return { matched: true, ruleId: rule.id, actionType: 'pass' };
      }

      case 'abort': {
        this.recordEvent(rule.id, 'aborted', request, { detail: action.errorCode ?? 'failed' });
        await transport.abort(action.errorCode ?? 'failed');
        return { matched: true, ruleId: rule.id, actionType: 'abort' };
      }

      case 'respond': {
        this.recordEvent(rule.id, 'responded', request, {
          status: action.response.status ?? 200,
        });
        await transport.fulfill(action.response);
        return { matched: true, ruleId: rule.id, actionType: 'respond' };
      }

      case 'delay': {
        this.recordEvent(rule.id, 'delayed', request, { delayMs: action.delayMs });
        if (action.delayMs > 0) {
          await this.sleep(action.delayMs);
        }
        if (action.then) {
          return this.executeAction(rule, action.then, request, transport);
        }
        await transport.continue();
        return { matched: true, ruleId: rule.id, actionType: 'delay' };
      }

      case 'hold-request': {
        return this.executeHoldRequest(rule, action, request, transport);
      }

      case 'hold-response': {
        return this.executeHoldResponse(rule, action, request, transport);
      }

      case 'lose-response': {
        return this.executeLoseResponse(rule, action, request, transport);
      }

      case 'sequence': {
        // Nested sequences resolve recursively.
        const next = action.steps[0] ?? { type: 'pass' };
        return this.executeAction(rule, next, request, transport);
      }
    }
  }

  private async executeHoldRequest(
    rule: FaultRule,
    action: Extract<FaultAction, { type: 'hold-request' }>,
    request: RequestSnapshot,
    transport: FaultTransport,
  ): Promise<FaultDecision> {
    let settleFn!: (resolution: HeldResolution) => void;
    let settled = false;
    const gate = new Promise<HeldResolution>((resolve) => {
      settleFn = (resolution) => {
        if (settled) return;
        settled = true;
        resolve(resolution);
      };
    });

    const id = `hold_${++this.holdSeq}`;
    const createdAt = this.now();
    let releaseWorkResolve!: () => void;
    const workPromise = new Promise<void>((resolve) => {
      releaseWorkResolve = resolve;
    });

    const exchange: InternalHeldExchange = {
      id,
      ruleId: rule.id,
      holdId: action.holdId,
      phase: 'request',
      request,
      createdAt,
      get settled() {
        return settled;
      },
      workPromise,
      settle: settleFn,
      async release(override?: 'deliver' | 'lose' | SyntheticResponse) {
        if (override === 'lose') {
          settleFn({ kind: 'abort', errorCode: 'failed' });
        } else if (override && typeof override === 'object') {
          settleFn({ kind: 'deliver', response: override });
        } else {
          settleFn({ kind: 'deliver' });
        }
        await workPromise;
      },
      async abort(errorCode = 'failed') {
        settleFn({ kind: 'abort', errorCode });
        await workPromise;
      },
    };

    this.held.add(exchange);
    this.recordEvent(rule.id, 'request-held', request, { detail: action.holdId ?? id });
    this.notifyHeld(exchange);

    try {
      const resolution = await gate;
      if (resolution.kind === 'abort') {
        this.recordEvent(rule.id, 'request-aborted', request, {
          detail: resolution.errorCode ?? 'failed',
        });
        await transport.abort(resolution.errorCode ?? 'failed');
      } else {
        const responseToSend = resolution.response ?? action.response;
        this.recordEvent(rule.id, 'request-released', request, {
          status: responseToSend?.status,
        });
        if (responseToSend) {
          await transport.fulfill(responseToSend);
        } else {
          await transport.continue();
        }
      }
    } finally {
      this.held.delete(exchange);
      releaseWorkResolve();
    }

    return { matched: true, ruleId: rule.id, actionType: 'hold-request' };
  }

  private async executeHoldResponse(
    rule: FaultRule,
    action: Extract<FaultAction, { type: 'hold-response' }>,
    request: RequestSnapshot,
    transport: FaultTransport,
  ): Promise<FaultDecision> {
    let settleFn!: (resolution: HeldResolution) => void;
    let settled = false;
    const gate = new Promise<HeldResolution>((resolve) => {
      settleFn = (resolution) => {
        if (settled) return;
        settled = true;
        resolve(resolution);
      };
    });

    let upstream: UpstreamResponseHandle | undefined;
    const id = `hold_${++this.holdSeq}`;
    const createdAt = this.now();
    let releaseWorkResolve!: () => void;
    const workPromise = new Promise<void>((resolve) => {
      releaseWorkResolve = resolve;
    });

    const exchange: InternalHeldExchange = {
      id,
      ruleId: rule.id,
      holdId: action.holdId,
      phase: 'response',
      request,
      get response() {
        return upstream?.snapshot;
      },
      createdAt,
      get settled() {
        return settled;
      },
      workPromise,
      settle: settleFn,
      async release(override?: 'deliver' | 'lose' | SyntheticResponse) {
        const effective = override ?? action.onRelease ?? 'deliver';
        if (effective === 'lose') {
          settleFn({ kind: 'abort', errorCode: action.errorCode ?? 'failed' });
        } else if (typeof effective === 'object') {
          settleFn({ kind: 'deliver', response: effective });
        } else {
          settleFn({ kind: 'deliver' });
        }
        await workPromise;
      },
      async abort(errorCode = action.errorCode ?? 'failed') {
        settleFn({ kind: 'abort', errorCode });
        await workPromise;
      },
    };

    // Register before awaiting upstream so releaseAll()/dispose() can never race
    // with an in-flight upstream fetch and leave a held response stuck.
    this.held.add(exchange);

    try {
      upstream = await transport.fetchUpstream(
        action.inspect ? (snapshot) => action.inspect!(request, snapshot) : undefined,
      );
    } catch (err) {
      this.held.delete(exchange);
      releaseWorkResolve();
      const error = err instanceof Error ? err : new Error(String(err));
      this.recordEvent(rule.id, 'error', request, { detail: error.message });
      rule.onError?.(error, request);
      await transport.abort('failed').catch(() => undefined);
      return { matched: true, ruleId: rule.id, actionType: 'hold-response', error };
    }

    const upstreamHandle = upstream;
    this.recordEvent(rule.id, 'response-held', request, {
      status: upstreamHandle.snapshot.status,
      detail: action.holdId ?? id,
    });
    this.notifyHeld(exchange);

    try {
      const resolution = await gate;
      if (resolution.kind === 'abort') {
        this.recordEvent(rule.id, 'response-lost', request, {
          status: upstreamHandle.snapshot.status,
          detail: resolution.errorCode ?? action.errorCode ?? 'failed',
        });
        await transport.abort(resolution.errorCode ?? action.errorCode ?? 'failed');
      } else if (resolution.response) {
        this.recordEvent(rule.id, 'response-released', request, {
          status: resolution.response.status ?? upstreamHandle.snapshot.status,
        });
        await transport.fulfill(resolution.response);
      } else {
        this.recordEvent(rule.id, 'response-released', request, {
          status: upstreamHandle.snapshot.status,
        });
        await upstreamHandle.deliver();
      }
    } finally {
      this.held.delete(exchange);
      await upstreamHandle.dispose().catch(() => undefined);
      releaseWorkResolve();
    }

    return { matched: true, ruleId: rule.id, actionType: 'hold-response' };
  }

  private async executeLoseResponse(
    rule: FaultRule,
    action: Extract<FaultAction, { type: 'lose-response' }>,
    request: RequestSnapshot,
    transport: FaultTransport,
  ): Promise<FaultDecision> {
    let upstream: UpstreamResponseHandle | undefined;
    try {
      upstream = await transport.fetchUpstream(
        action.inspect ? (snapshot) => action.inspect!(request, snapshot) : undefined,
      );
      this.recordEvent(rule.id, 'response-lost', request, {
        status: upstream.snapshot.status,
        detail: action.errorCode ?? 'failed',
      });
      await transport.abort(action.errorCode ?? 'failed');
      return { matched: true, ruleId: rule.id, actionType: 'lose-response' };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.recordEvent(rule.id, 'error', request, { detail: error.message });
      rule.onError?.(error, request);
      await transport.abort('failed').catch(() => undefined);
      return { matched: true, ruleId: rule.id, actionType: 'lose-response', error };
    } finally {
      if (upstream) {
        await upstream.dispose().catch(() => undefined);
      }
    }
  }

  private matchesHeldFilter(
    exchange: HeldExchange,
    filter: Pick<WaitForHeldOptions, 'ruleId' | 'holdId' | 'phase'>,
  ): boolean {
    if (filter.ruleId && exchange.ruleId !== filter.ruleId) return false;
    if (filter.holdId && exchange.holdId !== filter.holdId) return false;
    if (filter.phase && exchange.phase !== filter.phase) return false;
    return true;
  }

  private notifyHeld(exchange: HeldExchange): void {
    for (const listener of Array.from(this.barrierListeners)) {
      listener(exchange);
    }
    for (const waiter of Array.from(this.heldWaiters)) {
      if (this.matchesHeldFilter(exchange, waiter.filter)) {
        if (waiter.timer) clearTimeout(waiter.timer);
        this.heldWaiters.delete(waiter);
        waiter.resolve(exchange);
      }
    }
  }

  private recordEvent(
    ruleId: string,
    kind: FaultEventKind,
    request: RequestSnapshot,
    extra: Partial<Pick<FaultEvent, 'status' | 'delayMs' | 'detail'>> = {},
  ): void {
    const event: FaultEvent = {
      seq: ++this.eventSeq,
      timestamp: this.now(),
      ruleId,
      kind,
      method: request.method,
      url: request.url,
      ...extra,
    };
    this.events.push(event);
    if (this.events.length > this.maxHistory) {
      this.events.shift();
    }
    if (this.logger) {
      this.logger(
        `[FAULT-BUS] #${event.seq} ${event.kind.toUpperCase()} rule=${ruleId} [${request.method}] ${request.url}${extra.detail ? ` (${extra.detail})` : ''}`,
      );
    }
  }
}

export interface MemoryTransportOutcome {
  ok: boolean;
  aborted: boolean;
  errorCode?: string;
  status?: number;
  headers?: Record<string, string>;
  contentType?: string;
  body?: string | Buffer | Record<string, unknown> | unknown[] | null;
  upstreamCalls: number;
}

/**
 * In-process memory transport for running FaultBus specs without a browser (Jest/Vitest).
 */
export async function dispatchThroughFaultBus(
  bus: FaultBus,
  request: RequestSnapshot,
  upstreamHandler: (request: RequestSnapshot) => Promise<SyntheticResponse> | SyntheticResponse,
): Promise<MemoryTransportOutcome> {
  let upstreamCalls = 0;
  let outcome: MemoryTransportOutcome | undefined;

  const toSnapshot = (res: SyntheticResponse): ResponseSnapshot => {
    const status = res.status ?? 200;
    const rawBody =
      typeof res.body === 'string'
        ? res.body
        : Buffer.isBuffer(res.body)
          ? res.body.toString('utf8')
          : res.body !== undefined
            ? JSON.stringify(res.body)
            : '';
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: res.headers,
      contentType: res.contentType,
      body: res.body ?? null,
      text: async () => rawBody,
      json: async () =>
        typeof res.body === 'object' && res.body !== null && !Buffer.isBuffer(res.body)
          ? res.body
          : JSON.parse(rawBody),
    };
  };

  const invokeUpstream = async (): Promise<SyntheticResponse> => {
    upstreamCalls += 1;
    return upstreamHandler(request);
  };

  const transport: FaultTransport = {
    async fallback() {
      const res = await invokeUpstream();
      const status = res.status ?? 200;
      outcome = {
        ok: status >= 200 && status < 300,
        aborted: false,
        status,
        headers: res.headers,
        contentType: res.contentType,
        body: res.body ?? null,
        upstreamCalls,
      };
    },
    async continue() {
      await transport.fallback();
    },
    async abort(errorCode = 'failed') {
      outcome = {
        ok: false,
        aborted: true,
        errorCode,
        upstreamCalls,
      };
    },
    async fulfill(res: SyntheticResponse) {
      const status = res.status ?? 200;
      outcome = {
        ok: status >= 200 && status < 300,
        aborted: false,
        status,
        headers: res.headers,
        contentType: res.contentType,
        body: res.body ?? null,
        upstreamCalls,
      };
    },
    async fetchUpstream(inspect): Promise<UpstreamResponseHandle> {
      const res = await invokeUpstream();
      const snapshot = toSnapshot(res);
      if (inspect) {
        await inspect(snapshot);
      }
      return {
        snapshot,
        async deliver() {
          await transport.fulfill(res);
        },
        async dispose() {
          // No external resources to dispose in memory.
        },
      };
    },
  };

  await bus.handle(request, transport);
  return (
    outcome ?? {
      ok: false,
      aborted: true,
      errorCode: 'unhandled',
      upstreamCalls,
    }
  );
}
