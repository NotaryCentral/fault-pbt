import type { ScheduledAction } from './scheduler';

/** Adapter handles are opaque: use FaultBus barriers, deferred fetches, or workers. */
export interface AsyncHandoffAdapter<Env, Pending, Observation> {
  /** Resolve only when the operation is held. Do not await its completion here. */
  begin(env: Env): Pending | Promise<Pending>;
  /** Release the held result and await the application's completion callback. */
  release(env: Env, pending: Pending): void | Promise<void>;
  /** Flush effects/delivery, or await a bounded browser condition. */
  settle(env: Env): void | Promise<void>;
  /** Return detached snapshots of owner state AND outgoing/consumer state. */
  observe(env: Env): Observation | Promise<Observation>;
  /** Always called, including on failed mutation/assertion. Must unblock/dispose work. */
  dispose(env: Env, pending: Pending): void | Promise<void>;
}

export interface HandoffMutation<Env> {
  name: string;
  run(env: Env): void | Promise<void>;
}

export interface HandoffEvidence<Observation> {
  before: Observation;
  intervening: Observation;
  after: Observation;
  mutations: string[];
}

/** Force the race that ordinary readiness tests miss: change state DURING await. */
export async function exerciseAsyncHandoff<Env, Pending, Observation>(options: {
  env: Env;
  adapter: AsyncHandoffAdapter<Env, Pending, Observation>;
  mutations: readonly HandoffMutation<Env>[];
  assert(evidence: HandoffEvidence<Observation>): void | Promise<void>;
}): Promise<HandoffEvidence<Observation>> {
  const { env, adapter } = options;
  const before = await adapter.observe(env);
  // If begin fails before returning a handle, its adapter owns partial cleanup.
  const pending = await adapter.begin(env);
  try {
    for (const mutation of options.mutations) await mutation.run(env);
    const intervening = await adapter.observe(env);
    await adapter.release(env, pending);
    await adapter.settle(env);
    const evidence = { before, intervening, after: await adapter.observe(env),
      mutations: options.mutations.map(mutation => mutation.name) };
    await options.assert(evidence);
    return evidence;
  } finally {
    await adapter.dispose(env, pending);
  }
}

/** One race per scheduler action: shrinking retains begin/change/release together. */
export function createAsyncHandoffAction<Env, Pending, Observation>(options: {
  name: string;
  adapter: AsyncHandoffAdapter<Env, Pending, Observation>;
  mutations: readonly HandoffMutation<Env>[];
  assert(evidence: HandoffEvidence<Observation>): void | Promise<void>;
}): ScheduledAction<Env> {
  return {
    name: options.name,
    actor: 'async-handoff',
    async run(env) {
      await exerciseAsyncHandoff({ ...options, env });
      return { mutationCount: options.mutations.length };
    },
  };
}
