/**
 * Sends the private messages of members who tapped "I'm on this", one at a time.
 *
 * An alert about an open pick repeats what its channel was already told, so this can never
 * say more, or say it sooner. A result comes from the settlement. Its own failures are logged and
 * never stop picks or channel updates.
 */
import { stopButtonRow } from '@unit-talk/contracts';
import type { ClaimedPersonalNotice, PersonalAlertRepository, PersonalNoticeOutcome } from '@unit-talk/db';
import { renderPickNotice } from '@unit-talk/domain';
import {
  describe, discordRequest, pickNoticesEnabled, PICK_NOTICE_LEASE_SECONDS, readDiscordCode, readRetryAfter, repeatPass,
  type DiscordRequestOptions, type FindPost,
} from './pick-notices.js';

const MAX_PER_PASS = 25;
/** The member's settings refuse private messages, or the bot and the member share no server. */
const CANNOT_MESSAGE: unknown[] = [50007, 50278];

export interface PersonalAlertSenderOptions extends DiscordRequestOptions {
  alerts: PersonalAlertRepository;
  workerId: string;
  guildId: string;
  /** Holding any one of these lets a member see open picks. */
  accessRoleIds: readonly string[];
  findPost?: FindPost | undefined;
  now?: (() => number) | undefined;
}

/** Null when the setting is off, or when who may see open picks can't be checked. */
export function readPersonalAlertSettings(
  env: Record<string, unknown>,
  runtime: Parameters<typeof pickNoticesEnabled>[1],
): { guildId: string; accessRoleIds: string[] } | null {
  // The same runtime rules as channel updates, which these messages follow.
  if (env['UNIT_TALK_PERSONAL_ALERTS_ENABLED'] !== 'true' || !pickNoticesEnabled(env, runtime)) return null;
  const read = (key: string) => (typeof env[key] === 'string' ? (env[key] as string).trim() : '');
  const guildId = read('DISCORD_GUILD_ID');
  const required = [read('DISCORD_VIP_ROLE_ID'), read('DISCORD_VIP_PLUS_ROLE_ID')];
  if (!guildId || required.includes('')) return null;
  const others = ['DISCORD_TRIAL_ROLE_ID', 'DISCORD_CAPPER_ROLE_ID', 'DISCORD_OPERATOR_ROLE_ID'].map(read).filter(Boolean);
  return { guildId, accessRoleIds: [...required, ...others] };
}

export type PersonalAlertPass = Record<PersonalNoticeOutcome['outcome'], number>;

export async function sendPersonalAlerts(options: PersonalAlertSenderOptions): Promise<PersonalAlertPass> {
  const pass: PersonalAlertPass = { sent: 0, refused: 0, retry: 0, unresolved: 0, blocked: 0, 'no-access': 0 };
  for (let count = 0; count < MAX_PER_PASS; count += 1) {
    const notice = await options.alerts.claim(options.workerId, PICK_NOTICE_LEASE_SECONDS);
    if (!notice) break;
    const outcome = await sendOne(notice, options);
    await options.alerts.finish(notice, options.workerId, outcome);
    pass[outcome.outcome] += 1;
    // Discord is slow or refusing work. One member's own settings are no reason to stop.
    if (outcome.outcome === 'retry' || outcome.outcome === 'unresolved') break;
  }
  return pass;
}

async function sendOne(notice: ClaimedPersonalNotice, options: PersonalAlertSenderOptions): Promise<PersonalNoticeOutcome> {
  // A settled result is free for everyone. Anything about an open pick needs a current membership.
  const open = notice.kind !== 'result' && notice.kind !== 'correction';
  const post = open && options.findPost ? await options.findPost(notice.pickId) : null;
  const rendering = renderPickNotice(notice.kind, notice.body, post);
  if (!rendering.ok) return { outcome: 'refused', reason: rendering.reason };
  if (open) {
    const refusal = await checkAccess(notice.discordId, options);
    if (refusal) return refusal;
    if (notice.expiresAt && Date.parse(notice.expiresAt) <= (options.now ?? Date.now)()) {
      return { outcome: 'refused', reason: 'it expired while the membership was checked' };
    }
  }

  let response: Response;
  try {
    response = await discordRequest(options, 'POST', `/channels/${notice.channelId}/messages`, {
      // Updates are written for members deciding whether to bet. This reader already has.
      ...(open ? { content: "Update on a pick you're already on:" } : {}),
      embeds: [rendering.embed],
      components: [stopButtonRow(notice.pickId)],
      allowed_mentions: { parse: [] },
      nonce: `personal-${notice.id}`,
      enforce_nonce: true,
    });
  } catch (error) {
    return { outcome: 'unresolved', reason: describe(error) };
  }
  if (response.status === 429) return rateLimited(response);
  const body = await readBody(response);
  if (response.status >= 400 && response.status < 500) {
    const reason = `HTTP ${response.status}: ${body.slice(0, 300)}`;
    return { outcome: CANNOT_MESSAGE.includes(readDiscordCode(body)) ? 'blocked' : 'refused', reason };
  }
  if (!response.ok) return { outcome: 'unresolved', reason: `HTTP ${response.status}` };
  const id = readId(body);
  return id ? { outcome: 'sent', messageId: id } : { outcome: 'unresolved', reason: 'Discord accepted the message but returned no id' };
}

/** Null when the member may see open picks. An unreadable answer is tried again, never taken as a yes. */
async function checkAccess(discordId: string, options: PersonalAlertSenderOptions): Promise<PersonalNoticeOutcome | null> {
  const failed = (reason: string): PersonalNoticeOutcome => ({ outcome: 'retry', reason: `checking membership: ${reason}`, retrySeconds: 30 });
  let response: Response;
  try {
    response = await discordRequest(options, 'GET', `/guilds/${options.guildId}/members/${discordId}`);
  } catch (error) {
    return failed(describe(error));
  }
  if (response.status === 429) return rateLimited(response);
  const body = await readBody(response);
  // 10007: not in the server. Any other 404 is a wrong setting, not a fact about the member.
  if (response.status === 404 && readDiscordCode(body) === 10007) return { outcome: 'no-access', reason: 'left the server' };
  if (!response.ok) return failed(`HTTP ${response.status}`);
  try {
    const roles = (JSON.parse(body) as { roles?: unknown }).roles;
    if (!Array.isArray(roles)) return failed('no roles in the answer');
    return roles.some((role) => options.accessRoleIds.includes(role as string))
      ? null
      : { outcome: 'no-access', reason: 'no role that may see open picks' };
  } catch {
    return failed('unreadable answer');
  }
}

async function rateLimited(response: Response): Promise<PersonalNoticeOutcome> {
  return { outcome: 'retry', reason: 'Discord rate limit', retrySeconds: await readRetryAfter(response) };
}

async function readBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function readId(body: string): string | null {
  try {
    const id = (JSON.parse(body) as { id?: unknown } | null)?.id;
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

export function startPersonalAlertLoop(
  options: PersonalAlertSenderOptions & { pollIntervalMs: number; log: (line: Record<string, unknown>) => void },
): () => void {
  return repeatPass('personal-alerts', options, () => sendPersonalAlerts(options));
}
