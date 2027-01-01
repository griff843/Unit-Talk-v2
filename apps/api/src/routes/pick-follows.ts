import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApiRuntimeDependencies } from '../server.js';
import { readJsonBody } from '../server.js';
import type { AuthContext } from '../auth.js';
import { writeJson } from '../http-utils.js';
import { canReadMemberPicks } from './member-picks.js';

const SNOWFLAKE = /^\d{17,20}$/u;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

/**
 * POST /api/member/pick-follows       { discord_id, pick_id, channel_id }
 * POST /api/member/pick-follows/stop  { discord_id, pick_id | null, reason: 'member' | 'blocked' }
 *
 * The "I'm on this" button. The bot checks the member's role before it calls; the database decides
 * whether the pick may be followed. Same callers as the member pick list: the bot or an operator.
 */
export async function handlePickFollows(
  request: IncomingMessage,
  response: ServerResponse,
  runtime: ApiRuntimeDependencies,
  stop: boolean,
): Promise<void> {
  const auth = (request as IncomingMessage & { auth?: AuthContext }).auth;
  if (!auth || !canReadMemberPicks(auth)) {
    return writeJson(response, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'Not authorized to change pick alerts' } });
  }
  const bad = (message: string) => writeJson(response, 400, { ok: false, error: { code: 'INVALID_REQUEST', message } });
  const body = await readJsonBody(request, runtime.bodyLimitBytes);
  const { discord_id: discordId, pick_id: pickId, channel_id: channelId, reason } = body;
  if (typeof discordId !== 'string' || !SNOWFLAKE.test(discordId)) return bad('discord_id must be a numeric Discord id');
  const validPick = typeof pickId === 'string' && UUID.test(pickId);
  const alerts = runtime.repositories.personalAlerts;
  const unavailable = () =>
    writeJson(response, 503, { ok: false, error: { code: 'PICK_ALERTS_UNAVAILABLE', message: 'Pick alerts need a database' } });

  if (stop) {
    if (!validPick && pickId !== null) return bad('pick_id must be a pick id, or null for every pick');
    if (reason !== 'member' && reason !== 'blocked') return bad('reason must be member or blocked');
    if (!alerts) return unavailable();
    return writeJson(response, 200, { ok: true, stopped: await alerts.stop(discordId, validPick ? pickId : null, reason) });
  }
  if (!validPick) return bad('pick_id must be a pick id');
  if (typeof channelId !== 'string' || !SNOWFLAKE.test(channelId)) return bad('channel_id must be a numeric Discord id');
  if (!alerts) return unavailable();
  return writeJson(response, 200, { ok: true, ...(await alerts.follow(discordId, pickId, channelId)) });
}
