import { allowedMediaUrl } from '@unit-talk/domain';
export type RightsStatus =
  | 'owned'
  | 'owner-accepted'
  | 'documented'
  | 'refused';
export type RightsPolicy = 'owner-accepted' | 'documented-only';
export const ART_DEPLOYMENT_SCOPE = 'private-server';
export const OWNER_DECISION = Object.freeze({
  decided_by: 'Griff (owner)',
  decided_at: '2026-12-12',
  decision: 'use the official everything. we arent worried',
  scope: ART_DEPLOYMENT_SCOPE,
});
export const ART_REGISTRY: Readonly<
  Record<string, { status: RightsStatus; decision?: typeof OWNER_DECISION }>
> = Object.freeze(
  Object.fromEntries([
    ...[
      'cdn.nba.com',
      'img.mlbstatic.com',
      'a.espncdn.com',
      'assets.nhle.com',
    ].map((host) => [
      host,
      { status: 'owner-accepted' as const, decision: OWNER_DECISION },
    ]),
    ['cms.nhl.bamgrid.com', { status: 'refused' as const }],
  ]),
);
export function parseRightsPolicy(value: unknown): RightsPolicy {
  if (value === 'owner-accepted' || value === 'documented-only') return value;
  throw new Error(
    'Invalid rightsPolicy: expected owner-accepted or documented-only',
  );
}
export function admits(
  status: RightsStatus,
  rightsPolicy: RightsPolicy,
  scope: string = ART_DEPLOYMENT_SCOPE,
): boolean {
  parseRightsPolicy(rightsPolicy);
  return (
    status === 'owned' ||
    status === 'documented' ||
    (status === 'owner-accepted' &&
      rightsPolicy === 'owner-accepted' &&
      scope === 'private-server')
  );
}
export function admittedUrl(
  url: string,
  rightsPolicy: RightsPolicy,
  scope: string = ART_DEPLOYMENT_SCOPE,
): RightsStatus | null {
  parseRightsPolicy(rightsPolicy);
  if (!allowedMediaUrl(url)) return null;
  const status = ART_REGISTRY[new URL(url).hostname]?.status;
  return status && admits(status, rightsPolicy, scope) ? status : null;
}
