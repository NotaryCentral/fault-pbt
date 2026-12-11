/**
 * Transport-agnostic types for the Stage 1 FaultBus & TemporalMonitor harness.
 *
 * Kept strictly free of domain or browser-runtime dependencies so the core
 * engine can drive both in-process memory transports (Jest/Vitest) and live
 * browser transports (Playwright/CDP).
 */

export type HttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'OPTIONS'
  | 'HEAD'
  | (string & {});

export type UrlMatcher = string | RegExp | ((url: string) => boolean);

export type TraceScalar = string | number | boolean;
export type TraceContext = Record<string, TraceScalar | null | undefined>;

export interface RequestSnapshot {
  url: string;
  method: HttpMethod;
  headers?: Record<string, string>;
  /** Parsed request payload when available (e.g. JSON body). */
  body?: unknown;
  /** Raw serialized request body when available. */
  rawBody?: string | null;
}

export interface ResponseSnapshot {
  status: number;
  ok: boolean;
  headers?: Record<string, string>;
  contentType?: string;
  body?: string | Buffer | Record<string, unknown> | unknown[] | null;
  /** Lazy JSON reader backed by the transport when available. */
  json?: () => Promise<any>;
  /** Lazy text reader backed by the transport when available. */
  text?: () => Promise<string>;
}

export interface SyntheticResponse {
  status?: number;
  contentType?: string;
  body?: string | Buffer | Record<string, unknown> | unknown[];
  headers?: Record<string, string>;
}

export type RequestPredicate = (request: RequestSnapshot) => boolean;

export type ResponseInspector = (
  request: RequestSnapshot,
  response: ResponseSnapshot,
) => Promise<void> | void;

export type FaultAction =
  | { type: 'pass' }
  | { type: 'abort'; errorCode?: string }
  | { type: 'respond'; response: SyntheticResponse }
  | { type: 'delay'; delayMs: number; then?: FaultAction }
  | {
      type: 'hold-request';
      /** Optional synthetic response served upon release; otherwise forwards upstream. */
      response?: SyntheticResponse;
      /** Optional tag to find/group this held exchange. */
      holdId?: string;
    }
  | {
      type: 'hold-response';
      /** Optional tag to find/group this held exchange. */
      holdId?: string;
      /**
       * Runs after the real upstream request commits and before holding the reply.
       * Throw to mark the exchange as failed and abort delivery.
       */
      inspect?: ResponseInspector;
      /**
       * Default disposition when `release()` is called without an override.
       * - `'deliver'` (default): fulfills client with the real upstream response.
       * - `'lose'`: aborts client delivery after real server commit (lost ACK).
       */
      onRelease?: 'deliver' | 'lose';
      /** Error code used when losing the response. */
      errorCode?: string;
    }
  | {
      type: 'lose-response';
      /** Runs after the real upstream request commits and before dropping the reply. */
      inspect?: ResponseInspector;
      errorCode?: string;
    }
  | {
      type: 'sequence';
      /** Executes step[0] on hit 1, step[1] on hit 2, etc. */
      steps: FaultAction[];
      /** If true, keeps repeating the last step after exhausting the sequence; otherwise passes through. */
      repeatLast?: boolean;
    };

export interface FaultRule {
  id: string;
  /** URL matcher (glob with * / **, substring, RegExp, or predicate). Omit to match all non-excluded URLs. */
  url?: UrlMatcher;
  /** HTTP method filter (case-insensitive). */
  method?: HttpMethod | HttpMethod[];
  /** Custom request predicate (e.g. inspecting JSON payload or headers). */
  when?: RequestPredicate;
  /** Fault action to execute when matched. */
  action: FaultAction;
  /** Maximum times this rule may fire before auto-disarming. Omit for persistent. */
  maxHits?: number;
  /** Probability in [0, 1] evaluated via FaultBus rng. Default 1 (deterministic). */
  probability?: number;
  /** Optional observer called whenever the rule matches (before action execution). */
  onMatch?: (request: RequestSnapshot) => void;
  /** Optional hook called if an inspector or upstream call fails. */
  onError?: (error: Error, request: RequestSnapshot) => void;
  /** Whether this rule is active. Default true. */
  enabled?: boolean;
  /** Short human-readable label for traces and logs. */
  description?: string;
}

export interface UpstreamResponseHandle {
  snapshot: ResponseSnapshot;
  deliver(): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Minimal transport boundary implemented by Playwright, Fetch, or in-memory drivers.
 */
export interface FaultTransport {
  /** Pass to the next route handler / downstream mock. */
  fallback(): Promise<void>;
  /** Continue directly to the upstream network. */
  continue(): Promise<void>;
  /** Abort the network exchange with an error. */
  abort(errorCode?: string): Promise<void>;
  /** Fulfill the request with a synthetic response without contacting upstream. */
  fulfill(response: SyntheticResponse): Promise<void>;
  /**
   * Forward the real request upstream and return a handle to deliver or dispose its response.
   * When `inspect` is provided, it is invoked immediately upon upstream resolution.
   */
  fetchUpstream(
    inspect?: (snapshot: ResponseSnapshot) => Promise<void> | void,
  ): Promise<UpstreamResponseHandle>;
}

export type FaultEventKind =
  | 'matched'
  | 'aborted'
  | 'responded'
  | 'delayed'
  | 'request-held'
  | 'request-released'
  | 'request-aborted'
  | 'response-held'
  | 'response-released'
  | 'response-lost'
  | 'error';

export interface FaultEvent {
  seq: number;
  timestamp: number;
  ruleId: string;
  kind: FaultEventKind;
  method: string;
  url: string;
  status?: number;
  delayMs?: number;
  detail?: string;
}

export interface HeldExchange {
  readonly id: string;
  readonly ruleId: string;
  readonly holdId?: string;
  readonly phase: 'request' | 'response';
  readonly request: RequestSnapshot;
  readonly response?: ResponseSnapshot;
  readonly createdAt: number;
  readonly settled: boolean;
  /**
   * Release the held exchange.
   * - For `request` holds: delivers configured synthetic response or continues upstream.
   * - For `response` holds: delivers the real upstream response (or loses it if rule default is `'lose'`).
   */
  release(override?: 'deliver' | 'lose' | SyntheticResponse): Promise<void>;
  /** Abort the held exchange (network drop or lost ACK). */
  abort(errorCode?: string): Promise<void>;
}

export interface FaultDecision {
  matched: boolean;
  ruleId?: string;
  actionType: FaultAction['type'];
  error?: Error;
}
