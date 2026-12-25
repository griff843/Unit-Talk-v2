// @unit-talk/alert-runtime — shared alert agent runtime modules
// Extracted from apps/api/src/ to eliminate cross-app imports (UTV2-535).

export {
  loadAlertAgentConfig,
  loadAlertThresholds,
  detectLineMovement,
  classifyMovement,
  shouldNotify,
  runAlertDetectionPass,
  isAlertSportActive,
  ACTIVE_ALERT_SPORTS,
  SYSTEM_PICK_ELIGIBLE_MARKET_TYPES,
  SYSTEM_PICK_BLOCKED_MARKET_TYPES,
  type AlertAgentConfig,
  type AlertMarketThresholds,
  type AlertThresholdConfig,
  type AlertSignal,
  type LineMovementDetection,
  type RunAlertDetectionPassResult,
} from './alert-agent-service.js';

export {
  startAlertAgent,
  runAlertDetectionPassForTests,
} from './alert-agent.js';

export {
  runAlertNotificationPass,
  buildAlertEmbed,
  resolveDiscordChannelId,
  type AlertNotificationPassResult,
  type AlertNotificationPassOptions,
} from './alert-notification-service.js';

export {
  createAlertUpstreamAdapter,
  isSystemPickEligible,
  type AlertUpstreamAdapterOptions,
} from './alert-submission.js';

export {
  loadHedgeAgentConfig,
  runHedgeDetectionPass,
  runHedgeDetectionPassForTests,
  type HedgeAgentConfig,
  type RunHedgeDetectionPassResult,
} from './hedge-detection-service.js';

export {
  runHedgeNotificationPass,
  buildHedgeEmbed,
  type HedgeNotificationPassResult,
  type HedgeNotificationPassOptions,
} from './hedge-notification-service.js';

export * from './injury-types.js';
export * from './injury-detector.js';
export * from './injury-staleness-guard.js';
export * from './injury-cooldown.js';
export {
  buildInjuryEmbed,
  resolveInjuryChannelId,
} from './injury-notification-service.js';

export {
  runInjuryNotificationPass,
  type InjuryNotificationPassOptions,
  type InjuryNotificationPassResult,
  type InjuryNotificationRepo,
} from './injury-notification-pass.js';

export {
  planPublishedPickLineUpdates,
  type PlannedPublishedPickUpdate,
  type PlanPublishedPickLineUpdatesOptions,
  type PublishedPickIdentity,
  type PublishedPickInput,
  type PublishedPickLinePlan,
  type PublishedPickUpdateSender,
  type SkippedPublishedPick,
} from './published-pick-line-update.js';
export {
  classifyAvailabilityChange,
  planPublishedPickAvailabilityUpdates,
  type AvailabilityChange,
  type AvailabilityDirection,
  type AvailabilityUpdateSender,
  type LineupChange,
  type LineupStatus,
  type PlannedAvailabilityUpdate,
  type PlanPublishedPickAvailabilityUpdatesOptions,
  type PublishedPickAvailabilityInput,
  type PublishedPickAvailabilityPlan,
  type SkippedAvailabilityPick,
} from './published-pick-availability-update.js';
