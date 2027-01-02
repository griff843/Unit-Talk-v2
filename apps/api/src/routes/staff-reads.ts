import type { AuthContext } from '../auth.js';
import { canReadMemberPicks } from './member-picks.js';

/** Staff reads that the Discord bot also shows in its own commands. */
const STAFF_AND_BOT = /^\/api\/alerts\/(recent|status|signal-quality)$/;

const STAFF = [
  /^\/metrics$/,
  /^\/api\/picks\/[^/]+\/(routing|promotion)-preview$/,
  /^\/api\/shadow-models\/(summary|comparison)$/,
  /^\/api\/model-health\/alerts$/,
  /^\/api\/operator\/promotion-scores$/,
  /^\/api\/model-performance$/,
  /^\/api\/qa\/pick-status\/[^/]+$/,
];

/** True for a GET that needs a key because it answers with pick, model or runtime details. */
export function isStaffRead(method: string, pathname: string): boolean {
  return method === 'GET' && (STAFF_AND_BOT.test(pathname) || STAFF.some((route) => route.test(pathname)));
}

export function canReadStaffRoute(auth: AuthContext, pathname: string): boolean {
  return auth.role === 'operator' || (STAFF_AND_BOT.test(pathname) && canReadMemberPicks(auth));
}
