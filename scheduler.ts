import {
  ChoiceStream,
  ChoiceStreamExhaustedError,
  type ChoiceRecording,
} from './choiceStream';
import { shrinkChoices, type ShrinkResult } from './shrinker';
import {
  TemporalMonitor,
  type TemporalProperty,
  type TemporalReport,
} from './temporal';
import type { TraceContext } from './types';

export interface RunContext {
  readonly runIndex: number;
  readonly seed: number;
  readonly isShrinking: boolean;
  readonly choices: ChoiceStream;
}

export interface StepContext {
  readonly step: number;
  readonly runIndex: number;
  readonly seed: number;
  readonly isShrinking: boolean;
}

export interface ScheduledAction<Env> {
  readonly name: string;
  /** Logical actor owning this action (e.g. `'notary'`, `'signer'`, `'fault-bus'`). */
  readonly actor?: string;
  /** Relative selection weight during exploration. Default `1`. */
  readonly weight?: number;
  run(
    env: Env,
    choices: ChoiceStream,
    ctx: StepContext,
  ): Promise<TraceContext | void> | TraceContext | void;
}

export interface StatefulSpec<Env, Obs> {
  readonly name: string;
  /** Subsystem tag for causal trace output. Defaults to uppercased spec name. */
  readonly traceTag?: string;
  setup(ctx: RunContext): Promise<Env> | Env;
  teardown?(env: Env, ctx: RunContext): Promise<void> | void;
  observe(env: Env, ctx: RunContext): Promise<Obs> | Obs;
  actions(env: Env, obs: Obs, ctx: RunContext): readonly ScheduledAction<Env>[];
  properties: TemporalProperty<Obs>[];
  /** Optional state hash enabling novelty-guided action weighting during exploration. */
  stateHash?(obs: Obs): string;
}

export interface ExecutedStep {
  step: number;
  actor: string;
  action: string;
  context?: TraceContext;
  stateHash?: string;
}

export interface EpisodeOutcome<Obs> {
  ok: boolean;
  seed: number;
  steps: ExecutedStep[];
  recording: ChoiceRecording;
  report: TemporalReport;
  lastObservation?: Obs;
  unexpectedError?: Error;
  failureKey?: string;
}

export interface RunPropertyOptions {
  /** Number of independent seeded episodes to execute. Default `25`. */
  runs?: number;
  /** Maximum actions per episode. Default `30`. */
  maxSteps?: number;
  /** Starting seed (episode `i` uses `seed + i`). Default `1337`. */
  seed?: number;
  /** Automatically shrink the first failing episode. Default `true`. */
  shrink?: boolean;
  /** Max shrink candidate evaluations. Default `120`. */
  maxShrinkAttempts?: number;
  /** Require shrunk counterexamples to match the original failure reason. Default `true`. */
  sameFailureOnly?: boolean;
  /** Replay one exact choice sequence instead of running random episodes. */
  replayChoices?: readonly number[];
  /** Enable novelty bonus when `spec.stateHash` is provided. Default `true`. */
  noveltyGuidance?: boolean;
}

export interface PropertyRunResult<Obs> {
  ok: boolean;
  specName: string;
  runsExecuted: number;
  totalSteps: number;
  uniqueStatesVisited: number;
  failedSeed?: number;
  originalEpisode?: EpisodeOutcome<Obs>;
  shrunkEpisode?: EpisodeOutcome<Obs>;
  shrink?: ShrinkResult;
  causalSummary: string;
}

function defaultTraceTag(name: string): string {
  const cleaned = name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'PBT';
}

function formatExecutedStep(step: ExecutedStep): string {
  const ctxEntries = step.context
    ? Object.entries(step.context).filter(([, v]) => v !== undefined && v !== null)
    : [];
  const ctxStr =
    ctxEntries.length > 0
      ? ` (${ctxEntries.map(([k, v]) => `${k}=${v}`).join(', ')})`
      : '';
  return `${step.step}. [${step.actor}] ${step.action}${ctxStr}`;
}

export class PropertyFailureError<Obs = unknown> extends Error {
  readonly result: PropertyRunResult<Obs>;

  constructor(result: PropertyRunResult<Obs>) {
    const episode = result.shrunkEpisode ?? result.originalEpisode;
    const stepLines = (episode?.steps ?? []).map(formatExecutedStep).join('\n  ');
    const replay = JSON.stringify(episode?.recording.choices ?? []);
    const shrunkInfo = result.shrink
      ? `shrunk ${result.shrink.originalSteps} -> ${result.shrink.shrunkSteps} steps in ${result.shrink.attempts} attempts`
      : `steps=${episode?.steps.length ?? 0}`;

    const message = [
      `Property "${result.specName}" failed (seed=${result.failedSeed}, ${shrunkInfo})`,
      result.causalSummary,
      stepLines ? `Minimal trace:\n  ${stepLines}` : 'Minimal trace: (failed on initial state)',
      `Replay choices: ${replay}`,
    ].join('\n');

    super(message);
    this.name = 'PropertyFailureError';
    this.result = result;
  }
}

async function runSingleEpisode<Env, Obs>(
  spec: StatefulSpec<Env, Obs>,
  params: {
    runIndex: number;
    seed: number;
    maxSteps: number;
    isShrinking: boolean;
    replayChoices?: readonly number[];
    noveltyCounts?: Map<string, number>;
  },
): Promise<EpisodeOutcome<Obs>> {
  const choices = new ChoiceStream({
    seed: params.seed,
    replay: params.replayChoices,
    onExhausted: 'throw',
  });
  const traceTag = spec.traceTag ?? defaultTraceTag(spec.name);
  const monitor = new TemporalMonitor<Obs>(spec.properties, {
    traceTag,
    failFast: false,
  });

  const ctx: RunContext = {
    runIndex: params.runIndex,
    seed: params.seed,
    isShrinking: params.isShrinking,
    choices,
  };

  const steps: ExecutedStep[] = [];
  let env: Env | undefined;
  let lastObservation: Obs | undefined;
  let unexpectedError: Error | undefined;

  try {
    env = await spec.setup(ctx);

    // Observe initial state (step 0) before any action fires.
    lastObservation = await spec.observe(env, ctx);
    const initialCheck = monitor.observe(lastObservation, { label: 'initial' });
    if (!initialCheck.ok) {
      const report = monitor.finalize();
      return {
        ok: false,
        seed: params.seed,
        steps,
        recording: choices.snapshot(),
        report,
        lastObservation,
        failureKey: report.violations[0]?.reason,
      };
    }

    for (let stepNum = 1; stepNum <= params.maxSteps; stepNum++) {
      const enabledActions = spec.actions(env, lastObservation, ctx);
      if (enabledActions.length === 0) break;

      const currentHash = spec.stateHash ? spec.stateHash(lastObservation) : undefined;
      let executedStep: ExecutedStep | undefined;

      try {
        await choices.spanAsync(`step:${stepNum}`, async () => {
          const weightedItems = enabledActions.map((action) => {
            const baseWeight = action.weight ?? 1;
            if (!params.noveltyCounts || !currentHash || choices.isReplaying) {
              return { weight: baseWeight, value: action };
            }
            const visitKey = `${currentHash}::${action.actor ?? 'default'}::${action.name}`;
            const visits = params.noveltyCounts.get(visitKey) ?? 0;
            // Boost unexplored (state, action) pairs smoothly without starving weighted actions.
            const noveltyFactor = 1 / (1 + visits);
            return { weight: baseWeight * (0.25 + noveltyFactor), value: action };
          });

          const chosen = choices.weighted(weightedItems);
          if (params.noveltyCounts && currentHash && !choices.isReplaying) {
            const visitKey = `${currentHash}::${chosen.actor ?? 'default'}::${chosen.name}`;
            params.noveltyCounts.set(visitKey, (params.noveltyCounts.get(visitKey) ?? 0) + 1);
          }

          const stepContext = await chosen.run(env!, choices, {
            step: stepNum,
            runIndex: params.runIndex,
            seed: params.seed,
            isShrinking: params.isShrinking,
          });

          executedStep = {
            step: stepNum,
            actor: chosen.actor ?? 'system',
            action: chosen.name,
            context: stepContext || undefined,
            stateHash: currentHash,
          };
        });
      } catch (err) {
        if (err instanceof ChoiceStreamExhaustedError) {
          // Truncated shrink candidate ended cleanly before maxSteps.
          break;
        }
        throw err;
      }

      if (executedStep) {
        steps.push(executedStep);
      }

      lastObservation = await spec.observe(env, ctx);
      const check = monitor.observe(lastObservation, {
        label: executedStep ? `${executedStep.actor}:${executedStep.action}` : undefined,
        context: executedStep?.context,
      });

      if (!check.ok) {
        const report = monitor.finalize();
        return {
          ok: false,
          seed: params.seed,
          steps,
          recording: choices.snapshot(),
          report,
          lastObservation,
          failureKey: report.violations[0]?.reason,
        };
      }
    }

    const report = monitor.finalize();
    return {
      ok: report.ok,
      seed: params.seed,
      steps,
      recording: choices.snapshot(),
      report,
      lastObservation,
      failureKey: report.violations[0]?.reason,
    };
  } catch (err) {
    unexpectedError = err instanceof Error ? err : new Error(String(err));
    const report = monitor.finalize();
    return {
      ok: false,
      seed: params.seed,
      steps,
      recording: choices.snapshot(),
      report,
      lastObservation,
      unexpectedError,
      failureKey: `exception:${unexpectedError.name}:${unexpectedError.message.slice(0, 60)}`,
    };
  } finally {
    if (env !== undefined && spec.teardown) {
      await spec.teardown(env, ctx);
    }
  }
}

/**
 * Executes a stateful multi-actor property spec across multiple seeded episodes,
 * automatically shrinking any discovered counterexample down to a minimal trace.
 */
export async function runProperty<Env, Obs>(
  spec: StatefulSpec<Env, Obs>,
  options: RunPropertyOptions = {},
): Promise<PropertyRunResult<Obs>> {
  const runs = options.replayChoices ? 1 : (options.runs ?? 25);
  const maxSteps = options.maxSteps ?? 30;
  const baseSeed = options.seed ?? 1337;
  const shouldShrink = options.replayChoices ? false : (options.shrink ?? true);
  const maxShrinkAttempts = options.maxShrinkAttempts ?? 120;
  const sameFailureOnly = options.sameFailureOnly ?? true;
  const traceTag = spec.traceTag ?? defaultTraceTag(spec.name);

  const noveltyCounts =
    options.noveltyGuidance !== false && spec.stateHash ? new Map<string, number>() : undefined;
  const uniqueStates = new Set<string>();

  let totalSteps = 0;

  for (let i = 0; i < runs; i++) {
    const seed = baseSeed + i;
    const episode = await runSingleEpisode(spec, {
      runIndex: i,
      seed,
      maxSteps,
      isShrinking: false,
      replayChoices: options.replayChoices,
      noveltyCounts,
    });

    totalSteps += episode.steps.length;
    for (const s of episode.steps) {
      if (s.stateHash) uniqueStates.add(s.stateHash);
    }

    if (!episode.ok) {
      let shrinkResult: ShrinkResult | undefined;
      let shrunkEpisode: EpisodeOutcome<Obs> | undefined;

      if (shouldShrink && episode.recording.choices.length > 0) {
        let bestEpisode: EpisodeOutcome<Obs> = episode;

        shrinkResult = await shrinkChoices(
          episode.recording,
          async (candidateChoices) => {
            const candidate = await runSingleEpisode(spec, {
              runIndex: i,
              seed,
              maxSteps,
              isShrinking: true,
              replayChoices: candidateChoices,
            });
            const matchesKey =
              !sameFailureOnly ||
              !episode.failureKey ||
              !candidate.failureKey ||
              candidate.failureKey === episode.failureKey;
            if (!candidate.ok && matchesKey) {
              if (candidate.recording.choices.length <= bestEpisode.recording.choices.length) {
                bestEpisode = candidate;
              }
            }
            return {
              failed: !candidate.ok,
              failureKey: candidate.failureKey,
              recording: candidate.recording,
            };
          },
          {
            maxAttempts: maxShrinkAttempts,
            sameFailureOnly,
            targetFailureKey: episode.failureKey,
          },
        );

        // Final clean replay of the shrunk choice stream so `shrunkEpisode` matches `shrunkChoices` verbatim.
        shrunkEpisode = await runSingleEpisode(spec, {
          runIndex: i,
          seed,
          maxSteps,
          isShrinking: true,
          replayChoices: shrinkResult.shrunkChoices,
        });
        if (shrunkEpisode.ok) {
          shrunkEpisode = bestEpisode;
        }
      }

      const finalEpisode = shrunkEpisode ?? episode;
      const reason =
        finalEpisode.report.violations[0]?.reason ??
        (finalEpisode.unexpectedError ? 'unhandled-exception' : 'property-failed');
      const stepCount = Math.max(1, finalEpisode.steps.length);
      const stepChain =
        stepCount <= 6
          ? Array.from({ length: stepCount }, (_, idx) => idx + 1).join(' -> ')
          : `1 -> ... -> ${stepCount}`;

      const causalSummary = `[${traceTag}-TRACE] ${stepChain} [FAIL] reason=${reason} | seed=${seed} | steps=${finalEpisode.steps.length} | originalSteps=${episode.steps.length}`;

      return {
        ok: false,
        specName: spec.name,
        runsExecuted: i + 1,
        totalSteps,
        uniqueStatesVisited: uniqueStates.size,
        failedSeed: seed,
        originalEpisode: episode,
        shrunkEpisode,
        shrink: shrinkResult,
        causalSummary,
      };
    }
  }

  const causalSummary = `[${traceTag}-TRACE] 1 -> ${Math.max(2, runs)} [OK] | runs=${runs} | totalSteps=${totalSteps} | uniqueStates=${uniqueStates.size}`;
  return {
    ok: true,
    specName: spec.name,
    runsExecuted: runs,
    totalSteps,
    uniqueStatesVisited: uniqueStates.size,
    causalSummary,
  };
}

/**
 * Runs a stateful property spec and throws `PropertyFailureError` with the minimal
 * shrunk trace and replay choices if any invariant or liveness property fails.
 */
export async function checkProperty<Env, Obs>(
  spec: StatefulSpec<Env, Obs>,
  options: RunPropertyOptions = {},
): Promise<PropertyRunResult<Obs>> {
  const result = await runProperty(spec, options);
  if (!result.ok) {
    throw new PropertyFailureError(result);
  }
  return result;
}
