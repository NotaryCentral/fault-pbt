import type { Page, Route } from '@playwright/test';
import {
  attachFaultBus,
  dispatchThroughFaultBus,
  FaultBus,
  matchesUrl,
} from './index';

describe('matchesUrl', () => {
  it('supports glob patterns without false-matching third-party /api/ hosts', () => {
    expect(matchesUrl('http://localhost:8080/api/v1/signings', '**/api/v1/**')).toBe(true);
    expect(
      matchesUrl(
        'https://maps.googleapis.com/maps/api/js?libraries=places&key=test',
        '**/api/v1/**',
      ),
    ).toBe(false);
    expect(matchesUrl('http://localhost:8080/api/v1/signings/123', '**/signings/*')).toBe(true);
    expect(matchesUrl('http://localhost:8080/api/v1/signings/123/extra', '**/signings/*')).toBe(
      false,
    );
  });

  it('supports substring, RegExp, and predicate matchers', () => {
    expect(matchesUrl('http://localhost:8080/api/v1/rooms', '/api/v1/rooms')).toBe(true);
    expect(matchesUrl('https://api.stripe.com/v1/charges', /stripe\.com/)).toBe(true);
    expect(matchesUrl('http://localhost/custom', (u) => u.endsWith('/custom'))).toBe(true);
  });
});

describe('FaultBus (in-process transport)', () => {
  it('passes unmatched, paused, disabled, and excluded requests straight through', async () => {
    const bus = new FaultBus({
      excludeUrls: [/\/actuator\/health/i],
    });
    bus.addRule({
      url: '**/api/v1/**',
      action: { type: 'abort' },
    });

    const excluded = await dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost:8080/actuator/health', method: 'GET' },
      () => ({ status: 200, body: { status: 'UP' } }),
    );
    expect(excluded.aborted).toBe(false);
    expect(excluded.status).toBe(200);
    expect(excluded.upstreamCalls).toBe(1);

    bus.pause();
    const paused = await dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost:8080/api/v1/signings', method: 'GET' },
      () => ({ status: 200, body: { ok: true } }),
    );
    expect(paused.aborted).toBe(false);
    expect(paused.upstreamCalls).toBe(1);

    bus.resume();
    const aborted = await dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost:8080/api/v1/signings', method: 'GET' },
      () => ({ status: 200, body: { ok: true } }),
    );
    expect(aborted.aborted).toBe(true);
    expect(aborted.upstreamCalls).toBe(0);
  });

  it('enforces method, payload predicate, maxHits, and probability', async () => {
    let roll = 0.2;
    const bus = new FaultBus({ rng: () => roll });

    const rule = bus.addRule({
      id: 'one-shot-503',
      url: '**/annotation-commands/batch',
      method: 'POST',
      when: (req) => (req.body as any)?.op === 'target',
      probability: 0.5,
      maxHits: 1,
      action: {
        type: 'respond',
        response: { status: 503, contentType: 'application/json', body: { retry: true } },
      },
    });

    // Wrong payload -> passes
    const ignored = await dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/annotation-commands/batch', method: 'POST', body: { op: 'other' } },
      () => ({ status: 200, body: { ok: true } }),
    );
    expect(ignored.status).toBe(200);
    expect(rule.hits).toBe(0);

    // Roll >= probability -> passes
    roll = 0.8;
    const skipped = await dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/annotation-commands/batch', method: 'POST', body: { op: 'target' } },
      () => ({ status: 200, body: { ok: true } }),
    );
    expect(skipped.status).toBe(200);
    expect(rule.hits).toBe(0);

    // Matching roll -> hits once
    roll = 0.1;
    const hit = await dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/annotation-commands/batch', method: 'POST', body: { op: 'target' } },
      () => ({ status: 200, body: { ok: true } }),
    );
    expect(hit.status).toBe(503);
    expect(hit.upstreamCalls).toBe(0);
    expect(rule.hits).toBe(1);

    // maxHits exhausted -> passes
    const after = await dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/annotation-commands/batch', method: 'POST', body: { op: 'target' } },
      () => ({ status: 200, body: { ok: true } }),
    );
    expect(after.status).toBe(200);
    expect(after.upstreamCalls).toBe(1);
  });

  it('applies delay with injectable sleeper and optional chained action', async () => {
    const delays: number[] = [];
    const bus = new FaultBus({
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    bus.addRule({
      url: '**/slow',
      action: {
        type: 'delay',
        delayMs: 250,
        then: { type: 'respond', response: { status: 504, body: 'timeout' } },
      },
    });

    const result = await dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/slow', method: 'GET' },
      () => ({ status: 200, body: 'ok' }),
    );
    expect(delays).toEqual([250]);
    expect(result.status).toBe(504);
    expect(result.upstreamCalls).toBe(0);
  });

  it('holds and releases pre-flight requests and supports barriers for concurrent fetches', async () => {
    let clock = 1000;
    const bus = new FaultBus({ now: () => ++clock });
    const pixels = Buffer.from('fake-png');
    const barrier = bus.createBarrier({
      id: 'stamp-asset',
      url: 'http://localhost/stamp.png',
      response: {
        status: 200,
        contentType: 'image/png',
        body: pixels,
        headers: { 'Cache-Control': 'no-store' },
      },
    });

    const first = dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/stamp.png', method: 'GET' },
      () => ({ status: 404 }),
    );
    const second = dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/stamp.png', method: 'GET' },
      () => ({ status: 404 }),
    );

    await barrier.waitForRequest(1000);
    expect(barrier.requests).toBe(2);
    expect(barrier.isReleased).toBe(false);
    expect(bus.getHeld({ holdId: 'stamp-asset' })).toHaveLength(2);

    await barrier.release();
    const [res1, res2] = await Promise.all([first, second]);
    expect(res1.status).toBe(200);
    expect(res1.body).toEqual(pixels);
    expect(res2.status).toBe(200);
    expect(barrier.isReleased).toBe(true);
    expect(barrier.releasedAt).toBeGreaterThan(barrier.firstRequestAt);

    // Subsequent fetch after release is served immediately without blocking
    const third = await dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/stamp.png', method: 'GET' },
      () => ({ status: 404 }),
    );
    expect(third.status).toBe(200);
    expect(barrier.requests).toBe(3);

    await barrier.dispose();
  });

  it('forwards real upstream requests before holding responses and supports deliver vs lose-ACK', async () => {
    const bus = new FaultBus();
    const committed: string[] = [];

    bus.addRule({
      id: 'hold-ack',
      url: '**/commands',
      method: 'POST',
      maxHits: 1,
      action: {
        type: 'hold-response',
        holdId: 'tag-click',
        inspect: async (req, res) => {
          const payload = await res.json!();
          if (payload.status !== 'APPLIED') throw new Error('not applied');
          committed.push((req.body as any).opId);
        },
      },
    });

    const inFlight = dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/commands', method: 'POST', body: { opId: 'op-1' } },
      () => ({ status: 200, body: { status: 'APPLIED', rev: 7 } }),
    );

    const held = await bus.waitForHeld({ holdId: 'tag-click', phase: 'response' });
    // Upstream has ALREADY committed while the client reply is still withheld.
    expect(committed).toEqual(['op-1']);
    expect(held.response?.status).toBe(200);

    await held.release('deliver');
    const delivered = await inFlight;
    expect(delivered.aborted).toBe(false);
    expect(delivered.upstreamCalls).toBe(1);
    expect(delivered.body).toEqual({ status: 'APPLIED', rev: 7 });

    // Now test lose-response: upstream commits, client ACK is dropped.
    bus.addRule({
      id: 'lose-ack',
      url: '**/commands',
      method: 'POST',
      maxHits: 1,
      action: {
        type: 'lose-response',
        inspect: async (req) => {
          committed.push((req.body as any).opId);
        },
      },
    });

    const lost = await dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/commands', method: 'POST', body: { opId: 'op-2' } },
      () => ({ status: 202, body: { id: 'job-2' } }),
    );
    expect(committed).toEqual(['op-1', 'op-2']);
    expect(lost.upstreamCalls).toBe(1);
    expect(lost.aborted).toBe(true);
  });

  it('supports sequence actions (e.g. fail 503 once, then hold the retry response)', async () => {
    const bus = new FaultBus();
    bus.addRule({
      id: 'retry-then-hold',
      url: '**/save',
      method: 'POST',
      maxHits: 2,
      action: {
        type: 'sequence',
        steps: [
          { type: 'respond', response: { status: 503, body: { retryable: true } } },
          { type: 'hold-response', holdId: 'retry-ack' },
        ],
      },
    });

    const attempt1 = await dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/save', method: 'POST' },
      () => ({ status: 200, body: { saved: true } }),
    );
    expect(attempt1.status).toBe(503);
    expect(attempt1.upstreamCalls).toBe(0);

    const attempt2Promise = dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/save', method: 'POST' },
      () => ({ status: 200, body: { saved: true } }),
    );
    const held = await bus.waitForHeld({ holdId: 'retry-ack' });
    await held.release();
    const attempt2 = await attempt2Promise;
    expect(attempt2.status).toBe(200);
    expect(attempt2.upstreamCalls).toBe(1);

    // Hit 3 passes straight through because maxHits=2
    const attempt3 = await dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/save', method: 'POST' },
      () => ({ status: 200, body: { saved: true } }),
    );
    expect(attempt3.status).toBe(200);
    expect(attempt3.upstreamCalls).toBe(1);
  });

  it('records inspector errors, aborts delivery, and formats causal trace lines', async () => {
    const bus = new FaultBus();
    const errors: string[] = [];

    bus.addRule({
      id: 'strict-ack',
      url: '**/save',
      onError: (err) => errors.push(err.message),
      action: {
        type: 'hold-response',
        inspect: async (_req, res) => {
          const data = await res.json!();
          if (data.status !== 'APPLIED') throw new Error(`unexpected status ${data.status}`);
        },
      },
    });

    const outcome = await dispatchThroughFaultBus(
      bus,
      { url: 'http://localhost/save', method: 'POST' },
      () => ({ status: 200, body: { status: 'RETRYABLE_FAILURE' } }),
    );
    expect(outcome.aborted).toBe(true);
    expect(errors).toEqual(['unexpected status RETRYABLE_FAILURE']);
    expect(bus.formatCausalTrace()).toMatch(/^\[FAULT-BUS-TRACE\].*\[FAIL\] reason=fault-handler-error/);
  });
});

describe('attachFaultBus (Playwright adapter)', () => {
  it('routes Playwright requests through FaultBus, handles CORS preflight, and detaches cleanly', async () => {
    let registeredPattern: unknown;
    let registeredHandler!: (route: Route) => Promise<void>;
    const page = {
      route: jest.fn(async (pattern, handler) => {
        registeredPattern = pattern;
        registeredHandler = handler;
      }),
      unroute: jest.fn(async () => undefined),
    };

    const bus = new FaultBus();
    bus.addRule({
      url: '**/api/v1/items',
      method: 'POST',
      action: {
        type: 'respond',
        response: { status: 500, contentType: 'application/json', body: { boom: true } },
      },
    });

    const attachment = await attachFaultBus(page as unknown as Page, bus, {
      urlPattern: '**/api/v1/**',
      handleCorsPreflight: true,
      defaultCorsHeaders: true,
    });

    expect(registeredPattern).toBe('**/api/v1/**');

    // OPTIONS preflight handled directly
    const optionsRoute = {
      request: () => ({ url: () => 'http://localhost/api/v1/items', method: () => 'OPTIONS' }),
      fulfill: jest.fn(async () => undefined),
      fallback: jest.fn(async () => undefined),
    };
    await registeredHandler(optionsRoute as unknown as Route);
    expect(optionsRoute.fulfill).toHaveBeenCalledWith(expect.objectContaining({ status: 200 }));

    // Matched POST gets synthetic 500 with CORS headers
    const postRoute = {
      request: () => ({
        url: () => 'http://localhost/api/v1/items',
        method: () => 'POST',
        postDataJSON: () => ({ name: 'x' }),
      }),
      fulfill: jest.fn(async () => undefined),
      fallback: jest.fn(async () => undefined),
    };
    await registeredHandler(postRoute as unknown as Route);
    expect(postRoute.fulfill).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 500,
        body: JSON.stringify({ boom: true }),
        headers: expect.objectContaining({ 'Access-Control-Allow-Origin': '*' }),
      }),
    );

    // Unmatched GET falls back cleanly to downstream route mocks
    const getRoute = {
      request: () => ({ url: () => 'http://localhost/api/v1/items', method: () => 'GET' }),
      fulfill: jest.fn(async () => undefined),
      fallback: jest.fn(async () => undefined),
    };
    await registeredHandler(getRoute as unknown as Route);
    expect(getRoute.fallback).toHaveBeenCalledTimes(1);

    await attachment.dispose();
    expect(page.unroute).toHaveBeenCalledWith('**/api/v1/**', registeredHandler);
  });

  it('disposes upstream Playwright responses even when losing an acknowledgement', async () => {
    let handler!: (route: Route) => Promise<void>;
    const page = {
      route: jest.fn(async (_pattern, fn) => {
        handler = fn;
      }),
      unroute: jest.fn(async () => undefined),
    };
    const response = {
      status: () => 200,
      ok: () => true,
      headers: () => ({ 'content-type': 'application/json' }),
      json: async () => ({ ok: true }),
      text: async () => '{"ok":true}',
      dispose: jest.fn(async () => undefined),
    };
    const route = {
      request: () => ({ url: () => 'http://localhost/commit', method: () => 'POST' }),
      fetch: jest.fn(async () => response),
      fulfill: jest.fn(async () => undefined),
      abort: jest.fn(async () => undefined),
      fallback: jest.fn(async () => undefined),
    };

    const bus = new FaultBus();
    bus.addRule({
      url: '**/commit',
      method: 'POST',
      action: { type: 'lose-response' },
    });

    const attachment = await attachFaultBus(page as unknown as Page, bus, {
      urlPattern: '**/commit',
    });

    await handler(route as unknown as Route);
    expect(route.fetch).toHaveBeenCalledTimes(1);
    expect(route.abort).toHaveBeenCalledWith('failed');
    expect(route.fulfill).not.toHaveBeenCalled();
    expect(response.dispose).toHaveBeenCalledTimes(1);

    await attachment.dispose();
  });
});
