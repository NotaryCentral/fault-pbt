import type { ChoiceStream } from './choiceStream';
import { dispatchThroughFaultBus, type FaultBus } from './faultBus';
import type {
  RunContext,
  ScheduledAction,
  StatefulSpec,
  StepContext,
} from './scheduler';
import type { TemporalProperty } from './temporal';
import type {
  RequestSnapshot,
  SyntheticResponse,
  TraceContext,
} from './types';

/**
 * A portable domain command executed identically by an in-process driver
 * (Jest/Vitest) and a live browser driver (Playwright/CDP).
 */
export interface DriverCommand<
  Type extends string = string,
  Payload extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly type: Type;
  readonly actor?: string;
  readonly payload: Payload;
}

/**
 * Execution boundary implemented once per speed tier (e.g. `memory` for PR CI,
 * `browser` for Playwright smoke / nightly fuzzing).
 */
export interface TestDriver<Cmd extends DriverCommand, Obs> {
  readonly kind: 'memory' | 'browser' | (string & {});
  readonly faultBus: FaultBus;
  setup?(ctx: RunContext): Promise<void> | void;
  teardown?(ctx: RunContext): Promise<void> | void;
  execute(
    command: Cmd,
    ctx: StepContext,
  ): Promise<TraceContext | void> | TraceContext | void;
  observe(ctx: RunContext): Promise<Obs> | Obs;
}

export type DriverFactory<Cmd extends DriverCommand, Obs> = (
  ctx: RunContext,
) => Promise<TestDriver<Cmd, Obs>> | TestDriver<Cmd, Obs>;

export interface PortableAction<Cmd extends DriverCommand, Obs> {
  readonly name: string;
  readonly actor?: string;
  readonly weight?: number;
  /**
   * Builds either:
   * - a `DriverCommand` (`{ type, payload }`) to be executed by the active `TestDriver`, OR
   * - a direct `FaultBus` / environment-free fault step returning optional `TraceContext`.
   */
  build(
    choices: ChoiceStream,
    obs: Obs,
    faultBus: FaultBus,
  ): Promise<Cmd | TraceContext | void> | Cmd | TraceContext | void;
}

/**
 * Driver-independent property specification.
 *
 * Defines domain commands, fault actions, state hashing, and temporal invariants
 * once—without importing Playwright, React Testing Library, or DOM selectors.
 */
export interface PortableSpec<Cmd extends DriverCommand, Obs> {
  readonly name: string;
  readonly traceTag?: string;
  commands(
    obs: Obs,
    faultBus: FaultBus,
    ctx: RunContext,
  ): readonly PortableAction<Cmd, Obs>[];
  properties: TemporalProperty<Obs>[];
  stateHash?(obs: Obs): string;
}

function isDriverCommand<Cmd extends DriverCommand>(value: unknown): value is Cmd {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string' &&
    'payload' in value &&
    typeof (value as { payload?: unknown }).payload === 'object' &&
    (value as { payload?: unknown }).payload !== null
  );
}

/**
 * Binds a driver-independent `PortableSpec` to a specific `TestDriver` factory,
 * producing a `StatefulSpec` ready for `runProperty` / `checkProperty`.
 *
 * Because all decisions come from the same `PortableSpec` action order and
 * `ChoiceStream`, a failing `shrunkChoices` array discovered on a fast `memory`
 * driver can be replayed verbatim on a `browser` driver.
 */
export function bindDriver<Cmd extends DriverCommand, Obs>(
  spec: PortableSpec<Cmd, Obs>,
  createDriver: DriverFactory<Cmd, Obs>,
): StatefulSpec<TestDriver<Cmd, Obs>, Obs> {
  return {
    name: spec.name,
    traceTag: spec.traceTag,
    setup: async (ctx) => {
      const driver = await createDriver(ctx);
      if (driver.setup) {
        await driver.setup(ctx);
      }
      return driver;
    },
    teardown: async (driver, ctx) => {
      try {
        if (driver.teardown) {
          await driver.teardown(ctx);
        }
      } finally {
        await driver.faultBus.dispose();
      }
    },
    observe: (driver, ctx) => driver.observe(ctx),
    stateHash: spec.stateHash,
    properties: spec.properties,
    actions: (driver, obs, ctx): readonly ScheduledAction<TestDriver<Cmd, Obs>>[] => {
      const portableActions = spec.commands(obs, driver.faultBus, ctx);
      return portableActions.map((portable) => ({
        name: portable.name,
        actor: portable.actor,
        weight: portable.weight,
        run: async (activeDriver, choices, stepCtx) => {
          const built = await portable.build(choices, obs, activeDriver.faultBus);
          if (isDriverCommand<Cmd>(built)) {
            const execCtx = await activeDriver.execute(built, stepCtx);
            const payloadScalars: TraceContext = {};
            for (const [k, v] of Object.entries(built.payload)) {
              if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
                payloadScalars[k] = v;
              }
            }
            return { ...payloadScalars, ...(execCtx ?? {}) };
          }
          return built;
        },
      }));
    },
  };
}

export interface FetchLikeResponse {
  ok: boolean;
  status: number;
  headers: {
    get(name: string): string | null;
  };
  text(): Promise<string>;
  json(): Promise<any>;
}

export type FetchLike = (
  input: string | URL | { url: string },
  init?: {
    method?: string;
    headers?: Record<string, string> | [string, string][] | { forEach?: unknown };
    body?: string | null;
  },
) => Promise<FetchLikeResponse>;

function extractHeaders(
  raw: Record<string, string> | [string, string][] | { forEach?: unknown } | undefined,
): Record<string, string> | undefined {
  if (!raw) return undefined;
  if (Array.isArray(raw)) {
    const out: Record<string, string> = {};
    for (const [k, v] of raw) out[k] = v;
    return out;
  }
  if (typeof (raw as { forEach?: unknown }).forEach === 'function') {
    const out: Record<string, string> = {};
    (raw as { forEach: (cb: (value: string, key: string) => void) => void }).forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  return { ...(raw as Record<string, string>) };
}

/**
 * Wraps an in-process upstream handler in a browser-compatible `fetch()` function
 * backed by `FaultBus`.
 *
 * Lets real React hooks / services / components run in Jest against the exact same
 * `FaultBus` rules (500s, aborts, malformed JSON, held/lost ACKs) used in Playwright.
 */
export function createFetchFaultInterceptor(
  bus: FaultBus,
  upstreamHandler: (request: RequestSnapshot) => Promise<SyntheticResponse> | SyntheticResponse,
): FetchLike {
  return async (input, init = {}) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const method = (init.method ?? 'GET').toUpperCase();
    const rawBody = typeof init.body === 'string' ? init.body : null;
    let body: unknown;
    if (rawBody !== null) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
    }

    const request: RequestSnapshot = {
      url,
      method,
      headers: extractHeaders(init.headers),
      body,
      rawBody,
    };

    const outcome = await dispatchThroughFaultBus(bus, request, upstreamHandler);
    if (outcome.aborted) {
      throw new TypeError(`Network request failed (${outcome.errorCode ?? 'failed'})`);
    }

    const status = outcome.status ?? 200;
    const rawResponseText =
      outcome.body === undefined || outcome.body === null
        ? ''
        : typeof outcome.body === 'string'
          ? outcome.body
          : Buffer.isBuffer(outcome.body)
            ? outcome.body.toString('utf8')
            : JSON.stringify(outcome.body);

    const normalizedHeaders = new Map<string, string>();
    if (outcome.contentType) {
      normalizedHeaders.set('content-type', outcome.contentType);
    }
    if (outcome.headers) {
      for (const [k, v] of Object.entries(outcome.headers)) {
        normalizedHeaders.set(k.toLowerCase(), v);
      }
    }

    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (name: string) => normalizedHeaders.get(name.toLowerCase()) ?? null,
      },
      async text() {
        return rawResponseText;
      },
      async json() {
        return JSON.parse(rawResponseText);
      },
    };
  };
}
