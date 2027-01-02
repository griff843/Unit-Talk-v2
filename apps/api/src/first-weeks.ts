/**
 * A member's first weeks. On days 2 and 20 the owner gets a private reminder to message the member
 * themselves. On day 5 the bot messages a member who said yes. Who is due, when, and that each
 * message goes out once are decided in the database (member_weeks_*). Everything waits on two
 * switches there, and a missing switch is off.
 *
 * Discord's answer decides the outcome. An unclear one is never sent to a member again.
 */
import { hostname } from 'node:os';
import { firstWeeksButtonId, type FirstWeeksAnswer } from '@unit-talk/contracts';
import type {
  FirstWeeksMessage, FirstWeeksOutcome, FirstWeeksRooms, MemberPlan, MemberWeeksRepository, PaidMember, RepositoryBundle,
} from '@unit-talk/db';
import type { GoldBannerText } from '@unit-talk/presentation-cards';
import { computeRecapSummary } from './recap-service.js';
import { computeTrialEffectiveUntil } from './trial-expiry-service.js';
import {
  BUTTONS, dayFiveWords, dayTwentyBanner, dayTwentyOpener, dayTwoOpener, recordText, unitsText, welcomeWords,
  type MemberRun, type Words,
} from './first-weeks-words.js';

export const FIRST_WEEKS_INTERVAL_MS = 5 * 60_000;
const LEASE_SECONDS = 180;
const REQUEST_TIMEOUT_MS = 25_000;
const MAX_PER_PASS = 25;
const GOLD = 0xc9a24b;
/** The member's settings refuse private messages, or the bot and the member share no server. */
const CANNOT_MESSAGE: unknown[] = [50007, 50278];
/** Discord's flag for a message laid out from parts, which puts the picture above the words. */
const IN_PARTS = 1 << 15;
const PLAN_NAMES: Record<MemberPlan, string> = { trial: '$1 trial', vip: 'VIP', 'vip-plus': 'VIP+' };

export interface FirstWeeksSettings {
  botToken: string;
  guildId: string;
  /** Highest plan first. */
  planRoles: readonly (readonly [roleId: string, plan: MemberPlan])[];
  staffRoleIds: readonly string[];
}

/** Null when the bot can't tell who pays: then nothing starts. */
export function readFirstWeeksSettings(env: object): FirstWeeksSettings | null {
  const values = env as Record<string, unknown>;
  const read = (key: string): string => {
    const value = values[key];
    return typeof value === 'string' && /^[0-9]{17,20}$/u.test(value.trim()) ? value.trim() : '';
  };
  const token = values['DISCORD_BOT_TOKEN'];
  const guildId = read('DISCORD_GUILD_ID'), vip = read('DISCORD_VIP_ROLE_ID'), plus = read('DISCORD_VIP_PLUS_ROLE_ID');
  const trial = read('DISCORD_TRIAL_ROLE_ID');
  if (typeof token !== 'string' || !token.trim() || !guildId || !vip || !plus) return null;
  return {
    botToken: token.trim(),
    guildId,
    planRoles: [[plus, 'vip-plus'], [vip, 'vip'], ...(trial ? [[trial, 'trial'] as const] : [])],
    staffRoleIds: [read('DISCORD_CAPPER_ROLE_ID'), read('DISCORD_OPERATOR_ROLE_ID')].filter(Boolean),
  };
}

export interface FirstWeeksOptions extends FirstWeeksSettings {
  weeks: MemberWeeksRepository;
  /** Every official pick that settled between two moments, counted like a recap. */
  countRun: (from: string, to: Date) => Promise<MemberRun>;
  /** A PNG, or null to send the words alone. */
  draw: (text: GoldBannerText) => Promise<Buffer | null>;
  workerId?: string | undefined;
  now?: (() => Date) | undefined;
  fetchImpl?: typeof fetch | undefined;
  apiBaseUrl?: string | undefined;
  log?: ((line: Record<string, unknown>) => void) | undefined;
}

// ---------------------------------------------------------------------------
// The pass: who is a member now, then what is due
// ---------------------------------------------------------------------------

export type FirstWeeksPass = Partial<Record<FirstWeeksOutcome['outcome'] | 'new', number>>;

export async function runFirstWeeks(options: FirstWeeksOptions): Promise<FirstWeeksPass> {
  const pass: FirstWeeksPass = {};
  const [reminders, dayFive] = await Promise.all([
    options.weeks.isOpen('member-reminders'), options.weeks.isOpen('member-day-five'),
  ]);
  // With both off nobody is recorded, so nobody who joined before the switch gets a message.
  if (!reminders && !dayFive) return pass;
  const isNew = await options.weeks.read(await readPaidMembers(options));
  if (isNew > 0) pass.new = isNew;

  const worker = options.workerId ?? `api:${hostname()}:${process.pid}`;
  for (let count = 0; count < MAX_PER_PASS; count += 1) {
    const message = await options.weeks.claim(worker, LEASE_SECONDS);
    if (!message) break;
    const outcome = await sendOne(message, options);
    await options.weeks.finish(message, worker, outcome);
    pass[outcome.outcome] = (pass[outcome.outcome] ?? 0) + 1;
    if (outcome.outcome !== 'sent') {
      options.log?.({ event: 'first-weeks.not-sent', id: message.id, day: message.day, outcome: outcome.outcome, reason: outcome.reason });
    }
    // Discord is slow or refusing work. One member's own settings are no reason to stop.
    if (outcome.outcome === 'retry' || outcome.outcome === 'unresolved') break;
  }
  return pass;
}

interface GuildMember {
  nick?: string | null;
  roles?: unknown;
  user?: { id?: unknown; username?: string; global_name?: string | null; bot?: boolean };
}

/** Everyone holding a paid role. Throws unless every page was read, so a half list is never saved. */
async function readPaidMembers(options: FirstWeeksOptions): Promise<PaidMember[]> {
  const paid: PaidMember[] = [];
  let after = '0', total = 0;
  for (;;) {
    const response = await call(options, 'GET', `/guilds/${options.guildId}/members?limit=1000&after=${after}`);
    if (!response.ok) throw new Error(`reading members: HTTP ${response.status}`);
    const page = (await response.json()) as GuildMember[];
    if (!Array.isArray(page)) throw new Error('reading members: not a list');
    total += page.length;
    for (const { user, nick, roles } of page) {
      if (typeof user?.id !== 'string' || !Array.isArray(roles)) throw new Error('reading members: an entry has no id or roles');
      if (user.bot) continue;
      const plan = options.planRoles.find(([role]) => roles.includes(role))?.[1];
      if (!plan) continue;
      paid.push({
        id: user.id, plan, name: cleanName(nick || user.global_name || user.username || ''),
        staff: options.staffRoleIds.some((role) => roles.includes(role)),
      });
    }
    const last = page.at(-1)?.user?.id as string | undefined;
    if (page.length < 1000 || !last) break;
    after = last;
  }
  // The bot itself is always a member, so an empty server is a wrong answer.
  if (total === 0) throw new Error('reading members: the list is empty');
  return paid;
}

/** A member picks their own name, so it must not format, mention or link anything. */
export function cleanName(name: string): string {
  const plain = name.replace(/[\p{C}\\*_~`|<>[\]()#@:/]/gu, '').replace(/\s+/gu, ' ').trim();
  return [...plain].slice(0, 32).join('').trim() || 'there';
}

// ---------------------------------------------------------------------------
// One message
// ---------------------------------------------------------------------------

async function sendOne(message: FirstWeeksMessage, options: FirstWeeksOptions): Promise<FirstWeeksOutcome> {
  let form: FormData;
  try {
    form = message.day === 5 ? await dayFive(message, options) : await reminder(message, options);
  } catch (error) {
    // Nothing was sent. The record could not be read, so wait and try again.
    return { outcome: 'retry', reason: `preparing: ${describe(error)}`, retrySeconds: 300 };
  }
  const outcome = await post(options, message.channelId, form);
  // A wrong channel or a missing permission is ours to fix, and a reminder may be a little late.
  return message.day !== 5 && (outcome.outcome === 'refused' || outcome.outcome === 'blocked')
    ? { outcome: 'retry', reason: outcome.reason, retrySeconds: 3600 }
    : outcome;
}

async function dayFive(message: FirstWeeksMessage, options: FirstWeeksOptions): Promise<FormData> {
  const run = await options.countRun(message.joinedAt, now(options));
  const ends = message.plan === 'trial' ? easternDate(computeTrialEffectiveUntil(new Date(message.joinedAt))) : null;
  const rooms = await openRooms(options);
  if (!rooms) throw new Error('a room is not set');
  return inParts(options, dayFiveWords(message.name, run, ends), `weeks-${message.id}`, [
    link(BUTTONS.cappers, options.guildId, rooms.cappers),
    link(BUTTONS.results, options.guildId, rooms.recaps),
    button(1, BUTTONS.note, firstWeeksButtonId({ action: 'note' })),
  ]);
}

async function reminder(message: FirstWeeksMessage, options: FirstWeeksOptions): Promise<FormData> {
  const { name, day, id } = message;
  let opener = dayTwoOpener(name, id);
  let picture: GoldBannerText | null = null;
  const fields = [
    { name: 'Joined', value: easternDate(new Date(message.joinedAt)), inline: true },
    { name: 'Plan', value: PLAN_NAMES[message.plan], inline: true },
  ];
  if (day === 20) {
    const run = await options.countRun(message.joinedAt, now(options));
    opener = dayTwentyOpener(name, id);
    picture = dayTwentyBanner(run);
    fields.push({ name: 'Official picks since then', value: `${recordText(run)}, ${unitsText(run.units)}`, inline: false });
  }
  const png = picture ? await options.draw(picture).catch(() => null) : null;
  return withPicture(png, {
    embeds: [{
      color: GOLD,
      title: `Day ${day}: say hello to ${name}`,
      url: `https://discord.com/users/${message.discordId}`,
      description:
        `<@${message.discordId}>\n\n**Something you could send**\n${opener}` +
        (day === 20 ? '\n\nSave the picture below and send it with your message.' : '') +
        (message.reminded > 0 ? '\n\n-# Second reminder. There won\'t be a third.' : ''),
      fields,
      ...(png ? { image: { url: 'attachment://unit-talk.png' } } : {}),
    }],
    components: [row([
      button(3, BUTTONS.done, firstWeeksButtonId({ action: 'done', messageId: id })),
      button(2, BUTTONS.later, firstWeeksButtonId({ action: 'later', messageId: id })),
    ])],
    nonce: `weeks-${id}-${message.attempt}`,
    enforce_nonce: true,
  });
}

// ---------------------------------------------------------------------------
// Taps and answers, passed on by the bot
// ---------------------------------------------------------------------------

export async function answerYes(discordId: string, rawName: string, options: FirstWeeksOptions): Promise<FirstWeeksAnswer> {
  const name = cleanName(rawName);
  const rooms = (await options.weeks.isOpen('member-day-five')) ? await openRooms(options) : null;
  if (!rooms) return 'off';
  const opened = await call(options, 'POST', '/users/@me/channels', { recipient_id: discordId });
  const channelId = ((await opened.json().catch(() => null)) as { id?: unknown } | null)?.id;
  if (!opened.ok || typeof channelId !== 'string') return 'failed';
  const form = await inParts(options, welcomeWords(name, rooms), `weeks-yes-${discordId}`.slice(0, 25), [
    link(BUTTONS.picks, options.guildId, rooms.cappers),
    button(1, BUTTONS.note, firstWeeksButtonId({ action: 'note' })),
    button(2, BUTTONS.stop, firstWeeksButtonId({ action: 'stop' })),
  ]);
  // Their yes is saved first, so a welcome that arrives always has one behind it.
  await options.weeks.setPermission(discordId, name, channelId);
  const outcome = await post(options, channelId, form);
  if (outcome.outcome === 'sent' || outcome.outcome === 'unresolved') return 'on';
  await options.weeks.setPermission(discordId, name, null);
  return outcome.outcome === 'blocked' ? 'blocked' : 'failed';
}

/** Passes a member's words to the owner's channel. They are not saved anywhere else. */
export async function passOn(discordId: string, rawName: string, text: string, options: FirstWeeksOptions): Promise<FirstWeeksAnswer> {
  const { owner } = await options.weeks.rooms();
  if (!owner || !(await options.weeks.saidYes(discordId))) return 'off';
  const form = withPicture(null, {
    embeds: [{
      color: GOLD,
      title: `${cleanName(rawName)} wrote to you`,
      description: `<@${discordId}>\n\n${text.slice(0, 1_500)}`,
      footer: { text: 'Answer from your own account. The bot does not reply for you.' },
    }],
  });
  const outcome = await post(options, owner, form);
  return outcome.outcome === 'sent' ? 'passed-on' : 'failed';
}

// ---------------------------------------------------------------------------
// Discord
// ---------------------------------------------------------------------------

const button = (style: number, label: string, custom_id: string) => ({ type: 2, style, label, custom_id });
const link = (label: string, guildId: string, channelId: string) =>
  ({ type: 2, style: 5, label, url: `https://discord.com/channels/${guildId}/${channelId}` });
const row = (components: object[]) => ({ type: 1, components });

async function inParts(options: FirstWeeksOptions, words: Words, nonce: string, buttons: object[]): Promise<FormData> {
  const png = await options.draw(words.banner).catch(() => null);
  return withPicture(png, {
    flags: IN_PARTS,
    components: [{
      type: 17,
      accent_color: GOLD,
      components: [
        ...(png ? [{ type: 12, items: [{ media: { url: 'attachment://unit-talk.png' }, description: altText(words.banner) }] }] : []),
        { type: 10, content: words.text },
        row(buttons),
      ],
    }],
    nonce,
    enforce_nonce: true,
  });
}

const altText = (text: GoldBannerText): string => `${text.label}, ${text.detail}. ${text.top} ${text.big}. ${text.bottom}.`;

function withPicture(png: Buffer | null, body: object): FormData {
  const form = new FormData();
  form.append('payload_json', JSON.stringify({
    ...body,
    ...(png ? { attachments: [{ id: 0, filename: 'unit-talk.png' }] } : {}),
    // Nobody is pinged, whatever a name or a note contains.
    allowed_mentions: { parse: [] },
  }));
  if (png) form.append('files[0]', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'unit-talk.png');
  return form;
}

async function openRooms(options: FirstWeeksOptions): Promise<{ [K in keyof FirstWeeksRooms]: string } | null> {
  const { owner, cappers, recaps, help } = await options.weeks.rooms();
  return owner && cappers && recaps && help ? { owner, cappers, recaps, help } : null;
}

async function post(options: FirstWeeksOptions, channelId: string, form: FormData): Promise<FirstWeeksOutcome> {
  let response: Response;
  try {
    response = await call(options, 'POST', `/channels/${channelId}/messages`, form);
  } catch (error) {
    // The request may have reached Discord before it failed.
    return { outcome: 'unresolved', reason: describe(error) };
  }
  const body = await response.text().catch(() => '');
  if (response.status === 429) {
    const seconds = Number(response.headers.get('retry-after'));
    return { outcome: 'retry', reason: 'Discord rate limit', retrySeconds: Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.ceil(seconds), 3600) : 60 };
  }
  const { code, id } = readAnswer(body);
  if (response.status >= 400 && response.status < 500) {
    return { outcome: CANNOT_MESSAGE.includes(code) ? 'blocked' : 'refused', reason: `HTTP ${response.status}: ${body.slice(0, 300)}` };
  }
  if (!response.ok) return { outcome: 'unresolved', reason: `HTTP ${response.status}` };
  return typeof id === 'string' && id
    ? { outcome: 'sent', messageId: id }
    : { outcome: 'unresolved', reason: 'Discord accepted the message but returned no id' };
}

function readAnswer(body: string): { code?: unknown; id?: unknown } {
  try {
    return (JSON.parse(body) as { code?: unknown; id?: unknown } | null) ?? {};
  } catch {
    return {};
  }
}

function call(options: FirstWeeksOptions, method: string, path: string, body?: object): Promise<Response> {
  const form = body instanceof FormData;
  return (options.fetchImpl ?? fetch)(`${options.apiBaseUrl ?? 'https://discord.com/api/v10'}${path}`, {
    method,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { Authorization: `Bot ${options.botToken}`, ...(body && !form ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
  });
}

const now = (options: FirstWeeksOptions): Date => options.now?.() ?? new Date();
const describe = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));
const easternDate = (at: Date): string =>
  at.toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric' });

// ---------------------------------------------------------------------------
// The real parts
// ---------------------------------------------------------------------------

/** Null without a database or without the settings that say who pays. */
export function createFirstWeeksOptions(env: object, repositories: RepositoryBundle): FirstWeeksOptions | null {
  const settings = readFirstWeeksSettings(env);
  if (!settings || !repositories.memberWeeks) return null;
  return {
    ...settings,
    weeks: repositories.memberWeeks,
    log: (line) => console.log(JSON.stringify({ service: 'first-weeks', ...line })),
    countRun: async (from, to) => {
      const window = { startsAt: new Date(from).toISOString(), endsAt: to.toISOString(), label: 'First weeks' };
      const summary = await computeRecapSummary('daily', repositories, to, window);
      return summary
        ? { wins: summary.wins, losses: summary.losses, pushes: summary.pushes, units: summary.netUnits }
        : { wins: 0, losses: 0, pushes: 0, units: 0 };
    },
    draw: async (text) => {
      // Loaded here, so an API with this off never loads the image library.
      const cards = await import('@unit-talk/presentation-cards');
      const card = await cards.renderCard(
        'gold-banner', cards.GOLD_BANNER_VERSION, text,
        () => cards.goldBanner(text, { rightsPolicy: 'owner-accepted' }),
        { rightsPolicy: 'owner-accepted', deadlineMs: 5_000 },
      );
      return card?.png ?? null;
    },
  };
}

export function startFirstWeeks(options: FirstWeeksOptions): () => void {
  let running = false;
  const pass = async () => {
    if (running) return;
    running = true;
    try {
      const result = await runFirstWeeks(options);
      if (Object.keys(result).length > 0) options.log?.({ event: 'first-weeks.pass', ...result });
    } catch (error) {
      options.log?.({ event: 'first-weeks.pass-failed', error: describe(error) });
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void pass(), FIRST_WEEKS_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
