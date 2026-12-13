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
export function parseRightsPolicy(value?: string): RightsPolicy {
  if (value === undefined || value === 'owner-accepted')
    return 'owner-accepted';
  if (value === 'documented-only') return value;
  throw new Error('Invalid PRESENTATION_ART_RIGHTS_POLICY');
}
export const RIGHTS_POLICY = parseRightsPolicy(
  process.env['PRESENTATION_ART_RIGHTS_POLICY'],
);
export function admits(
  status: RightsStatus,
  policy: RightsPolicy,
  scope: string = ART_DEPLOYMENT_SCOPE,
): boolean {
  return (
    status === 'owned' ||
    status === 'documented' ||
    (status === 'owner-accepted' &&
      policy === 'owner-accepted' &&
      scope === ART_DEPLOYMENT_SCOPE)
  );
}
export function admittedUrl(
  url: string,
  policy: RightsPolicy,
  scope: string = ART_DEPLOYMENT_SCOPE,
): RightsStatus | null {
  if (!allowedMediaUrl(url)) return null;
  const status = ART_REGISTRY[new URL(url).hostname]?.status;
  return status && admits(status, policy, scope) ? status : null;
}
