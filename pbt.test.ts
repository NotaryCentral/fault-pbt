import {
  always,
  checkProperty,
  ChoiceStream,
  ChoiceStreamExhaustedError,
  eventually,
  PropertyFailureError,
  runProperty,
  shrinkChoices,
  when,
  type StatefulSpec,
} from './index';

describe('ChoiceStream', () => {
  it('records bounded deterministic draws and replays them identically', () => {
    const a = new ChoiceStream({ seed: 42 });
    const seqA = a.span('root', () => [
      a.int(10, 20),
      a.bool(),
      a.pick(['alpha', 'beta', 'gamma']),
      a.weighted([
        { weight: 1, value: 'low' },
        { weight: 5, value: 'high' },
      ]),
    ]);

    const b = new ChoiceStream({ seed: 42 });
    const seqB = b.span('root', () => [
      b.int(10, 20),
      b.bool(),
      b.pick(['alpha', 'beta', 'gamma']),
      b.weighted([
        { weight: 1, value: 'low' },
        { weight: 5, value: 'high' },
      ]),
    ]);
    expect(seqA).toEqual(seqB);

    const recording = a.snapshot();
    expect(recording.spans).toEqual([{ label: 'root', start: 0, end: 4, depth: 0 }]);

    // Replay ignores dynamic weights and reproduces the exact same decisions
    const replayed = new ChoiceStream({ replay: recording.choices });
    const seqReplay = replayed.span('root', () => [
      replayed.int(10, 20),
      replayed.bool(),
      replayed.pick(['alpha', 'beta', 'gamma']),
      replayed.weighted([
        { weight: 999, value: 'low' },
        { weight: 0.001, value: 'high' },
      ]),
    ]);
    expect(seqReplay).toEqual(seqA);
  });

  it('throws ChoiceStreamExhaustedError when a truncated replay runs out of choices', () => {
    const stream = new ChoiceStream({ replay: [0] });
    expect(stream.int(0, 10)).toBe(0);
    expect(() => stream.int(0, 10)).toThrow(ChoiceStreamExhaustedError);
  });
});

describe('shrinkChoices', () => {
  it('shrinks a 40-step failing span recording down to the minimal 2-step trigger and smallest values', async () => {
    // Construct a 40-step recording where step 12 draws [1, 77] and step 31 draws [2, 91]
    // Failure condition: any step with action=1 & val>=5 followed later by action=2 & val>=3
    const stream = new ChoiceStream({ seed: 99 });
    for (let i = 0; i < 40; i++) {
      stream.span(`step:${i}`, () => {
        if (i === 12) {
          stream.drawBounded(3); // we'll override below
          stream.drawBounded(100);
        } else {
          stream.drawBounded(3);
          stream.drawBounded(100);
        }
      });
    }
    const base = stream.snapshot();
    // Place the failing pair deep inside noise
    base.choices[24] = 1;
    base.choices[25] = 77;
    base.choices[62] = 2;
    base.choices[63] = 91;

    const evalCandidate = (choices: readonly number[]) => {
      const replay = new ChoiceStream({ replay: choices });
      let sawFirst = false;
      let triggered = false;
      try {
        for (let step = 0; step < 50; step++) {
          replay.span(`step:${step}`, () => {
            const action = replay.drawBounded(3);
            const value = replay.drawBounded(100);
            if (action === 1 && value >= 5) sawFirst = true;
            if (sawFirst && action === 2 && value >= 3) triggered = true;
          });
          if (triggered) break;
        }
      } catch (err) {
        if (!(err instanceof ChoiceStreamExhaustedError)) throw err;
      }
      return {
        failed: triggered,
        failureKey: triggered ? 'pair-triggered' : undefined,
        recording: replay.snapshot(),
      };
    };

    expect(evalCandidate(base.choices).failed).toBe(true);

    const shrunk = await shrinkChoices(base, evalCandidate, {
      maxAttempts: 200,
      targetFailureKey: 'pair-triggered',
    });

    expect(shrunk.improved).toBe(true);
    expect(shrunk.shrunkSteps).toBe(2);
    // Minimal failing sequence is literally [1, 5, 2, 3]
    expect(shrunk.shrunkChoices).toEqual([1, 5, 2, 3]);
    expect(shrunk.attempts).toBeLessThan(120);
  });

  it('respects sameFailureOnly so shrinking does not drift to a different bug', async () => {
    const initial = {
      seed: 1,
      choices: [2, 10, 3, 20],
      spans: [
        { label: 'step:1', start: 0, end: 2, depth: 0 },
        { label: 'step:2', start: 2, end: 4, depth: 0 },
      ],
    };

    const shrunk = await shrinkChoices(
      initial,
      (choices) => {
        // Removing step 1 triggers a DIFFERENT bug ('other-bug')
        if (choices.length === 2 && choices[0] === 3) {
          return { failed: true, failureKey: 'other-bug' };
        }
        // Target bug requires first choice >= 2 and third choice >= 3
        const target = choices.length === 4 && choices[0] >= 2 && choices[2] >= 3;
        return { failed: target, failureKey: target ? 'target-bug' : undefined };
      },
      { sameFailureOnly: true, targetFailureKey: 'target-bug' },
    );

    // Kept 4 choices instead of drifting to 'other-bug', and shrank values to [2, 0, 3, 0]
    expect(shrunk.shrunkChoices).toEqual([2, 0, 3, 0]);
  });
});

describe('runProperty / checkProperty (stateful scheduler)', () => {
  interface CounterEnv {
    value: number;
    locked: boolean;
    requestedReset: boolean;
  }

  it('passes valid multi-actor stateful specs and reports unique states visited', async () => {
    const spec: StatefulSpec<CounterEnv, CounterEnv> = {
      name: 'bounded-counter',
      setup: () => ({ value: 0, locked: false, requestedReset: false }),
      observe: (env) => ({ ...env }),
      stateHash: (obs) => `${obs.value}:${obs.locked}`,
      actions: (env) => [
        {
          name: 'increment',
          actor: 'notary',
          run: (e) => {
            if (!e.locked && e.value < 5) e.value += 1;
            return { value: e.value };
          },
        },
        {
          name: 'toggle-lock',
          actor: 'signer',
          run: (e) => {
            e.locked = !e.locked;
            return { locked: e.locked };
          },
        },
        {
          name: 'reset',
          actor: 'notary',
          run: (e) => {
            e.value = 0;
            e.requestedReset = false;
            return { value: e.value };
          },
        },
      ],
      properties: [
        always('within-bounds', (obs) => obs.value >= 0 && obs.value <= 5),
      ],
    };

    const result = await checkProperty(spec, { runs: 20, maxSteps: 20, seed: 7 });
    expect(result.ok).toBe(true);
    expect(result.runsExecuted).toBe(20);
    expect(result.totalSteps).toBe(400);
    expect(result.uniqueStatesVisited).toBeGreaterThan(4);
    expect(result.causalSummary).toMatch(/^\[BOUNDED-COUNTER-TRACE\].*\[OK\]/);
  });

  it('discovers a hidden multi-step race, shrinks it to minimal steps, and supports exact replay', async () => {
    interface BuggyEnv {
      armed: boolean;
      stepped: boolean;
      corrupted: boolean;
      noise: number;
    }

    const spec: StatefulSpec<BuggyEnv, BuggyEnv> = {
      name: 'hidden-race',
      setup: () => ({ armed: false, stepped: false, corrupted: false, noise: 0 }),
      observe: (env) => ({ ...env }),
      actions: () => [
        {
          name: 'noop-noise',
          actor: 'notary',
          weight: 3,
          run: (e, choices) => {
            e.noise = choices.int(0, 50);
            return { noise: e.noise };
          },
        },
        {
          name: 'arm-fault',
          actor: 'fault-bus',
          run: (e) => {
            e.armed = true;
            return { armed: true };
          },
        },
        {
          name: 'middle-step',
          actor: 'signer',
          run: (e) => {
            if (e.armed) e.stepped = true;
            return { stepped: e.stepped };
          },
        },
        {
          name: 'trigger-corruption',
          actor: 'fault-bus',
          run: (e) => {
            if (e.armed && e.stepped) e.corrupted = true;
            return { corrupted: e.corrupted };
          },
        },
      ],
      properties: [
        always('never-corrupted', (obs) =>
          !obs.corrupted ? true : { ok: false, reason: 'state-corrupted' },
        ),
      ],
    };

    const result = await runProperty(spec, {
      runs: 60,
      maxSteps: 30,
      seed: 101,
      shrink: true,
      maxShrinkAttempts: 150,
    });

    expect(result.ok).toBe(false);
    expect(result.shrunkEpisode).toBeDefined();
    expect(result.shrunkEpisode!.steps.map((s) => s.action)).toEqual([
      'arm-fault',
      'middle-step',
      'trigger-corruption',
    ]);
    expect(result.causalSummary).toMatch(/^\[HIDDEN-RACE-TRACE\] 1 -> 2 -> 3 \[FAIL\] reason=state-corrupted/);

    // Replay the exact shrunk choices in 1 run and confirm deterministic reproduction
    const replayed = await runProperty(spec, {
      replayChoices: result.shrink!.shrunkChoices,
    });
    expect(replayed.ok).toBe(false);
    expect(replayed.originalEpisode!.steps.map((s) => s.action)).toEqual([
      'arm-fault',
      'middle-step',
      'trigger-corruption',
    ]);

    // checkProperty throws PropertyFailureError with readable trace & replay instructions
    await expect(
      checkProperty(spec, { replayChoices: result.shrink!.shrunkChoices }),
    ).rejects.toThrow(PropertyFailureError);
  });

  it('catches liveness failures (eventually / when -> thenEventually) at episode end', async () => {
    interface LivenessEnv {
      submitted: boolean;
      acked: boolean;
    }

    const spec: StatefulSpec<LivenessEnv, LivenessEnv> = {
      name: 'ack-liveness',
      setup: () => ({ submitted: false, acked: false }),
      observe: (env) => ({ ...env }),
      actions: () => [
        {
          name: 'submit',
          actor: 'notary',
          run: (e) => {
            e.submitted = true;
          },
        },
        {
          name: 'idle',
          actor: 'fault-bus',
          run: () => undefined,
        },
      ],
      properties: [
        when<LivenessEnv>('submitted', (s) => s.submitted).thenEventually(
          'must-ack',
          (s) => s.acked,
          { reason: 'ack-never-arrived' },
        ),
        eventually('at-least-one-submit', (s) => s.submitted),
      ],
    };

    const result = await runProperty(spec, { runs: 10, maxSteps: 8, seed: 5 });
    expect(result.ok).toBe(false);
    expect(result.shrunkEpisode!.steps).toHaveLength(1);
    expect(result.shrunkEpisode!.steps[0].action).toBe('submit');
    expect(result.causalSummary).toContain('reason=ack-never-arrived');
  });
});
