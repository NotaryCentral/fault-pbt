# `fault-pbt` — Multi-Actor Fault-Injecting Property-Based Testing Harness (Stages 1–5)

Transport-agnostic fault injection, temporal invariant monitoring, stateful multi-actor property-based testing, dual-speed (`memory` + `browser`) drivers, autonomous Playwright DOM exploration, and auto-compiled regression emission—built as a zero-domain-dependency, OSS-extractable library.

## Design Boundaries

- **Zero domain imports:** Nothing in `taskbox/e2e/harness/` imports NotaryCentral/Taskbox application code.
- **Dual-transport ready:** Core modules (`faultBus.ts`, `temporal.ts`, `choiceStream.ts`, `shrinker.ts`, `scheduler.ts`, `types.ts`) have no Playwright runtime dependency and run identically in-process (`dispatchThroughFaultBus`) or in live browsers (`attachFaultBus`).
- **Causal trace native:** Failure outputs emit `[<TAG>-TRACE] ... [FAIL] reason=<kebab-case> | ...` lines compatible with `.agents/skills/causal-pipeline-tracing/`.

## Core Primitives

### 1. `FaultBus` + `attachFaultBus` (Stage 1)
Unifies request barriers (`StampImageGate`, `PlacementAssetGate`), post-commit response holds/losses (`TagClickGate`, `AnnotationSaveGate`, lost-ACK flows), fault sequences (`503 -> hold retry`), and probabilistic/targeted faults.

```ts
import { attachFaultBus, FaultBus } from '../harness';

const bus = new FaultBus();
const attachment = await attachFaultBus(page, bus, {
  urlPattern: '**/api/v1/**',
});

// Post-commit response hold (forwards real request once, holds client ACK)
bus.addRule({
  url: '**/annotation-commands/batch',
  method: 'POST',
  maxHits: 1,
  action: {
    type: 'hold-response',
    holdId: 'tag-click',
    inspect: async (_req, res) => {
      const body = await res.json!();
      if (!body.data?.acknowledgements?.length) throw new Error('missing ack');
    },
  },
});

const held = await bus.waitForHeld({ holdId: 'tag-click', phase: 'response' });
await held.release('lose'); // Simulate lost ACK after real server commit
await attachment.dispose();
```

### 2. `TemporalMonitor` + `waitUntil` (Stage 1)
Replaces ad-hoc `expect.poll(...)` loops with continuous temporal safety & liveness checks (`always`, `never`, `eventually`, `when(...).thenEventually(...)`). Any safety violation fails fast on the tick it happens instead of waiting for a timeout.

```ts
import { always, waitUntil } from '../harness';

const state = await waitUntil(
  () => readRoomState(),
  (s) => s.canonicalCount === s.intendedCount && s.pendingOutbox === 0,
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

### 3. `ChoiceStream`, `shrinkChoices`, and `checkProperty` / `runProperty` (Stage 2)
Runs multi-actor stateful specs where **domain actions and `FaultBus` faults live in the same action alphabet**, guided by optional `stateHash` novelty weighting, and automatically shrinks any discovered violation into a minimal step sequence + exact replay array.

```ts
import { always, checkProperty, when } from '../harness';

await checkProperty(myStatefulSpec, {
  runs: 50,
  maxSteps: 30,
  seed: 2026,
  shrink: true,
});
```

See [../lib/annotationPipeline.property.test.ts](../lib/annotationPipeline.property.test.ts) for the live NotaryCentral pilot exercising `annotationCommandPipeline.ts` and `annotationAckGuard.ts` with `FaultBus` interleavings and mutation proofs.

### 4. `PortableSpec`, `TestDriver`, `bindDriver`, and `createFetchFaultInterceptor` (Stage 3)
Write domain commands, `FaultBus` fault actions, and temporal invariants **once** in a driver-independent `PortableSpec`, then execute it on:
- **Memory Driver (`kind: 'memory'`)**: mounts real React hooks/components/services in Jest with `createFetchFaultInterceptor(bus, upstream)` (~1,000+ steps/sec for PR CI).
- **Browser Driver (`kind: 'browser'`)**: drives real Chromium via Playwright + `attachFaultBus(page, bus)`.
- **Cross-driver deterministic replay**: a `shrunkChoices` array discovered on the fast `memory` driver replays verbatim on the `browser` driver.

See [../lib/bookingLinksDualSpec.ts](../lib/bookingLinksDualSpec.ts) and [../lib/bookingLinksDual.test.ts](../lib/bookingLinksDual.test.ts) for the live dual-speed pilot running against the real `useBookingLinks()` hook.

### 5. `explorePage` & `createDomExplorerSpec` (Stage 4: Zero-Config DOM Auto-Explorer)
Bombadil-style autonomous browser UI explorer plugged straight into the same `ChoiceStream` + `Shrinker` + `TemporalMonitor` + `FaultBus` kernel:

```ts
import { explorePage } from '../harness';

await explorePage({
  page,
  startUrl: 'http://127.0.0.1:3000',
  runs: 5,
  maxSteps: 25,
  faultInjection: { enabled: true, urlPattern: '**/api/v1/**' },
  throwOnFailure: true,
});
```

Automatically discovers visible interactive controls, avoids logout/destructive controls and cross-origin links, steers toward novel UI states via `computeDomStateHash`, interleaves `FaultBus` 500/abort faults, checks default browser invariants (`no-uncaught-page-errors`, `no-console-errors`, `no-unexpected-http-5xx`, `no-blank-or-crashed-screen`, `spinner-clears`), and shrinks any discovered failure to a minimal trace + `replayChoices`.

### 6. `attachPageInvariants`, `neverCoexist`, `noTransientDuplicateAttribute`, and `VirtualClock`
- **Continuous in-page `MutationObserver` guards** (`neverCoexist`, `neverVisibleDuring`, `noTransientDuplicateAttribute`, `forbidGlobals`) catch **1-frame (16ms) transient UI flashes**, ghost duplicate nodes, and active dev-bypass globals—even if they disappear before navigation or `settleMs` finishes.
- **Hybrid Monitor Mode** (`attachPageInvariants(page, { domRules, forbidGlobals })`) attaches directly to any existing linear Playwright E2E test without rewriting it into a PBT spec.
- **First-Class `VirtualClock`** (`createManualVirtualClock`, `createJestVirtualClock`, `createPlaywrightVirtualClock`, `createAdvanceTimeAction`) turns elapsed time into a shrinkable action alongside clicks and `FaultBus` faults.

### 7. `emitCausalReport`, `emitJestRegression`, `emitPlaywrightRegression`, and `writeRegressionArtifacts` (Stage 5)
Turns any shrunk failure into:
1. A compact, AI-ready causal report (`<stem>.report.md`) conforming to `causal-pipeline-tracing`.
2. A machine-readable replay file (`<stem>.replay.json`).
3. A standalone deterministic Jest (`.regression.test.ts`) or compiled plain Playwright (`.regression.e2e.ts`) regression test file ready to commit.

## Package Entrypoints & Extraction

- `fault-pbt` (`./index.ts`) — Full library including Playwright adapter & DOM Auto-Explorer (`@playwright/test` is an optional peer dependency).
- `fault-pbt/core` (`./core.ts`) — Pure zero-Playwright core (`FaultBus`, `TemporalMonitor`, `ChoiceStream`, `shrinkChoices`, `runProperty`, `bindDriver`, `emitter`).
- Automated boundary test in `emitter.test.ts` guarantees zero repo-domain imports ever leak into `e2e/harness/`.

## Running Tests & Standalone Package Build

```bash
cd taskbox && npm run test:harness
cd taskbox && npm run build:harness
```
