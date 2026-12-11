/**
 * Deterministic, replayable, span-annotated choice stream (Conjecture-style).
 *
 * Every nondeterministic decision in a stateful property test—actor selection,
 * action choice, input generation, and fault scheduling—draws a bounded integer
 * from one flat `number[]` buffer. Recording bounded values (0 = simplest)
 * makes shrinking monotonic, and recording step spans enables O(log N)
 * delta-debugging across whole steps.
 */

export interface ChoiceSpan {
  label: string;
  start: number;
  end: number;
  depth: number;
}

export interface ChoiceRecording {
  seed: number;
  choices: number[];
  spans: ChoiceSpan[];
}

export interface WeightedChoice<T> {
  weight: number;
  value: T;
}

export class ChoiceStreamExhaustedError extends Error {
  constructor(message = 'Choice stream exhausted during replay') {
    super(message);
    this.name = 'ChoiceStreamExhaustedError';
  }
}

/** Fast, deterministic 32-bit PRNG (Mulberry32). */
export function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

export interface ChoiceStreamOptions {
  /** Seed for record mode. Default `1`. */
  seed?: number;
  /** When provided, replays these bounded decisions instead of drawing from PRNG. */
  replay?: readonly number[];
  /**
   * Behavior if replay reaches the end of `replay`:
   * - `'throw'` (default): throws `ChoiceStreamExhaustedError` so truncated shrink candidates stop cleanly.
   * - `'extend'`: falls back to deterministic PRNG draws after replay finishes.
   */
  onExhausted?: 'throw' | 'extend';
}

export class ChoiceStream {
  public readonly seed: number;
  public readonly isReplaying: boolean;
  private readonly rng: () => number;
  private readonly replayBuffer?: readonly number[];
  private readonly onExhausted: 'throw' | 'extend';
  private readonly recorded: number[] = [];
  private readonly recordedSpans: ChoiceSpan[] = [];
  private cursor = 0;
  private depth = 0;

  constructor(options: ChoiceStreamOptions = {}) {
    this.seed = (options.seed ?? 1) >>> 0;
    this.rng = createMulberry32(this.seed);
    this.replayBuffer = options.replay;
    this.isReplaying = options.replay !== undefined;
    this.onExhausted = options.onExhausted ?? 'throw';
  }

  /**
   * Draws an integer in `[0, maxInclusive]`, recording the bounded value so `0`
   * always represents the simplest choice during shrinking.
   */
  public drawBounded(maxInclusive: number): number {
    if (!Number.isInteger(maxInclusive) || maxInclusive < 0) {
      throw new RangeError(`maxInclusive must be a non-negative integer, got ${maxInclusive}`);
    }
    if (maxInclusive === 0) {
      // Still consume/record a 0 slot so replay positions stay aligned if ranges vary.
      const value = this.readNext(1);
      return value === 0 ? 0 : 0;
    }
    return this.readNext(maxInclusive + 1);
  }

  /** Draws an integer in `[min, max]` inclusive. `min` corresponds to choice `0`. */
  public int(min: number, max: number): number {
    if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) {
      throw new RangeError(`Invalid integer range [${min}, ${max}]`);
    }
    const offset = this.drawBounded(max - min);
    return min + offset;
  }

  /** Draws a boolean (`false` = choice `0`, `true` = choice `1`). */
  public bool(trueProbability = 0.5): boolean {
    if (this.replayBuffer !== undefined && this.cursor < this.replayBuffer.length) {
      const raw = this.replayBuffer[this.cursor++];
      const bounded = raw <= 0 ? 0 : 1;
      this.recorded.push(bounded);
      return bounded === 1;
    }
    if (this.replayBuffer !== undefined && this.onExhausted === 'throw') {
      throw new ChoiceStreamExhaustedError();
    }
    const clamped = Math.max(0, Math.min(1, trueProbability));
    const value = this.rng() < clamped ? 1 : 0;
    this.recorded.push(value);
    return value === 1;
  }

  /** Draws a floating-point number in `[min, max)` with bounded precision (default 1000 steps). */
  public float(min = 0, max = 1, resolution = 1000): number {
    const step = this.drawBounded(Math.max(1, resolution) - 1);
    return min + (step / Math.max(1, resolution)) * (max - min);
  }

  /** Picks one element from a non-empty array (`items[0]` = choice `0`). */
  public pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new Error('Cannot pick from an empty array');
    }
    const idx = this.drawBounded(items.length - 1);
    return items[idx];
  }

  /**
   * Picks one element according to positive weights during recording.
   * Records the chosen array index so shrinking and replay remain independent
   * of dynamic weights (e.g. novelty exploration bonuses).
   */
  public weighted<T>(items: readonly WeightedChoice<T>[]): T {
    if (items.length === 0) {
      throw new Error('Cannot pick weighted choice from an empty array');
    }

    if (this.replayBuffer !== undefined && this.cursor < this.replayBuffer.length) {
      const raw = this.replayBuffer[this.cursor++];
      const idx = raw >= 0 && raw < items.length ? raw : Math.abs(raw) % items.length;
      this.recorded.push(idx);
      return items[idx].value;
    }
    if (this.replayBuffer !== undefined && this.onExhausted === 'throw') {
      throw new ChoiceStreamExhaustedError();
    }

    let totalWeight = 0;
    for (const item of items) {
      totalWeight += Math.max(0, item.weight);
    }

    let chosenIdx = 0;
    if (totalWeight <= 0) {
      chosenIdx = Math.floor(this.rng() * items.length);
    } else {
      let target = this.rng() * totalWeight;
      chosenIdx = items.length - 1;
      for (let i = 0; i < items.length; i++) {
        const w = Math.max(0, items[i].weight);
        if (w <= 0) continue;
        if (target < w) {
          chosenIdx = i;
          break;
        }
        target -= w;
      }
    }

    this.recorded.push(chosenIdx);
    return items[chosenIdx].value;
  }

  /** Returns a `() => number` RNG function backed by this stream (compatible with `FaultBus`). */
  public asRng(resolution = 10_000): () => number {
    return () => this.float(0, 1, resolution);
  }

  /** Wraps a synchronous block in a recorded span for span-aware shrinking. */
  public span<T>(label: string, fn: () => T): T {
    const start = this.recorded.length;
    const depth = this.depth;
    this.depth += 1;
    try {
      return fn();
    } finally {
      this.depth -= 1;
      this.recordedSpans.push({
        label,
        start,
        end: this.recorded.length,
        depth,
      });
    }
  }

  /** Wraps an asynchronous block in a recorded span for span-aware shrinking. */
  public async spanAsync<T>(label: string, fn: () => Promise<T> | T): Promise<T> {
    const start = this.recorded.length;
    const depth = this.depth;
    this.depth += 1;
    try {
      return await fn();
    } finally {
      this.depth -= 1;
      this.recordedSpans.push({
        label,
        start,
        end: this.recorded.length,
        depth,
      });
    }
  }

  public snapshot(): ChoiceRecording {
    return {
      seed: this.seed,
      choices: [...this.recorded],
      spans: this.recordedSpans.map((span) => ({ ...span })),
    };
  }

  public get length(): number {
    return this.recorded.length;
  }

  private readNext(range: number): number {
    if (this.replayBuffer !== undefined) {
      if (this.cursor < this.replayBuffer.length) {
        const raw = this.replayBuffer[this.cursor++];
        const value = raw >= 0 && raw < range ? raw : Math.abs(raw) % range;
        this.recorded.push(value);
        return value;
      }
      if (this.onExhausted === 'throw') {
        throw new ChoiceStreamExhaustedError();
      }
    }
    const drawn = Math.floor(this.rng() * range);
    this.recorded.push(drawn);
    return drawn;
  }
}
