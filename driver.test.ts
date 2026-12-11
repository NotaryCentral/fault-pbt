import {
  always,
  bindDriver,
  checkProperty,
  createFetchFaultInterceptor,
  FaultBus,
  runProperty,
  type DriverCommand,
  type PortableSpec,
  type TestDriver,
} from './index';

type TodoCmd =
  | DriverCommand<'add', { label: string }>
  | DriverCommand<'toggle', { index: number }>
  | DriverCommand<'clear-completed', Record<string, never>>;

interface TodoObs {
  items: Array<{ label: string; done: boolean }>;
  duplicateLabels: boolean;
}

function createTodoSpec(): PortableSpec<TodoCmd, TodoObs> {
  return {
    name: 'dual-driver-todo',
    traceTag: 'TODO-DUAL',
    commands: (obs) => {
      const actions = [
        {
          name: 'add-item',
          actor: 'user',
          weight: 3,
          build: (choices: any): TodoCmd => ({
            type: 'add',
            payload: { label: choices.pick(['a', 'b', 'c']) },
          }),
        },
        {
          name: 'clear-completed',
          actor: 'user',
          weight: 1,
          build: (): TodoCmd => ({
            type: 'clear-completed',
            payload: {},
          }),
        },
      ];
      if (obs.items.length > 0) {
        actions.push({
          name: 'toggle-item',
          actor: 'user',
          weight: 2,
          build: (choices: any): TodoCmd => ({
            type: 'toggle',
            payload: { index: choices.int(0, obs.items.length - 1) },
          }),
        });
      }
      return actions;
    },
    stateHash: (obs) => obs.items.map((i) => `${i.label}:${i.done ? 1 : 0}`).join('|'),
    properties: [
      always('no-duplicate-labels', (obs) =>
        !obs.duplicateLabels ? true : { ok: false, reason: 'duplicate-todo-label' },
      ),
    ],
  };
}

function createDriverImpl(
  kind: 'memory' | 'browser',
  allowDuplicateBug = false,
): TestDriver<TodoCmd, TodoObs> {
  const faultBus = new FaultBus();
  let items: Array<{ label: string; done: boolean }> = [];

  return {
    kind,
    faultBus,
    execute(cmd) {
      if (cmd.type === 'add') {
        const exists = items.some((i) => i.label === cmd.payload.label);
        if (!exists || allowDuplicateBug) {
          items.push({ label: cmd.payload.label, done: false });
        }
      } else if (cmd.type === 'toggle') {
        const target = items[cmd.payload.index];
        if (target) target.done = !target.done;
      } else if (cmd.type === 'clear-completed') {
        items = items.filter((i) => !i.done);
      }
    },
    observe() {
      const labels = items.map((i) => i.label);
      return {
        items: items.map((i) => ({ ...i })),
        duplicateLabels: new Set(labels).size !== labels.length,
      };
    },
  };
}

describe('bindDriver (Stage 3 Dual-Speed Driver)', () => {
  it('runs one PortableSpec across both memory and browser drivers without changes', async () => {
    const spec = createTodoSpec();

    const memoryResult = await checkProperty(
      bindDriver(spec, () => createDriverImpl('memory')),
      { runs: 25, maxSteps: 15, seed: 10 },
    );
    expect(memoryResult.ok).toBe(true);

    const browserResult = await checkProperty(
      bindDriver(spec, () => createDriverImpl('browser')),
      { runs: 5, maxSteps: 15, seed: 10 },
    );
    expect(browserResult.ok).toBe(true);
  });

  it('replays a shrunk counterexample found on the memory driver verbatim on the browser driver', async () => {
    const spec = createTodoSpec();

    // 1. Discover & shrink quickly on the fast memory driver
    const memoryFailure = await runProperty(
      bindDriver(spec, () => createDriverImpl('memory', true)),
      { runs: 30, maxSteps: 20, seed: 55, shrink: true },
    );
    expect(memoryFailure.ok).toBe(false);
    expect(memoryFailure.shrunkEpisode!.steps).toHaveLength(2);
    expect(memoryFailure.causalSummary).toContain('reason=duplicate-todo-label');

    // 2. Replay the EXACT shrunk choices on the browser driver
    const browserReplay = await runProperty(
      bindDriver(spec, () => createDriverImpl('browser', true)),
      { replayChoices: memoryFailure.shrink!.shrunkChoices },
    );
    expect(browserReplay.ok).toBe(false);
    expect(browserReplay.originalEpisode!.steps).toHaveLength(2);
    expect(browserReplay.causalSummary).toContain('reason=duplicate-todo-label');
  });
});

describe('createFetchFaultInterceptor', () => {
  it('routes fetch() calls through FaultBus for synthetic responses, aborts, and upstream passthrough', async () => {
    const bus = new FaultBus();
    const fakeFetch = createFetchFaultInterceptor(bus, (req) => {
      if (req.method === 'POST') {
        return { status: 409, contentType: 'text/plain', body: 'Already exists.' };
      }
      return { status: 200, contentType: 'application/json', body: [{ id: '1' }] };
    });

    // Normal GET -> upstream 200 JSON
    const okRes = await fakeFetch('http://localhost:8080/api/v1/items');
    expect(okRes.ok).toBe(true);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual([{ id: '1' }]);

    // Plain-text 409 -> text() preserves exact message
    const conflictRes = await fakeFetch('http://localhost:8080/api/v1/items', {
      method: 'POST',
      body: JSON.stringify({ name: 'dup' }),
    });
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.text()).toBe('Already exists.');

    // FaultBus one-shot 500
    bus.addRule({
      url: '**/api/v1/items',
      maxHits: 1,
      action: { type: 'respond', response: { status: 500, body: '' } },
    });
    const faultedRes = await fakeFetch('http://localhost:8080/api/v1/items');
    expect(faultedRes.ok).toBe(false);
    expect(faultedRes.status).toBe(500);
    expect(await faultedRes.text()).toBe('');

    // FaultBus abort -> rejects with TypeError like browser fetch
    bus.addRule({
      url: '**/api/v1/items',
      maxHits: 1,
      action: { type: 'abort' },
    });
    await expect(fakeFetch('http://localhost:8080/api/v1/items')).rejects.toThrow(TypeError);
  });
});
