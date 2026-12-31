// Independent expectation for the daily production monitor. Change with deploy.yml.
export const deployedDeliveryPolicy = {
  environment: 'production',
  mode: 'human-capper',
  targets: ['discord:official-picks'],
} as const;

export function validDeliveryPolicy(value: unknown): value is {
  environment: 'production';
  mode: 'human-capper' | 'human-capper-data';
  targets: readonly ['discord:official-picks'];
} {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return p.environment === 'production' &&
    (p.mode === 'human-capper' || p.mode === 'human-capper-data') &&
    Array.isArray(p.targets) && p.targets.length === 1 &&
    p.targets[0] === 'discord:official-picks';
}
