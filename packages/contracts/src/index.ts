export const memberTiers = [
  'free',
  'trial',
  'vip',
  'vip-plus',
  'capper',
  'operator',
] as const;

export type MemberTier = (typeof memberTiers)[number];

export const canonicalWriter = 'api' as const;

export const writerRoles = [
  'submitter',
  'promoter',
  'poster',
  'settler',
  'operator_override',
] as const;

export type WriterRole = (typeof writerRoles)[number];

export * from './distribution.js';
export * from './dispatch-ledger.js';
export * from './submission.js';
export * from './smart-form.js';
export * from './delivery-audience.js';
export * from './picks.js';
export * from './personal-alerts.js';
export * from './promotion.js';
export * from './settlement.js';
export * from './ticket.js';
export * from './reference-data.js';
export * from './provider-offers.js';
export * from './shadow-mode.js';
export * from './invariant-registry.js';
export * from './operator-role.js';
export * from './dual-auth.js';
export * from './approval-expiration.js';
export * from './governance-rollback.js';
