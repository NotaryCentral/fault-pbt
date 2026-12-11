export * from './core';

export {
  attachFaultBus,
  type PlaywrightFaultAdapterOptions,
  type PlaywrightFaultAttachment,
} from './playwrightFaultAdapter';

export {
  attachPageInvariants,
  createPlaywrightVirtualClock,
  neverCoexist,
  neverVisibleDuring,
  noTransientDuplicateAttribute,
  PageInvariantViolationError,
  type PageInvariantGuard,
  type PageInvariantsOptions,
  type PageInvariantViolation,
  type TransientDomRule,
  type TransientDomViolation,
} from './domMutationGuard';

export {
  computeDomStateHash,
  createDefaultBrowserInvariants,
  createDomExplorerSpec,
  DEFAULT_DENY_LABELS,
  DEFAULT_INPUT_VALUES,
  explorePage,
  extractDomSnapshot,
  filterInteractiveControls,
  type DefaultBrowserInvariantOptions,
  type DistortedImageInfo,
  type DomExplorerEnv,
  type DomExplorerObservation,
  type DomExplorerOptions,
  type DomSnapshot,
  type InteractiveControl,
  type InteractiveControlKind,
} from './domExplorer';
