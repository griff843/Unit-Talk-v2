/**
 * WORK-2026122995: sends saved pick notices to Discord, one at a time and in order.
 *
 * It runs beside the pick delivery loop and never touches the outbox. Its own failures are
 * logged and never stop pick delivery.
 */
import { discordGameTime, knownText, readStartsAt, renderPickNotice, type OriginalPost } from '@unit-talk/domain';
import type { ClaimedPickNotice, PickNoticeOutcome, PickNoticeRepository, RepositoryBundle } from '@unit-talk/db';
import { alertPickId } from './alert-card.js';

/** A request ends well before its lease, so a hung send cannot arrive after a correction. */
export const PICK_NOTICE_REQUEST_TIMEOUT_MS = 25_000;
export const PICK_NOTICE_LEASE_SECONDS = 120;
const MAX_PER_PASS = 25;

export interface DiscordRequestOptions {
  botToken: string;
  fetchImpl?: typeof fetch | undefined;
  apiBaseUrl?: string | undefined;
  requestTimeoutMs?: number | undefined;
}

export interface NoticePicture {
  png: Uint8Array;
  altText: string;
}

/** Whose pick it is and where it was posted, so an update makes sense in any channel. Never throws. */
export type FindPost = (pickId: string) => Promise<OriginalPost | null>;

export interface PickNoticeSenderOptions extends DiscordRequestOptions {
  findPost?: FindPost | undefined;
  /** The picture for a line or hedge update, or null to post its words. Never throws. */
  drawUpdate?: ((noticeId: number, body: Record<string, unknown>) => Promise<NoticePicture | null>) | undefined;
  notices: PickNoticeRepository;
  workerId: string;
}

export type PickNoticePass = Record<PickNoticeOutcome['outcome'], number>;

/** On only for exactly `true`, and only where the worker really posts to Discord. */
export function pickNoticesEnabled(
  env: { UNIT_TALK_PICK_NOTICES_ENABLED?: string | undefined },
  runtime: { adapterKind: string; dryRun: boolean; simulationMode: boolean; persistenceMode: string },
): boolean {
  return (
    env.UNIT_TALK_PICK_NOTICES_ENABLED === 'true' &&
    runtime.adapterKind === 'discord' &&
    runtime.persistenceMode === 'database' &&
    !runtime.dryRun &&
    !runtime.simulationMode
  );
}

const SNOWFLAKE = /^\d{17,20}$/u;
const FIND_POST_TIMEOUT_MS = 5_000;

/** Reads the pick's own sent post and its receipt. Without a receipt the capper is still named. */
export function createPostFinder(
  repositories: Pick<RepositoryBundle, 'outbox' | 'receipts'>,
  timeoutMs = FIND_POST_TIMEOUT_MS,
): (pickId: string) => Promise<OriginalPost | null> {
  const find = async (pickId: string): Promise<OriginalPost | null> => {
    const sent = (await repositories.outbox.listByPickId(pickId)).find(
      (row) => row.status === 'sent' && row.target === 'discord:official-picks',
    );
    const payload = sent?.payload as { metadata?: { capper?: unknown } | null } | null | undefined;
    const capper = knownText(payload?.metadata?.capper);
    if (!sent || !capper) return null;
    const receipt = await repositories.receipts.findLatestByOutboxId(sent.id, 'discord.message').catch(() => null);
    const guild = (receipt?.payload as { guildId?: unknown } | null | undefined)?.guildId;
    const ids = [guild, receipt?.channel, receipt?.external_id];
    return {
      capper,
      url: ids.every((id) => typeof id === 'string' && SNOWFLAKE.test(id)) ? `https://discord.com/channels/${ids.join('/')}` : null,
    };
  };
  return async (pickId) => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
    try {
      return await Promise.race([find(pickId), late]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Sends what is waiting and allowed. Stops at the first sign that Discord is refusing work. */
export async function sendPickNotices(options: PickNoticeSenderOptions): Promise<PickNoticePass> {
  const pass: PickNoticePass = { sent: 0, refused: 0, retry: 0, unresolved: 0 };
  for (let count = 0; count < MAX_PER_PASS; count += 1) {
    const notice = await options.notices.claim(options.workerId, PICK_NOTICE_LEASE_SECONDS);
    if (!notice) break;
    const picture = notice.kind === 'line' && options.drawUpdate ? await options.drawUpdate(notice.id, notice.body) : null;
    const pickId = notice.kind === 'line' || notice.kind === 'availability' ? alertPickId(notice.body) : null;
    const post = pickId && options.findPost ? await options.findPost(pickId) : null;
    const outcome = await postNotice(notice, options, picture, post);
    await options.notices.finish(notice, options.workerId, outcome);
    pass[outcome.outcome] += 1;
    if (outcome.outcome === 'retry' || outcome.outcome === 'unresolved') break;
  }
  return pass;
}

/** Discord's codes for an archived and for a locked thread. Nothing was posted. */
const THREAD_CLOSED: unknown[] = [50083, 160005];

async function postNotice(
  notice: ClaimedPickNotice,
  options: PickNoticeSenderOptions,
  picture: NoticePicture | null,
  post: OriginalPost | null,
  reopened = false,
): Promise<PickNoticeOutcome> {
  const rendering = renderPickNotice(notice.kind, notice.body, post);
  if (!rendering.ok) return { outcome: 'refused', reason: rendering.reason };

  let response: Response;
  try {
    const message = {
      allowed_mentions: { parse: [] },
      // Discord drops a second message with the same nonce for a few minutes.
      nonce: `notice-${notice.id}`,
      enforce_nonce: true,
    };
    response = await discordRequest(
      options,
      'POST',
      `/channels/${notice.channelId}/messages`,
      picture ? withPicture(message, rendering.embed.title, picture, post, discordGameTime(readStartsAt(notice.body))) : { ...message, embeds: [rendering.embed] },
    );
  } catch (error) {
    // The request may have reached Discord before it failed.
    return { outcome: 'unresolved', reason: describe(error) };
  }

  if (response.status === 429) {
    return { outcome: 'retry', reason: 'Discord rate limit', retrySeconds: await readRetryAfter(response) };
  }
  if (response.status >= 400 && response.status < 500) {
    const text = await readText(response);
    if (!reopened && isThreadClosed(text)) return (await reopenThread(notice, options)) ?? postNotice(notice, options, picture, post, true);
    // Nothing was posted. Discord may have refused only the picture, so the words go out instead.
    if (picture && response.status !== 401 && response.status !== 404) return postNotice(notice, options, null, post, reopened);
    return { outcome: 'refused', reason: `HTTP ${response.status}: ${text}` };
  }
  if (!response.ok) return { outcome: 'unresolved', reason: `HTTP ${response.status}` };
  try {
    const id = ((await response.json()) as { id?: unknown } | null)?.id;
    if (typeof id === 'string' && id) return { outcome: 'sent', messageId: id };
  } catch {
    // Fall through: Discord accepted it, but there is no id to record.
  }
  return { outcome: 'unresolved', reason: 'Discord accepted the message but returned no id' };
}

/**
 * A locked thread that went quiet is archived, and Discord then refuses messages to it. Pick
 * delivery reopens it the same way. `locked` is left out, so the lock stays as it was.
 * Null when it is open again. Every failure here is before any message was posted.
 */
async function reopenThread(
  notice: ClaimedPickNotice,
  options: PickNoticeSenderOptions,
): Promise<PickNoticeOutcome | null> {
  let response: Response;
  try {
    response = await discordRequest(options, 'PATCH', `/channels/${notice.channelId}`, { archived: false });
  } catch (error) {
    return { outcome: 'retry', reason: `reopening the thread: ${describe(error)}`, retrySeconds: 30 };
  }
  if (response.ok) return null;
  const reason = `reopening the thread: HTTP ${response.status}: ${await readText(response)}`;
  if (response.status === 429) return { outcome: 'retry', reason, retrySeconds: await readRetryAfter(response) };
  return response.status >= 500 ? { outcome: 'retry', reason, retrySeconds: 30 } : { outcome: 'refused', reason };
}

/** The title above the picture is what a phone notification shows. */
function withPicture(message: object, title: string, picture: NoticePicture, post: OriginalPost | null, starts: string | null): FormData {
  const filename = 'pick-update.png';
  const plain = (value: string): string => value.replace(/([\\*_~`|[\]])/gu, '\\$1');
  const [what, ...about] = plain(title).split(' · ');
  const source = post ? `Pick by ${plain(post.capper)}${post.url ? ` · [See the original pick](${post.url})` : ''}` : '';
  const form = new FormData();
  form.append('payload_json', JSON.stringify({
    ...message,
    content: [`**${what}**`, ...about].join(' · ') + [starts ? `Game starts ${starts}` : '', source].filter(Boolean).map((line) => `\n${line}`).join(''),
    attachments: [{ id: 0, filename, description: picture.altText.slice(0, 1024) }],
  }));
  form.append('files[0]', new Blob([new Uint8Array(picture.png)], { type: 'image/png' }), filename);
  return form;
}

/** Each request has its own time limit. Four of them and a drawing still end inside the lease. */
export function discordRequest(options: DiscordRequestOptions, method: string, path: string, body?: object): Promise<Response> {
  return (options.fetchImpl ?? fetch)(`${options.apiBaseUrl ?? 'https://discord.com/api/v10'}${path}`, {
    method,
    signal: AbortSignal.timeout(options.requestTimeoutMs ?? PICK_NOTICE_REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: `Bot ${options.botToken}`,
      // A form sets its own content type, with its boundary.
      ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}),
  });
}

const isThreadClosed = (text: string): boolean => THREAD_CLOSED.includes(readDiscordCode(text));

/** Discord's own error code, or undefined when the answer has none. */
export function readDiscordCode(text: string): unknown {
  try {
    return (JSON.parse(text) as { code?: unknown } | null)?.code;
  } catch {
    return undefined;
  }
}

export async function readRetryAfter(response: Response): Promise<number> {
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.ceil(seconds), 3600) : 5;
}

async function readText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 300);
  } catch {
    return 'no readable answer';
  }
}

export function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

type LoopOptions = { workerId: string; pollIntervalMs: number; log: (line: Record<string, unknown>) => void };

export function startPickNoticeLoop(options: PickNoticeSenderOptions & LoopOptions): () => void {
  return repeatPass('pick-notices', options, () => sendPickNotices(options));
}

/** Runs passes until stopped. The timer never keeps the process alive by itself. */
export function repeatPass(name: string, options: LoopOptions, send: () => Promise<Record<string, number>>): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const run = async () => {
    try {
      const pass = await send();
      if (Object.values(pass).some((count) => count > 0)) {
        options.log({ event: `worker.${name}`, workerId: options.workerId, ...pass });
      }
    } catch (error) {
      options.log({ event: `worker.${name}-failed`, workerId: options.workerId, error: describe(error) });
    }
    if (!stopped) {
      timer = setTimeout(() => void run(), options.pollIntervalMs);
      timer.unref();
    }
  };
  void run();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
