import type { TraceContext, TraceScalar } from './types';

export type CheckOutcome =
  | boolean
  | {
      ok: boolean;
      reason?: string;
      context?: TraceContext;
    };

export type StatePredicate<S> = (state: S) => CheckOutcome;

export interface TemporalPropertyOptions {
  /** Machine-readable kebab-case failure reason tag (causal-pipeline-tracing). */
  reason?: string;
}

export interface EventuallyOptions extends TemporalPropertyOptions {
  /** Maximum observation steps allowed before the obligation times out. */
  withinSteps?: number;
  /** Maximum wall-clock milliseconds allowed before the obligation times out. */
  withinMs?: number;
}

export type TemporalProperty<S> =
  | {
      kind: 'always';
      name: string;
      predicate: StatePredicate<S>;
      reason: string;
    }
  | {
      kind: 'eventually';
      name: string;
      predicate: StatePredicate<S>;
      reason: string;
      withinSteps?: number;
      withinMs?: number;
    }
  | {
      kind: 'response';
      name: string;
      triggerName: string;
      trigger: StatePredicate<S>;
      goal: StatePredicate<S>;
      reason: string;
      withinSteps?: number;
      withinMs?: number;
    };

export interface TemporalViolation {
  property: string;
  kind: TemporalProperty<unknown>['kind'];
  step: number;
  timestamp: number;
  reason: string;
  context: TraceContext;
  triggeredAtStep?: number;
}

export interface PendingObligation {
  property: string;
  kind: 'eventually' | 'response';
  triggeredAtStep: number;
  triggeredAtMs: number;
  withinSteps?: number;
  withinMs?: number;
  reason: string;
}

export interface ObserveMetadata {
  label?: string;
  context?: TraceContext;
}

export interface ObserveResult {
  step: number;
  ok: boolean;
  newViolations: TemporalViolation[];
  pendingObligations: number;
}

export interface TemporalReport {
  ok: boolean;
  steps: number;
  violations: TemporalViolation[];
  pendingObligations: PendingObligation[];
  traceLines: string[];
  causalSummary: string;
}

export interface TemporalMonitorOptions {
  /** Subsystem tag used in `[<TAG>-TRACE]` lines. Default `'TEMPORAL'`. */
  traceTag?: string;
  /** If true, `observe()` throws `TemporalViolationError` on the first violation. */
  failFast?: boolean;
  /** Maximum trace lines retained in memory. Default 240. */
  maxTraceEntries?: number;
  /** Injectable clock for deterministic testing. Default `Date.now`. */
  now?: () => number;
  /** Injectable sleeper for deterministic async convergence tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface WaitForOptions {
  timeoutMs?: number;
  intervalMs?: number | number[];
  message?: string;
  /** Optional label recorded on poll observations. */
  label?: string;
}

function toKebabReason(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'invariant-violated';
}

function normalizeOutcome(
  result: CheckOutcome,
  defaultReason: string,
): { ok: boolean; reason: string; context: TraceContext } {
  if (typeof result === 'boolean') {
    return { ok: result, reason: defaultReason, context: {} };
  }
  return {
    ok: result.ok,
    reason: result.reason ? toKebabReason(result.reason) : defaultReason,
    context: result.context ?? {},
  };
}

function formatTraceContext(context: TraceContext, maxFields = 4): string {
  const entries: Array<[string, TraceScalar]> = [];
  for (const [key, value] of Object.entries(context)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      entries.push([key, value]);
      if (entries.length >= maxFields) break;
    }
  }
  if (entries.length === 0) return '';
  return ' | ' + entries.map(([k, v]) => `${k}=${v}`).join(' | ');
}

/** Invariant that must hold on every observed state. */
export function always<S>(
  name: string,
  predicate: StatePredicate<S>,
  options: TemporalPropertyOptions = {},
): TemporalProperty<S> {
  return {
    kind: 'always',
    name,
    predicate,
    reason: options.reason ? toKebabReason(options.reason) : toKebabReason(`${name}-violated`),
  };
}

/** Safety property that must never become true on any observed state. */
export function never<S>(
  name: string,
  predicate: StatePredicate<S>,
  options: TemporalPropertyOptions = {},
): TemporalProperty<S> {
  return always(
    name,
    (state) => {
      const outcome = normalizeOutcome(predicate(state), toKebabReason(name));
      return { ok: !outcome.ok, reason: outcome.reason, context: outcome.context };
    },
    { reason: options.reason ?? toKebabReason(`forbidden-${name}`) },
  );
}

/** Liveness property that must become true within an optional step/time bound or before finalize(). */
export function eventually<S>(
  name: string,
  predicate: StatePredicate<S>,
  options: EventuallyOptions = {},
): TemporalProperty<S> {
  return {
    kind: 'eventually',
    name,
    predicate,
    reason: options.reason ? toKebabReason(options.reason) : toKebabReason(`${name}-not-reached`),
    withinSteps: options.withinSteps,
    withinMs: options.withinMs,
  };
}

/**
 * Response property builder: whenever `trigger` holds, `goal` must eventually hold
 * within the specified step/time budget (or before `finalize()`).
 */
export function when<S>(triggerName: string, trigger: StatePredicate<S>) {
  return {
    thenEventually(
      name: string,
      goal: StatePredicate<S>,
      options: EventuallyOptions = {},
    ): TemporalProperty<S> {
      return {
        kind: 'response',
        name,
        triggerName,
        trigger,
        goal,
        reason: options.reason
          ? toKebabReason(options.reason)
          : toKebabReason(`${name}-not-satisfied`),
        withinSteps: options.withinSteps,
        withinMs: options.withinMs,
      };
    },
  };
}

export class TemporalViolationError extends Error {
  readonly report: TemporalReport;
  readonly violations: TemporalViolation[];

  constructor(message: string, report: TemporalReport) {
    super(message);
    this.name = 'TemporalViolationError';
    this.report = report;
    this.violations = report.violations;
  }
}

interface InternalObligation<S> extends PendingObligation {
  predicate: StatePredicate<S>;
}

/**
 * Continuous temporal invariant monitor and fail-fast convergence helper.
 *
 * Works step-by-step (in-process PBT / command loops) AND asynchronously
 * (`waitFor`), replacing ad-hoc `expect.poll()` loops while checking all
 * registered `always`/`never` safety invariants on every poll tick.
 */
export class TemporalMonitor<S> {
  private readonly properties: TemporalProperty<S>[] = [];
  private readonly violations: TemporalViolation[] = [];
  private readonly openObligations: InternalObligation<S>[] = [];
  private readonly eventuallySatisfied = new Set<string>();
  private readonly eventuallyStarted = new Map<string, { step: number; ms: number }>();
  private readonly traceLines: string[] = [];
  private readonly traceTag: string;
  private readonly failFast: boolean;
  private readonly maxTraceEntries: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private stepCount = 0;

  constructor(properties: TemporalProperty<S>[] = [], options: TemporalMonitorOptions = {}) {
    this.traceTag = options.traceTag ?? 'TEMPORAL';
    this.failFast = options.failFast ?? false;
    this.maxTraceEntries = options.maxTraceEntries ?? 240;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.add(...properties);
  }

  add(...properties: TemporalProperty<S>[]): this {
    for (const property of properties) {
      this.properties.push(property);
    }
    return this;
  }

  get steps(): number {
    return this.stepCount;
  }

  getViolations(): readonly TemporalViolation[] {
    return [...this.violations];
  }

  getPendingObligations(): PendingObligation[] {
    const pending: PendingObligation[] = this.openObligations.map(
      ({ predicate: _predicate, ...rest }) => ({ ...rest }),
    );
    for (const prop of this.properties) {
      if (prop.kind !== 'eventually' || this.eventuallySatisfied.has(prop.name)) continue;
      const started = this.eventuallyStarted.get(prop.name);
      pending.push({
        property: prop.name,
        kind: 'eventually',
        triggeredAtStep: started?.step ?? 0,
        triggeredAtMs: started?.ms ?? this.now(),
        withinSteps: prop.withinSteps,
        withinMs: prop.withinMs,
        reason: prop.reason,
      });
    }
    return pending;
  }

  /**
   * Records a new state observation, evaluates all safety invariants and liveness
   * obligations, and updates the bounded causal trace.
   */
  observe(state: S, meta: ObserveMetadata = {}): ObserveResult {
    this.stepCount += 1;
    const step = this.stepCount;
    const timestamp = this.now();
    const newViolations: TemporalViolation[] = [];

    for (const prop of this.properties) {
      if (prop.kind === 'always') {
        const outcome = normalizeOutcome(prop.predicate(state), prop.reason);
        if (!outcome.ok) {
          const violation: TemporalViolation = {
            property: prop.name,
            kind: 'always',
            step,
            timestamp,
            reason: outcome.reason,
            context: { ...meta.context, ...outcome.context },
          };
          this.violations.push(violation);
          newViolations.push(violation);
        }
      } else if (prop.kind === 'eventually') {
        if (!this.eventuallyStarted.has(prop.name)) {
          this.eventuallyStarted.set(prop.name, { step, ms: timestamp });
        }
        if (!this.eventuallySatisfied.has(prop.name)) {
          const outcome = normalizeOutcome(prop.predicate(state), prop.reason);
          if (outcome.ok) {
            this.eventuallySatisfied.add(prop.name);
          } else {
            const started = this.eventuallyStarted.get(prop.name)!;
            const stepsElapsed = step - started.step;
            const msElapsed = timestamp - started.ms;
            const stepExpired = prop.withinSteps !== undefined && stepsElapsed >= prop.withinSteps;
            const msExpired = prop.withinMs !== undefined && msElapsed >= prop.withinMs;
            if (stepExpired || msExpired) {
              const violation: TemporalViolation = {
                property: prop.name,
                kind: 'eventually',
                step,
                timestamp,
                triggeredAtStep: started.step,
                reason: outcome.reason,
                context: {
                  stepsElapsed,
                  msElapsed,
                  ...meta.context,
                  ...outcome.context,
                },
              };
              this.violations.push(violation);
              newViolations.push(violation);
              // Mark satisfied to avoid emitting duplicate deadline violations every subsequent step.
              this.eventuallySatisfied.add(prop.name);
            }
          }
        }
      } else if (prop.kind === 'response') {
        const triggered = normalizeOutcome(prop.trigger(state), prop.triggerName);
        if (triggered.ok) {
          // Coalesce if an identical response obligation is already open from an earlier trigger
          // only when not yet satisfied? Keep distinct pending triggers unless already open at this step,
          // and evaluate goal immediately in case trigger & goal hold on the same state.
          const alreadyOpen = this.openObligations.some(
            (ob) => ob.property === prop.name && ob.triggeredAtStep === step,
          );
          if (!alreadyOpen) {
            this.openObligations.push({
              property: prop.name,
              kind: 'response',
              predicate: prop.goal,
              triggeredAtStep: step,
              triggeredAtMs: timestamp,
              withinSteps: prop.withinSteps,
              withinMs: prop.withinMs,
              reason: prop.reason,
            });
          }
        }
      }
    }

    // Evaluate all open response obligations against the current state.
    for (let i = this.openObligations.length - 1; i >= 0; i--) {
      const obligation = this.openObligations[i];
      const outcome = normalizeOutcome(obligation.predicate(state), obligation.reason);
      if (outcome.ok) {
        this.openObligations.splice(i, 1);
        continue;
      }
      const stepsElapsed = step - obligation.triggeredAtStep;
      const msElapsed = timestamp - obligation.triggeredAtMs;
      const stepExpired =
        obligation.withinSteps !== undefined && stepsElapsed >= obligation.withinSteps;
      const msExpired = obligation.withinMs !== undefined && msElapsed >= obligation.withinMs;
      if (stepExpired || msExpired) {
        const violation: TemporalViolation = {
          property: obligation.property,
          kind: 'response',
          step,
          timestamp,
          triggeredAtStep: obligation.triggeredAtStep,
          reason: outcome.reason,
          context: {
            triggeredAt: obligation.triggeredAtStep,
            stepsElapsed,
            msElapsed,
            ...meta.context,
            ...outcome.context,
          },
        };
        this.violations.push(violation);
        newViolations.push(violation);
        this.openObligations.splice(i, 1);
      }
    }

    if (newViolations.length > 0) {
      for (const v of newViolations) {
        this.pushTrace(
          `[${this.traceTag}-TRACE] ${step} [FAIL] reason=${v.reason}${formatTraceContext({
            property: v.property,
            kind: v.kind,
            ...v.context,
          })}`,
        );
      }
    } else if (meta.label) {
      this.pushTrace(
        `[${this.traceTag}-TRACE] ${step} [OK]${formatTraceContext({
          label: meta.label,
          pending: this.getPendingObligations().length,
          ...meta.context,
        })}`,
      );
    }

    if (this.failFast && newViolations.length > 0) {
      this.assertHealthy();
    }

    return {
      step,
      ok: newViolations.length === 0,
      newViolations,
      pendingObligations: this.getPendingObligations().length,
    };
  }

  /** Throws `TemporalViolationError` if any violation has been recorded so far. */
  assertHealthy(): void {
    if (this.violations.length === 0) return;
    const report = this.buildReport(false);
    throw new TemporalViolationError(report.causalSummary, report);
  }

  /**
   * Finalizes the trace: converts any unsatisfied `eventually` or open `when -> thenEventually`
   * obligations into violations and returns the complete report.
   */
  finalize(): TemporalReport {
    const timestamp = this.now();

    for (const prop of this.properties) {
      if (prop.kind !== 'eventually' || this.eventuallySatisfied.has(prop.name)) continue;
      const started = this.eventuallyStarted.get(prop.name);
      const violation: TemporalViolation = {
        property: prop.name,
        kind: 'eventually',
        step: this.stepCount,
        timestamp,
        triggeredAtStep: started?.step ?? 0,
        reason: prop.reason,
        context: {
          steps: this.stepCount,
          satisfied: false,
        },
      };
      this.violations.push(violation);
      this.eventuallySatisfied.add(prop.name);
      this.pushTrace(
        `[${this.traceTag}-TRACE] ${Math.max(1, this.stepCount)} [FAIL] reason=${violation.reason}${formatTraceContext({
          property: violation.property,
          kind: violation.kind,
          steps: this.stepCount,
        })}`,
      );
    }

    for (const obligation of this.openObligations.splice(0)) {
      const violation: TemporalViolation = {
        property: obligation.property,
        kind: 'response',
        step: this.stepCount,
        timestamp,
        triggeredAtStep: obligation.triggeredAtStep,
        reason: obligation.reason,
        context: {
          triggeredAt: obligation.triggeredAtStep,
          steps: this.stepCount,
          satisfied: false,
        },
      };
      this.violations.push(violation);
      this.pushTrace(
        `[${this.traceTag}-TRACE] ${Math.max(1, this.stepCount)} [FAIL] reason=${violation.reason}${formatTraceContext({
          property: violation.property,
          kind: violation.kind,
          triggeredAt: obligation.triggeredAtStep,
          steps: this.stepCount,
        })}`,
      );
    }

    return this.buildReport(true);
  }

  /** Finalizes the trace and throws `TemporalViolationError` if any violation occurred. */
  assertFinalized(): TemporalReport {
    const report = this.finalize();
    if (!report.ok) {
      throw new TemporalViolationError(report.causalSummary, report);
    }
    return report;
  }

  /**
   * Polls `sample()` until `goal(state)` becomes true, while evaluating all registered
   * `always`/`never` safety invariants on every single poll tick.
   *
   * Unlike plain `expect.poll()`, a safety violation fails fast immediately instead of
   * waiting for the full timeout.
   */
  async waitFor(
    sample: () => Promise<S> | S,
    goal: StatePredicate<S>,
    options: WaitForOptions = {},
  ): Promise<S> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const intervals = Array.isArray(options.intervalMs)
      ? options.intervalMs
      : [options.intervalMs ?? 50];
    const startedAt = this.now();
    let attempt = 0;
    let lastReason = toKebabReason(options.message ?? 'convergence-timeout');
    let lastContext: TraceContext = {};

    while (true) {
      const state = await sample();
      const observed = this.observe(state, {
        label: options.label,
      });

      if (!observed.ok) {
        this.assertHealthy();
      }

      const goalOutcome = normalizeOutcome(goal(state), lastReason);
      if (goalOutcome.ok) {
        return state;
      }

      lastReason = goalOutcome.reason;
      lastContext = goalOutcome.context;

      const elapsedMs = this.now() - startedAt;
      if (elapsedMs >= timeoutMs) {
        const violation: TemporalViolation = {
          property: options.message ?? 'waitFor',
          kind: 'eventually',
          step: this.stepCount,
          timestamp: this.now(),
          reason: lastReason,
          context: {
            timeoutMs,
            elapsedMs,
            attempts: attempt + 1,
            ...lastContext,
          },
        };
        this.violations.push(violation);
        this.pushTrace(
          `[${this.traceTag}-TRACE] ${Math.max(1, this.stepCount)} [FAIL] reason=${violation.reason}${formatTraceContext({
            timeoutMs,
            elapsedMs,
            attempts: attempt + 1,
          })}`,
        );
        const report = this.buildReport(false);
        const prefix = options.message ? `${options.message}: ` : '';
        throw new TemporalViolationError(`${prefix}${report.causalSummary}`, report);
      }

      const nextInterval = intervals[Math.min(attempt, intervals.length - 1)] ?? 50;
      const remaining = Math.max(0, timeoutMs - elapsedMs);
      await this.sleep(Math.min(nextInterval, remaining));
      attempt += 1;
    }
  }

  private pushTrace(line: string): void {
    this.traceLines.push(line);
    if (this.traceLines.length > this.maxTraceEntries) {
      this.traceLines.shift();
    }
  }

  private buildReport(finalized: boolean): TemporalReport {
    const pending = this.getPendingObligations();
    const ok = this.violations.length === 0 && (!finalized || pending.length === 0);
    const stepChain =
      this.stepCount <= 1
        ? String(Math.max(1, this.stepCount))
        : this.stepCount <= 6
          ? Array.from({ length: this.stepCount }, (_, i) => i + 1).join(' -> ')
          : `1 -> ... -> ${this.stepCount}`;

    const causalSummary = ok
      ? `[${this.traceTag}-TRACE] ${stepChain} [OK]${formatTraceContext({
          steps: this.stepCount,
          properties: this.properties.length,
        })}`
      : `[${this.traceTag}-TRACE] ${stepChain} [FAIL] reason=${this.violations[0]?.reason ?? 'temporal-violation'}${formatTraceContext({
          property: this.violations[0]?.property ?? 'unknown',
          atStep: this.violations[0]?.step ?? this.stepCount,
          violations: this.violations.length,
          ...this.violations[0]?.context,
        })}`;

    return {
      ok,
      steps: this.stepCount,
      violations: [...this.violations],
      pendingObligations: pending,
      traceLines: [...this.traceLines],
      causalSummary,
    };
  }
}

/**
 * Convenience helper for one-off fail-fast convergence with optional safety invariants.
 */
export async function waitUntil<S>(
  sample: () => Promise<S> | S,
  goal: StatePredicate<S>,
  options: WaitForOptions & {
    invariants?: TemporalProperty<S>[];
    traceTag?: string;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<S> {
  const monitor = new TemporalMonitor<S>(options.invariants ?? [], {
    traceTag: options.traceTag,
    failFast: true,
    now: options.now,
    sleep: options.sleep,
  });
  return monitor.waitFor(sample, goal, options);
}
