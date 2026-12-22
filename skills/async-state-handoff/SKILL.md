---
name: async-state-handoff
description: Investigate state lost across asynchronous callbacks, React rerenders, iframe hydration, or worker delivery using real implementation adapters and fault-pbt. Use when a refresh restores missing state or late acknowledgements overwrite newer edits.
---

Trace the visible symptom backward through consumer messages, callback outputs,
and the authoritative state owner. Find callbacks that capture state before an
await and later replace or merge a full list. Effect cleanup does not cancel an
already-running async callback.

Use fault-pbt/core's exerciseAsyncHandoff or createAsyncHandoffAction (see
https://github.com/NotaryCentral/fault-pbt/blob/feat/async-state-handoff/examples/04-async-handoff.ts). Mount the real component/hook/service. Replace
transport and scheduling boundaries, not the reducer or merge logic being tested.
The package example is a synthetic teaching fixture, not application coverage.

1. Define the owner and consumer, and an independent expected outcome. An accepted
   unrelated field should survive; an explicit deletion must stay deleted.
2. Begin an operation and wait until its response is held. Assert dispatch happened.
3. Change authoritative state while held: add, move, delete, switch document, or
   replace the consumer. Include same-input rerenders and successive completions.
4. Release completion, settle effects, and inspect both the owner's actual state
   and messages delivered to the CURRENT consumer. Observe detached copies; old
   observations must not mutate when the application does.
5. Run the race as a fault-pbt action so sequences have seed/replay/shrink evidence.
   Supply variants as separate named actions to keep causal prerequisites intact.
   For arbitrary interleavings, retain independent begin/change/release actions
   and use the scheduler's temporal properties; this helper is only a forced race.
6. Validate the assertion with a deliberately stale test implementation or dropped
   delivery boundary. Report this as a negative control, not a discovered app bug.
7. Where rendering matters, replay against a real browser using existing readiness
   fixtures/Bombadil. Distinguish app failures from CORS, permissions, missing
   services and synthetic fixtures. Do not weaken assertions to make a run green.

Use bounded waits and clean up held work even on failure. A browser eventual-field
check needs a current-generation readiness signal, not merely an existing frame.
Do not use an unconditional historical union as a fix: it resurrects deletions.

Report the smallest failing ordering, real code executed, simulated boundaries,
owner vs consumer observations, passing/failed/filtered tests, and residual gaps.
A passing finite campaign is not a formal proof or confirmation of a production
incident's exact history. Publishing changes follows the user's authorized scope.
