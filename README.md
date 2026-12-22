# `fault-pbt`

Transport-agnostic network fault injection, temporal invariant monitoring, stateful multi-actor property-based testing, dual-speed (`memory` + `browser`) drivers, autonomous Playwright DOM exploration, and auto-compiled regression emission.

## Design Boundaries

- **Zero domain dependencies:** Pure TypeScript library with no application-specific coupling.
- **Dual-transport ready:** Core modules (`fault-pbt/core`) have no Playwright runtime dependency and run identically in-process (`dispatchThroughFaultBus` / `createFetchFaultInterceptor`) or in live browsers (`attachFaultBus`).
- **Causal trace native:** Failure outputs emit deterministic `[<TAG>-TRACE] ... [FAIL] reason=<kebab-case> | ...` lines for fast debugging.

## Installation

```bash
npm install --save-dev fault-pbt
# Optional peer dependency for browser / Playwright features:
npm install --save-dev @playwright/test
```

## Core Primitives

### 1. `FaultBus` + `attachFaultBus`
Unifies request barriers, post-commit response holds/losses (lost-ACK flows), fault sequences (`503 -> hold retry`), and probabilistic/targeted faults.

```ts
import { attachFaultBus, FaultBus } from 'fault-pbt';

const bus = new FaultBus();
const attachment = await attachFaultBus(page, bus, {
  urlPattern: '**/api/v1/**',
});

// Post-commit response hold (forwards real request once, holds client ACK)
bus.addRule({
  url: '**/commands/batch',
  method: 'POST',
  maxHits: 1,
  action: {
    type: 'hold-response',
    holdId: 'batch-commit',
    inspect: async (_req, res) => {
      const body = await res.json!();
      if (!body.data?.acknowledgements?.length) throw new Error('missing ack');
    },
  },
});

const held = await bus.waitForHeld({ holdId: 'batch-commit', phase: 'response' });
await held.release('lose'); // Simulate lost ACK after real server commit
await attachment.dispose();
```

### 2. `TemporalMonitor` + `waitUntil`
Replaces ad-hoc polling loops with continuous temporal safety & liveness checks (`always`, `never`, `eventually`, `when(...).thenEventually(...)`). Any safety violation fails fast on the tick it happens instead of waiting for a timeout.

```ts
import { always, waitUntil } from 'fault-pbt/core';

const state = await waitUntil(
  () => readAppState(),
  (s) => s.syncedCount === s.intendedCount && s.pendingOutbox === 0,
  {
    timeoutMs: 15_000,
    invariants: [
      always('no-duplicate-ids', (s) =>
        s.duplicateCount === 0
          ? true
          : { ok: false, reason: 'duplicate-dom-node', context: { duplicates: s.duplicateCount } },
      ),
    ],
  },
);
```

### 3. `ChoiceStream`, `shrinkChoices`, and `checkProperty` / `runProperty`
Runs multi-actor stateful specs where **domain actions and `FaultBus` faults live in the same action alphabet**, guided by optional `stateHash` novelty weighting, and automatically shrinks any discovered violation into a minimal step sequence + exact replay array.

```ts
import { always, checkProperty, when } from 'fault-pbt/core';

await checkProperty(myStatefulSpec, {
  runs: 50,
  maxSteps: 30,
  seed: 2026,
  shrink: true,
});
```

See [examples/01-fetch-pbt-jest.ts](./examples/01-fetch-pbt-jest.ts) for a complete runnable in-memory Jest example.

### 4. `PortableSpec`, `TestDriver`, `bindDriver`, and `createFetchFaultInterceptor`
Write domain commands, `FaultBus` fault actions, and temporal invariants **once** in a driver-independent `PortableSpec`, then execute it on:
- **Memory Driver (`kind: 'memory'`)**: mounts real hooks/components/services in Jest/Vitest with `createFetchFaultInterceptor(bus, upstream)` (~1,000+ steps/sec for PR CI).
- **Browser Driver (`kind: 'browser'`)**: drives real Chromium via Playwright + `attachFaultBus(page, bus)`.
- **Cross-driver deterministic replay**: a `shrunkChoices` array discovered on the fast `memory` driver replays verbatim on the `browser` driver.

### 5. `explorePage` & `createDomExplorerSpec` (Zero-Config DOM Auto-Explorer)
Autonomous browser UI explorer plugged straight into the same `ChoiceStream` + `Shrinker` + `TemporalMonitor` + `FaultBus` kernel:

```ts
import { explorePage } from 'fault-pbt';

await explorePage({
  page,
  startUrl: 'http://127.0.0.1:3000',
  runs: 5,
  maxSteps: 25,
  faultInjection: { enabled: true, urlPattern: '**/api/v1/**' },
  throwOnFailure: true,
});
```

Automatically discovers visible interactive controls, scopes to open modals/dialogs, avoids logout/destructive controls and cross-origin links, steers toward novel UI states via `computeDomStateHash`, interleaves `FaultBus` 500/abort faults, checks default browser invariants (`no-uncaught-page-errors`, `no-console-errors`, `no-unexpected-http-5xx`, `no-blank-or-crashed-screen`, `spinner-clears`, `no-distorted-images`), and shrinks any discovered failure to a minimal trace + `replayChoices`.

See [examples/03-bombadil-dom-explorer.ts](./examples/03-bombadil-dom-explorer.ts).

### 6. `attachPageInvariants`, `neverCoexist`, `noTransientDuplicateAttribute`, and `VirtualClock`
- **Continuous in-page `MutationObserver` guards** (`neverCoexist`, `neverVisibleDuring`, `noTransientDuplicateAttribute`, `forbidGlobals`) catch **1-frame (16ms) transient UI flashes**, ghost duplicate nodes, and active dev-bypass globals—even if they disappear before navigation or `settleMs` finishes.
- **Hybrid Monitor Mode** (`attachPageInvariants(page, { domRules, forbidGlobals })`) attaches directly to any existing linear Playwright E2E test without rewriting it into a PBT spec.
- **First-Class `VirtualClock`** (`createManualVirtualClock`, `createJestVirtualClock`, `createPlaywrightVirtualClock`, `createAdvanceTimeAction`) turns elapsed time into a shrinkable action alongside clicks and `FaultBus` faults.

See [examples/02-playwright-flash-guard.ts](./examples/02-playwright-flash-guard.ts).

### 7. `emitCausalReport`, `emitJestRegression`, `emitPlaywrightRegression`, and `writeRegressionArtifacts`
Turns any shrunk failure into:
1. A compact causal report (`<stem>.report.md`).
2. A machine-readable replay file (`<stem>.replay.json`).
3. A standalone deterministic Jest (`.regression.test.ts`) or compiled plain Playwright (`.regression.e2e.ts`) regression test file ready to commit.

## Package Entrypoints

- `fault-pbt` — Full library including Playwright adapter & DOM Auto-Explorer (`@playwright/test` is an optional peer dependency).
- `fault-pbt/core` — Pure zero-Playwright core (`FaultBus`, `TemporalMonitor`, `ChoiceStream`, `shrinkChoices`, `runProperty`, `bindDriver`, `emitter`).

## Development

```bash
npm install
npm test
npm run build
```

## License

[MIT](./LICENSE)

## Async state handoffs

`exerciseAsyncHandoff` forces an intervening state change while an operation is
held. Its adapter supplies begin/release/settle/observe/dispose boundaries; the
application keeps its real state and merge implementation. Assertions receive
before, intervening and after observations. Observe detached owner and consumer
snapshots and check independently specified outcomes, including explicit deletions.

`createAsyncHandoffAction` wraps a complete race as a named scheduler action for
`runProperty`: the shrinker retains the causal begin/change/release sequence.
For fully interleaved multiple operations, use separate existing scheduler actions
and temporal invariants instead. Adapters must bound their waits; the helper does
not cancel arbitrary promises. Begin owns cleanup if it fails before returning a
handle. Dispose runs after later failures and must release pending work.

See [the synthetic executable example](examples/04-async-handoff.ts) and the
[async-state-handoff skill](skills/async-state-handoff/SKILL.md). The example's
stale variant deliberately drops an intervening field; it is a negative control,
not a claim of coverage against an external application. Copy the skill folder
into your agent's skills directory, or read it directly from this checkout.
