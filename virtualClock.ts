import type { ChoiceStream } from './choiceStream';
import type { ScheduledAction } from './scheduler';

/**
 * Transport-agnostic virtual clock boundary.
 *
 * Allows elapsed time to become a first-class, shrinkable action alongside
 * domain commands and FaultBus network faults.
 */
export interface VirtualClock {
  now(): number;
  advanceBy(ms: number): Promise<void> | void;
  install?(): Promise<void> | void;
  dispose?(): Promise<void> | void;
}

export interface ManualVirtualClockOptions {
  startMs?: number;
  onAdvance?: (deltaMs: number, currentMs: number) => Promise<void> | void;
}

/** Pure in-process virtual clock with zero external timer dependencies. */
export function createManualVirtualClock(
  options: ManualVirtualClockOptions = {},
): VirtualClock {
  let current = options.startMs ?? 0;
  return {
    now: () => current,
    async advanceBy(ms: number) {
      if (ms < 0) throw new RangeError(`Cannot advance clock by negative ms: ${ms}`);
      current += ms;
      if (options.onAdvance) {
        await options.onAdvance(ms, current);
      }
    },
  };
}

export interface JestTimerLike {
  useFakeTimers(): unknown;
  useRealTimers(): unknown;
  setSystemTime?(now: number | Date): unknown;
  advanceTimersByTime(ms: number): unknown;
  advanceTimersByTimeAsync?(ms: number): Promise<unknown>;
}

/**
 * Wraps Jest fake timers as a `VirtualClock` so React hooks/components with real
 * `setTimeout` / `Date.now()` grace periods (e.g. handoff timeouts, debounce timers)
 * can be driven deterministically by `runProperty` and shrunk to exact ms boundaries.
 */
export function createJestVirtualClock(
  jestApi: JestTimerLike,
  startMs = 1_700_000_000_000,
  wrapAdvance?: (run: () => Promise<void> | void) => Promise<void> | void,
): VirtualClock {
  let current = startMs;
  let installed = false;

  return {
    now: () => current,
    install() {
      if (installed) return;
      installed = true;
      jestApi.useFakeTimers();
      jestApi.setSystemTime?.(current);
    },
    async advanceBy(ms: number) {
      if (ms < 0) throw new RangeError(`Cannot advance clock by negative ms: ${ms}`);
      current += ms;
      const tick = async () => {
        if (typeof jestApi.advanceTimersByTimeAsync === 'function') {
          await jestApi.advanceTimersByTimeAsync(ms);
        } else {
          jestApi.advanceTimersByTime(ms);
        }
      };
      if (wrapAdvance) {
        await wrapAdvance(tick);
      } else {
        await tick();
      }
    },
    dispose() {
      if (!installed) return;
      installed = false;
      jestApi.useRealTimers();
    },
  };
}

export interface AdvanceTimeActionOptions {
  name?: string;
  actor?: string;
  weight?: number;
  /** Minimum ms to advance (default `50`). */
  minMs?: number;
  /** Maximum ms to advance (default `5000`). */
  maxMs?: number;
  /** Quantization step in ms so shrinking explores meaningful boundaries quickly (default `50`). */
  stepMs?: number;
  /**
   * Optional explicit boundary milestones (e.g. `[200, 1500, 45000]`).
   * When provided, choices pick from these sorted values (index 0 = smallest).
   */
  milestonesMs?: readonly number[];
  /** Optional hook called right after advancing the clock (e.g. wrapping React `act()`). */
  afterAdvance?: (deltaMs: number, nowMs: number) => Promise<void> | void;
}

/**
 * Creates a first-class shrinkable `advance-time` action for `scheduler.ts`.
 *
 * Because `ChoiceStream` records bounded integers with `0` as the smallest duration,
 * `shrinkChoices` automatically binary-searches down to the minimum elapsed time
 * required to trigger a timer/expiry bug.
 */
export function createAdvanceTimeAction<Env>(
  getClock: (env: Env) => VirtualClock,
  options: AdvanceTimeActionOptions = {},
): ScheduledAction<Env> {
  const name = options.name ?? 'advance-time';
  const actor = options.actor ?? 'clock';
  const weight = options.weight ?? 1;
  const minMs = options.minMs ?? 50;
  const maxMs = options.maxMs ?? 5_000;
  const stepMs = Math.max(1, options.stepMs ?? 50);
  const sortedMilestones = options.milestonesMs
    ? [...options.milestonesMs].sort((a, b) => a - b)
    : undefined;

  return {
    name,
    actor,
    weight,
    async run(env: Env, choices: ChoiceStream) {
      const clock = getClock(env);
      const deltaMs =
        sortedMilestones && sortedMilestones.length > 0
          ? choices.pick(sortedMilestones)
          : minMs +
            choices.int(0, Math.max(0, Math.floor((maxMs - minMs) / stepMs))) * stepMs;

      await clock.advanceBy(deltaMs);
      if (options.afterAdvance) {
        await options.afterAdvance(deltaMs, clock.now());
      }
      return { deltaMs, nowMs: clock.now() };
    },
  };
}
