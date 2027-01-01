export type ProgramSurface =
  | 'submission'
  | 'promotion'
  | 'distribution'
  | 'settlement'
  | 'operator-control';

export interface ProgramCapability {
  surface: ProgramSurface;
  authority: 'read' | 'write';
  owner: string;
}

export * from './distribution.js';
export * from './submission.js';
export * from './picks.js';
export * from './promotion.js';
export * from './market-key.js';
export * from './live-sgo-keys.js';
export * from './period-markets.js';
export * from './probability/index.js';
export * from './outcomes/index.js';
export * from './market/index.js';
export * from './features/index.js';
export * from './models/index.js';
export * from './signals/index.js';
export * from './bands/index.js';
export * from './scoring/index.js';
export * from './edge-validation/index.js';
export * from './rollups/index.js';
export * from './system-health/index.js';
export * from './risk/index.js';
export * from './attribution/index.js';
export * from './cohorts/index.js';
export * from './edge-decay/index.js';
export * from './hedge-detection.js';
export * from './recap-embed.js';
export * from './result-reply.js';
export * from './pick-line-update.js';
export * from './pick-playable-update.js';
export * from './pick-move-update.js';
export * from './steam.js';
export * from './pick-hedge-update.js';
export * from './pick-notice.js';
export * from './discord-presentation.js';
export * from './multi-book-consensus.js';
export * from './clv-weight-tuner.js';
export * from './member-lifecycle.js';
export * from './lifecycle-validator.js';
export * from './correlation-detection.js';
export * from './execution-quality.js';
export * from './provider-quality.js';
export * from './shadow-mode.js';
export * from './portfolio/index.js';
// strategy/ not re-exported here (name collision: americanToDecimal with risk/kelly-sizer)
// import directly: import { ExecutionSimulator } from '@unit-talk/domain/strategy'
// evaluation/ not re-exported here (name collision: computeBrierScore/computeLogLoss)
// import directly: import { computeAlphaEvaluation } from '@unit-talk/domain/evaluation'
export * from './pick-narrative.js';
export * from './stale-data.js';
export * from './market-quarantine.js';
export * from './adversarial/independent-data-path.js';
export * from './adversarial/replay.js';
export * from './adversarial/manipulation-detector.js';
export * from './adversarial/provider-anomaly.js';
export * from './adversarial/escalation.js';
export * from './adversarial/burn-in.js';
export * from './member-performance.js';
export * from './results-record.js';
export * from './game-time.js';
