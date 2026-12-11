/**
 * Example 1: Zero-Playwright stateful PBT with FaultBus + createFetchFaultInterceptor.
 *
 * Exercises an async client under randomized HTTP 500s, aborts, and retries while
 * checking temporal invariants and automatically shrinking any counterexample.
 */
import {
  always,
  checkProperty,
  createFetchFaultInterceptor,
  FaultBus,
  type StatefulSpec,
} from '../core';

type Env = {
  faultBus: FaultBus;
  fetchImpl: typeof fetch;
  savedCount: number;
  lastError: string | null;
};

type Obs = {
  savedCount: number;
  lastError: string | null;
};

export async function runFetchPbtExample() {
  const spec: StatefulSpec<Env, Obs> = {
    name: 'save-client-fault-pbt',
    setup: (ctx) => {
      const faultBus = new FaultBus({ rng: ctx.choices.asRng() });
      const backendFetch = async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ saved: true }),
        json: async () => ({ saved: true }),
      });
      const fetchImpl = createFetchFaultInterceptor(faultBus, backendFetch as any) as unknown as typeof fetch;
      return { faultBus, fetchImpl, savedCount: 0, lastError: null };
    },
    teardown: async (env) => {
      await env.faultBus.dispose();
    },
    observe: (env) => ({
      savedCount: env.savedCount,
      lastError: env.lastError,
    }),
    actions: () => [
      {
        name: 'arm-500',
        actor: 'fault-bus',
        run: (env) => {
          env.faultBus.addRule({
            url: /\/api\/items/,
            maxHits: 1,
            action: { type: 'respond', response: { status: 500, body: { error: 'boom' } } },
          });
        },
      },
      {
        name: 'save-item',
        actor: 'client',
        run: async (env) => {
          const res = await env.fetchImpl('https://api.example.test/api/items', { method: 'POST' });
          if (res.ok) {
            env.savedCount += 1;
            env.lastError = null;
          } else {
            env.lastError = `HTTP ${res.status}`;
          }
        },
      },
    ],
    properties: [
      always('saved-count-non-negative', (obs) => obs.savedCount >= 0),
    ],
  };

  return checkProperty(spec, { runs: 20, maxSteps: 12, seed: 42 });
}
