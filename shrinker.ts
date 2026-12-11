import type { ChoiceRecording, ChoiceSpan } from './choiceStream';

export interface ShrinkEvalResult {
  /** True if the candidate choice buffer still reproduces the failure. */
  failed: boolean;
  /** Optional failure signature (e.g. violation reason) for `sameFailureOnly`. */
  failureKey?: string;
  /** Fresh recording captured from replaying this candidate (gives updated spans & trimmed length). */
  recording?: ChoiceRecording;
}

export type ShrinkEvaluator = (
  choices: readonly number[],
) => Promise<ShrinkEvalResult> | ShrinkEvalResult;

export interface ShrinkOptions {
  /** Maximum candidate evaluations during shrinking. Default `120`. */
  maxAttempts?: number;
  /**
   * When true (default) and `targetFailureKey` is set, only accepts shrunk
   * candidates that fail with the same `failureKey`.
   */
  sameFailureOnly?: boolean;
  /** Failure signature from the original failing episode. */
  targetFailureKey?: string;
}

export interface ShrinkResult {
  originalChoices: number[];
  shrunkChoices: number[];
  originalSpans: ChoiceSpan[];
  shrunkSpans: ChoiceSpan[];
  originalSteps: number;
  shrunkSteps: number;
  attempts: number;
  improved: boolean;
}

function topLevelSpans(spans: readonly ChoiceSpan[]): ChoiceSpan[] {
  return spans
    .filter((s) => s.depth === 0 && s.end > s.start)
    .sort((a, b) => a.start - b.start);
}

function removeSpanRanges(choices: readonly number[], ranges: readonly ChoiceSpan[]): number[] {
  if (ranges.length === 0) return [...choices];
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const out: number[] = [];
  let cursor = 0;
  for (const r of sorted) {
    if (r.start > cursor) {
      for (let i = cursor; i < r.start && i < choices.length; i++) {
        out.push(choices[i]);
      }
    }
    cursor = Math.max(cursor, r.end);
  }
  for (let i = cursor; i < choices.length; i++) {
    out.push(choices[i]);
  }
  return out;
}

function isBetter(candidate: readonly number[], best: readonly number[]): boolean {
  if (candidate.length !== best.length) {
    return candidate.length < best.length;
  }
  for (let i = 0; i < candidate.length; i++) {
    if (candidate[i] !== best[i]) {
      return candidate[i] < best[i];
    }
  }
  return false;
}

function choiceKey(choices: readonly number[]): string {
  return choices.join(',');
}

/**
 * Multi-pass choice-stream shrinker:
 * 1. Span-level delta-debugging (ddmin) removes large blocks of redundant steps in O(log N).
 * 2. Greedy single-span removal eliminates remaining unnecessary steps.
 * 3. Element-wise binary search toward 0 simplifies remaining values (IDs, indices, faults).
 */
export async function shrinkChoices(
  initial: ChoiceRecording,
  evaluate: ShrinkEvaluator,
  options: ShrinkOptions = {},
): Promise<ShrinkResult> {
  const maxAttempts = options.maxAttempts ?? 120;
  const sameFailureOnly = options.sameFailureOnly ?? true;
  const targetKey = options.targetFailureKey;

  let best: ChoiceRecording = {
    seed: initial.seed,
    choices: [...initial.choices],
    spans: initial.spans.map((s) => ({ ...s })),
  };

  const originalChoices = [...initial.choices];
  const originalSpans = initial.spans.map((s) => ({ ...s }));
  const originalSteps = topLevelSpans(originalSpans).length;

  const seen = new Set<string>([choiceKey(best.choices)]);
  let attempts = 0;

  const tryCandidate = async (candidate: number[]): Promise<boolean> => {
    if (attempts >= maxAttempts) return false;
    const key = choiceKey(candidate);
    if (seen.has(key)) return false;
    seen.add(key);

    attempts += 1;
    const res = await evaluate(candidate);
    if (!res.failed) return false;
    if (sameFailureOnly && targetKey && res.failureKey && res.failureKey !== targetKey) {
      return false;
    }

    const nextChoices = res.recording ? [...res.recording.choices] : candidate;
    if (isBetter(nextChoices, best.choices)) {
      best = res.recording
        ? {
            seed: res.recording.seed,
            choices: nextChoices,
            spans: res.recording.spans.map((s) => ({ ...s })),
          }
        : {
            seed: best.seed,
            choices: nextChoices,
            spans: [],
          };
      seen.add(choiceKey(best.choices));
      return true;
    }
    return false;
  };

  // Pass 1: Delta-debugging (ddmin) over top-level spans.
  let granularity = 2;
  while (attempts < maxAttempts) {
    const spans = topLevelSpans(best.spans);
    if (spans.length <= 1) break;

    const chunkSize = Math.max(1, Math.ceil(spans.length / granularity));
    let reduced = false;

    for (let offset = 0; offset < spans.length && attempts < maxAttempts; offset += chunkSize) {
      const chunk = spans.slice(offset, offset + chunkSize);
      const candidate = removeSpanRanges(best.choices, chunk);
      if (await tryCandidate(candidate)) {
        reduced = true;
        break;
      }
    }

    if (reduced) {
      granularity = Math.max(2, granularity - 1);
      continue;
    }

    if (chunkSize === 1) break;
    granularity = Math.min(spans.length, granularity * 2);
  }

  // Pass 2: Greedy single-span deletion from back to front (catches trailing or now-redundant steps).
  let changed = true;
  while (changed && attempts < maxAttempts) {
    changed = false;
    const spans = topLevelSpans(best.spans);
    for (let i = spans.length - 1; i >= 0 && attempts < maxAttempts; i--) {
      const candidate = removeSpanRanges(best.choices, [spans[i]]);
      if (await tryCandidate(candidate)) {
        changed = true;
        break;
      }
    }
  }

  // Fallback prefix/slice deletion if no span metadata was recorded.
  if (topLevelSpans(best.spans).length === 0 && best.choices.length > 1) {
    let chunkSize = Math.floor(best.choices.length / 2);
    while (chunkSize >= 1 && attempts < maxAttempts) {
      let reduced = false;
      for (let i = 0; i < best.choices.length && attempts < maxAttempts; i += chunkSize) {
        const candidate = [
          ...best.choices.slice(0, i),
          ...best.choices.slice(i + chunkSize),
        ];
        if (await tryCandidate(candidate)) {
          reduced = true;
          break;
        }
      }
      if (!reduced) {
        chunkSize = Math.floor(chunkSize / 2);
      }
    }
  }

  // Pass 3: Monotonic value minimization toward 0 for each surviving choice slot.
  for (let i = 0; i < best.choices.length && attempts < maxAttempts; i++) {
    const currentVal = best.choices[i];
    if (currentVal <= 0) continue;

    // Fast path: try 0 directly.
    const zeroCandidate = [...best.choices];
    zeroCandidate[i] = 0;
    if (await tryCandidate(zeroCandidate)) {
      continue;
    }

    // Binary search in (0, currentVal) for the smallest value that still fails.
    let lo = 0;
    let hi = best.choices[i];
    while (lo + 1 < hi && attempts < maxAttempts) {
      const mid = lo + Math.floor((hi - lo) / 2);
      const midCandidate = [...best.choices];
      midCandidate[i] = mid;
      if (await tryCandidate(midCandidate)) {
        hi = best.choices[i];
      } else {
        lo = mid;
      }
    }
  }

  const shrunkSteps = topLevelSpans(best.spans).length;
  const improved = isBetter(best.choices, originalChoices);

  return {
    originalChoices,
    shrunkChoices: [...best.choices],
    originalSpans,
    shrunkSpans: best.spans.map((s) => ({ ...s })),
    originalSteps,
    shrunkSteps,
    attempts,
    improved,
  };
}
