import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FirstWeeksAnswer } from '@unit-talk/contracts';
import { FIRST_WEEKS_NOTE_MAX } from '@unit-talk/contracts';
import type { ApiRuntimeDependencies } from '../server.js';
import { readJsonBody } from '../server.js';
import type { AuthContext } from '../auth.js';
import { answerYes, cleanName, createFirstWeeksOptions, passOn, type FirstWeeksOptions } from '../first-weeks.js';
import { writeJson } from '../http-utils.js';
import { canReadMemberPicks } from './member-picks.js';

const SNOWFLAKE = /^\d{17,20}$/u;

/**
 * POST /api/member/first-weeks
 *   { action: 'yes' | 'stop', discord_id, name }
 *   { action: 'note', discord_id, name, text }
 *   { action: 'done' | 'later', message_id }
 *
 * What someone tapped or wrote on a first-weeks message. Same callers as the member pick list: the
 * bot or an operator. Answers { ok, state }.
 */
export async function handleFirstWeeks(
  request: IncomingMessage,
  response: ServerResponse,
  runtime: ApiRuntimeDependencies,
  options: FirstWeeksOptions | null = createFirstWeeksOptions(runtime.environment ?? {}, runtime.repositories),
): Promise<void> {
  const auth = (request as IncomingMessage & { auth?: AuthContext }).auth;
  if (!auth || !canReadMemberPicks(auth)) {
    return writeJson(response, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'Not authorized' } });
  }
  const bad = (message: string) => writeJson(response, 400, { ok: false, error: { code: 'INVALID_REQUEST', message } });
  const say = (state: FirstWeeksAnswer) => writeJson(response, 200, { ok: true, state });
  const { action, discord_id: id, name, text, message_id: messageId } = await readJsonBody(request, runtime.bodyLimitBytes);

  if (action === 'done' || action === 'later') {
    if (!Number.isSafeInteger(messageId) || (messageId as number) < 1) return bad('message_id must be a positive number');
    if (!options) return say('off');
    return say((await options.weeks.answer(messageId as number, action)) ? 'saved' : 'gone');
  }
  if (action !== 'yes' && action !== 'stop' && action !== 'note') return bad('action must be yes, stop, note, done or later');
  if (typeof id !== 'string' || !SNOWFLAKE.test(id)) return bad('discord_id must be a numeric Discord id');
  if (typeof name !== 'string') return bad('name is required');
  if (action === 'note' && (typeof text !== 'string' || !text.trim() || text.length > FIRST_WEEKS_NOTE_MAX)) {
    return bad(`text must be 1 to ${FIRST_WEEKS_NOTE_MAX} characters`);
  }
  if (!options) return say('off');
  if (action === 'stop') {
    await options.weeks.setPermission(id, cleanName(name), null);
    return say('stopped');
  }
  return say(action === 'yes' ? await answerYes(id, name, options) : await passOn(id, name, (text as string).trim(), options));
}
