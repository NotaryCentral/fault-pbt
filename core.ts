/**
 * Zero-Playwright core entrypoint for in-process Jest/Vitest/Node consumers.
 */

export type {
  FaultAction,
  FaultDecision,
  FaultEvent,
  FaultEventKind,
  FaultRule,
  FaultTransport,
  HeldExchange,
  HttpMethod,
  RequestPredicate,
  RequestSnapshot,
  ResponseInspector,
  ResponseSnapshot,
  SyntheticResponse,
  TraceContext,
  TraceScalar,
  UpstreamResponseHandle,
  UrlMatcher,
} from './types';

export {
  dispatchThroughFaultBus,
  FaultBus,
  matchesUrl,
  type BarrierOptions,
  type FaultBusOptions,
  type FaultRuleHandle,
  type MemoryTransportOutcome,
  type RequestBarrier,
  type WaitForHeldOptions,
} from './faultBus';

export {
  always,
  eventually,
  never,
  TemporalMonitor,
  TemporalViolationError,
  waitUntil,
  when,
  type CheckOutcome,
  type EventuallyOptions,
  type ObserveMetadata,
  type ObserveResult,
  type PendingObligation,
  type StatePredicate,
  type TemporalMonitorOptions,
  type TemporalProperty,
  type TemporalPropertyOptions,
  type TemporalReport,
  type TemporalViolation,
  type WaitForOptions,
} from './temporal';

export {
  ChoiceStream,
  ChoiceStreamExhaustedError,
  createMulberry32,
  type ChoiceRecording,
  type ChoiceSpan,
  type ChoiceStreamOptions,
  type WeightedChoice,
} from './choiceStream';

export {
  shrinkChoices,
  type ShrinkEvalResult,
  type ShrinkEvaluator,
  type ShrinkOptions,
  type ShrinkResult,
} from './shrinker';

export {
  checkProperty,
  PropertyFailureError,
  runProperty,
  type EpisodeOutcome,
  type ExecutedStep,
  type PropertyRunResult,
  type RunContext,
  type RunPropertyOptions,
  type ScheduledAction,
  type StatefulSpec,
  type StepContext,
} from './scheduler';

export {
  bindDriver,
  createFetchFaultInterceptor,
  type DriverCommand,
  type DriverFactory,
  type FetchLike,
  type FetchLikeResponse,
  type PortableAction,
  type PortableSpec,
  type TestDriver,
} from './driver';

export {
  emitCausalReport,
  emitJestRegression,
  emitPlaywrightRegression,
  writeRegressionArtifacts,
  type EmitJestRegressionOptions,
  type EmitPlaywrightRegressionOptions,
  type WriteArtifactsOptions,
  type WrittenArtifacts,
} from './emitter';

export {
  createAdvanceTimeAction,
  createJestVirtualClock,
  createManualVirtualClock,
  type AdvanceTimeActionOptions,
  type JestTimerLike,
  type ManualVirtualClockOptions,
  type VirtualClock,
} from './virtualClock';

export {
  exerciseAsyncHandoff,
  createAsyncHandoffAction,
  type AsyncHandoffAdapter,
  type HandoffMutation,
  type HandoffEvidence,
} from './asyncHandoff';
