/**
 * WORK-2026121553: adds the approved pick card to an official pick that has just
 * been posted.
 *
 * The text post and its receipt are finished before anything here starts, so a
 * card that is slow, broken or refused can never block, delay or repeat a pick.
 * One try, no retry: a failure is logged and the post stays text only.
 *
 * The card package (and its image library) loads inside the step, on the first
 * card. Only its types are imported here, so a worker with cards off never loads it.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  BrandedTeam,
  CachedArt,
  OfficialPickView,
  RenderResult,
} from '@unit-talk/presentation-cards';
import type { OutboxRecord, RepositoryBundle } from '@unit-talk/db';
import { finiteMetric, knownText } from '@unit-talk/domain';
import type { WorkerProcessSuccessResult } from './distribution-worker.js';

export type Cards = typeof import('@unit-talk/presentation-cards');

const TARGET = 'discord:official-picks';
const KILL_SWITCH_TARGET = 'official-picks';
const RIGHTS = 'owner-accepted';
export const MAX_PNG_BYTES = 800 * 1024;
/** NBA's grey stand-in for a player without a photo, by the file as downloaded. */
export const STAND_IN_PHOTOS: readonly string[] = [
  'e366885fc4212e3a4100f49ed48ad866fd05b32e2d25898c2c24205e789e2632',
];
export const PICK_CARD_LIMITS = {
  /** Loading the package, reading the teams, the photo and the drawing, together. */
  makeMs: 5000,
  drawMs: 2000,
  photoMs: 1500,
  /** The stop check and the edit, together. */
  editMs: 5000,
  /** Image work still running this long after the start turns cards off until a restart. */
  hangMs: 30_000,
} as const;
/** The longest this step can hold a cycle, for the loop watchdog's startup check. */
export const PICK_CARD_CYCLE_MS = 40_000;

export interface PickCardOptions {
  repositories: Pick<RepositoryBundle, 'participants' | 'referenceData' | 'killSwitch'>;
  botToken: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  photoFetchImpl?: typeof fetch;
  loadCards?: () => Promise<Cards>;
  cacheDir?: string;
  limits?: Partial<Record<keyof typeof PICK_CARD_LIMITS, number>>;
  log?: (line: Record<string, unknown>) => void;
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const record = (value: unknown): Json => (isRecord(value) ? value : {});

/** A reason to leave the post as text. Its message is a fixed code and is safe to log. */
export class NoCard extends Error {}

// ---------------------------------------------------------------------------
// What the card says. Only the queued payload is read: it is what the text post
// was built from, so the card cannot disagree with it.
// ---------------------------------------------------------------------------

const PERIODS: Readonly<Record<string, string>> = {
  '1h': '1st half',
  '2h': '2nd half',
  '1q': '1st quarter',
  '2q': '2nd quarter',
  '3q': '3rd quarter',
  '4q': '4th quarter',
  '1p': '1st period',
  f3: 'First 3 innings',
  f5: 'First 5 innings',
  f7: 'First 7 innings',
};
const MARKET_TYPES: Readonly<Record<string, OfficialPickView['market']>> = {
  moneyline: 'moneyline',
  spread: 'spread',
  total: 'game-total',
  total_ou: 'game-total',
  'team-total': 'team-total',
  'player-prop': 'player-prop',
};
interface MarketType {
  market: OfficialPickView['market'];
  period: string | null;
}

function readMarketType(value: unknown): MarketType | null {
  const text = knownText(value);
  if (!text) return null;
  const match = /^([1-4][hqp]|f[357])_(moneyline|spread|total_ou)$/u.exec(text);
  const key = match ? match[2]! : text;
  if (!Object.hasOwn(MARKET_TYPES, key)) return null;
  if (match && !Object.hasOwn(PERIODS, match[1]!)) return null;
  return { market: MARKET_TYPES[key]!, period: match ? match[1]! : null };
}

/** The names a whole-game bet is saved under. Any other name, such as `h1_spread`, is not guessed at. */
const GAME_KEYS: Readonly<Record<string, OfficialPickView['market']>> = {
  moneyline: 'moneyline',
  game_moneyline: 'moneyline',
  spread: 'spread',
  game_spread: 'spread',
  total_ou: 'game-total',
  game_total_ou: 'game-total',
  team_total_ou: 'team-total',
};
/** A part of a player prop's name that can mean less than the whole game: `1h`, `q3`, `first`. */
const PART_OF_GAME =
  /^(?:[1-9](?:h|q|p|i|st|nd|rd|th)|[hqpif][1-9]|ot|(?:first|second|third|fourth|last)(?:half|quarter|period|inning)?|half|halves|quarter|period|inning)$/u;

/**
 * The market the pick is graded on must be the market the card names. Only known
 * names pass: the text post shows the saved name, so a card must never turn a bet
 * on part of a game into one on the whole game.
 */
function marketKeyAgrees(key: string, type: MarketType): boolean {
  const text = key.toLowerCase();
  if (type.market === 'player-prop')
    return (
      /^(?:player[._][a-z0-9_]+|[a-z0-9_-]+-all-game-ou)$/u.test(text) &&
      !text.split(/[._-]/u).some((part) => PART_OF_GAME.test(part))
    );
  const match = /^([1-4][hqp]|f[357])_(moneyline|spread|total_ou)$/u.exec(text);
  const name = match ? match[2]! : text;
  return (
    Object.hasOwn(GAME_KEYS, name) && GAME_KEYS[name] === type.market && (match?.[1] ?? null) === type.period
  );
}

/** Letters and digits only, without accents, and with plain numbers compared as numbers. */
const comparable = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/\s+/u)
    .map((word) =>
      /^[+-]?\d+(?:\.\d+)?$/u.test(word) ? String(Number(word)) : word.replace(/[^\p{L}\p{N}]/gu, ''),
    )
    .filter(Boolean)
    .join(' ');

/** The saved selection must say the same thing as the separately saved fields. */
function selectionAgrees(
  selection: string,
  p: Pick<OfficialPickView, 'market' | 'name' | 'side' | 'line' | 'stat'>,
): boolean {
  const sides = p.side === 'over' ? ['Over', 'O'] : ['Under', 'U'];
  const accepted =
    p.market === 'moneyline'
      ? [p.name, `${p.name} ML`, `${p.name} Moneyline`]
      : p.market === 'spread'
        ? [p.name, `${p.name} ${p.line}`]
        : sides.map((side) =>
            [p.name, p.stat, side, p.line].filter((part) => part !== undefined && part !== '').join(' '),
          );
  const said = comparable(selection);
  return accepted.some((value) => comparable(value) === said);
}

/** Throws `NoCard` when anything the card states is missing, unclear or contradicted. */
export function readPickFacts(outbox: OutboxRecord): OfficialPickView {
  const payload = record(outbox.payload),
    metadata = record(payload['metadata']);
  const ticket = knownText(metadata['ticketType']);
  if ((ticket && ticket !== 'single') || (metadata['legs'] ?? null) !== null) throw new NoCard('parlay');
  const type = readMarketType(metadata['marketType']),
    key = knownText(payload['market']),
    typeId = metadata['marketTypeId'] ?? null;
  if (!type || !key || !marketKeyAgrees(key, type)) throw new NoCard('market-unclear');
  if (typeId !== null && !marketKeyAgrees(String(typeId), type)) throw new NoCard('market-unclear');
  const { market } = type;
  const league = knownText(metadata['sport'])?.toUpperCase(),
    capper = knownText(metadata['capper']),
    selection = knownText(payload['selection']);
  if (!league) throw new NoCard('league-missing');
  if (!capper) throw new NoCard('capper-missing');
  if (!selection) throw new NoCard('selection-missing');
  const odds = payload['odds'];
  if (!finiteMetric(odds) || !Number.isInteger(odds) || Math.abs(odds) < 100) throw new NoCard('odds-missing');
  const savedUnits = payload['stakeUnits'];
  const stakeUnits = typeof savedUnits === 'string' && savedUnits.trim() ? Number(savedUnits) : savedUnits;
  if (
    !finiteMetric(stakeUnits) ||
    stakeUnits <= 0 ||
    Math.abs(Math.round(stakeUnits * 100) / 100 - stakeUnits) > 1e-9
  )
    throw new NoCard('units-missing');
  const line = payload['line'];
  if (market !== 'moneyline' && !finiteMetric(line)) throw new NoCard('line-missing');
  const direction = knownText(metadata['overUnder'])?.toLowerCase();
  const side = direction === 'over' || direction === 'under' ? direction : undefined;
  const sided = market === 'game-total' || market === 'team-total' || market === 'player-prop';
  if (sided && !side) throw new NoCard('side-missing');
  const stat = market === 'player-prop' ? knownText(metadata['statType']) : undefined;
  if (market === 'player-prop' && !stat) throw new NoCard('stat-missing');
  const name =
    market === 'game-total' ? '' : knownText(metadata[market === 'player-prop' ? 'player' : 'team']);
  if (name === undefined) throw new NoCard('name-missing');
  const matchup = knownText(metadata['eventName']);
  const facts: OfficialPickView = {
    league,
    market,
    name,
    odds,
    stakeUnits: Math.round(stakeUnits * 100) / 100,
    capper,
    ...(type.period ? { period: PERIODS[type.period]! } : {}),
    ...(market !== 'moneyline' && finiteMetric(line) ? { line } : {}),
    ...(sided && side ? { side } : {}),
    ...(stat ? { stat } : {}),
    ...(matchup ? { matchup } : {}),
  };
  if (!selectionAgrees(selection, facts)) throw new NoCard('selection-disagrees');
  return facts;
}

// ---------------------------------------------------------------------------
// Which teams, and whose photo. Ids only: a name never picks a team.
// ---------------------------------------------------------------------------

/** `participantResolution`, only where the server checked it: a canonical Smart Form pick. */
function checkedResolution(outbox: OutboxRecord): Json | null {
  const payload = record(outbox.payload);
  const resolution = record(record(payload['metadata'])['participantResolution']);
  return payload['source'] === 'smart-form' && resolution['resolution'] === 'canonical' ? resolution : null;
}
const idOf = (value: unknown): string | undefined => knownText(record(value)['participantId']);

interface KnownTeam {
  participantId: string;
  brand: BrandedTeam;
}
export interface PickTeams {
  away: KnownTeam;
  home: KnownTeam;
  team: KnownTeam | null;
}

export async function findTeams(
  outbox: OutboxRecord,
  facts: OfficialPickView,
  repositories: Pick<RepositoryBundle, 'participants' | 'referenceData'>,
  loadTeam: (externalId: string) => Promise<BrandedTeam | null>,
  /** Throws once the time is up, so that a late read starts nothing new. */
  inTime: () => void = () => {},
): Promise<PickTeams | null> {
  const metadata = record(record(outbox.payload)['metadata']);
  const resolution = checkedResolution(outbox);
  const events = new Map<string, ReturnType<typeof repositories.referenceData.getEventBrowse>>();
  const readEvent = (eventId: string) => {
    if (!events.has(eventId)) events.set(eventId, repositories.referenceData.getEventBrowse(eventId));
    return events.get(eventId)!;
  };
  const resolvedEventId = knownText(resolution?.['eventId']);
  const readTeam = async (id: string): Promise<KnownTeam | null> => {
    let participant = await repositories.participants.findById(id);
    inTime();
    if (!participant && resolvedEventId) {
      // An old `teams.id`: matched by id, inside the pick's own event only.
      const event = await readEvent(resolvedEventId);
      inTime();
      const match = event?.participants.find((row) => row.participantType === 'team' && row.canonicalId === id);
      if (match) participant = await repositories.participants.findById(match.participantId);
      inTime();
    }
    if (
      !participant ||
      participant.participant_type !== 'team' ||
      participant.sport?.toUpperCase() !== facts.league ||
      !participant.external_id
    )
      return null;
    const brand = await loadTeam(participant.external_id);
    inTime();
    return brand && brand.league === facts.league ? { participantId: participant.id, brand } : null;
  };
  const pair = async (awayId: string | undefined, homeId: string | undefined) => {
    if (!awayId || !homeId) return null;
    const away = await readTeam(awayId),
      home = away && (await readTeam(homeId));
    return away && home && away.participantId !== home.participantId ? { away, home } : null;
  };

  let sides = await pair(idOf(resolution?.['away']), idOf(resolution?.['home']));
  const eventId = knownText(metadata['eventId']);
  if (!sides && eventId && metadata['eventIdSource'] !== 'event_name') {
    const event = await readEvent(eventId);
    inTime();
    const only = (role: string): string | undefined => {
      const rows = event?.participants.filter((row) => row.participantType === 'team' && row.role === role) ?? [];
      return rows.length === 1 ? rows[0]!.participantId : undefined;
    };
    sides = await pair(only('away'), only('home'));
  }
  if (!sides) return null;
  if (facts.market === 'game-total') return { ...sides, team: null };

  const prop = facts.market === 'player-prop';
  const pickedId = prop
    ? // The form can leave the team empty. The player's own team was checked with the player.
      idOf(resolution?.['player']) &&
      (idOf(resolution?.['team']) ?? knownText(record(resolution?.['player'])['teamId']))
    : (idOf(resolution?.['team']) ?? knownText(metadata['teamId']));
  const picked = pickedId ? await readTeam(pickedId) : null;
  const team = [sides.away, sides.home].find((side) => side.participantId === picked?.participantId) ?? null;
  // The id decides. The saved name can only veto it, never choose a team.
  const named = !team || prop || ` ${comparable(facts.name)} `.includes(` ${comparable(team.brand.nickname)} `);
  return { ...sides, team: named ? team : null };
}

/** The address the API confirmed for exactly this prop's player, or null. */
export function confirmedPhoto(outbox: OutboxRecord): { participantId: string; url: string } | null {
  const metadata = record(record(outbox.payload)['metadata']);
  const playerId = idOf(checkedResolution(outbox)?.['player']),
    savedId = knownText(metadata['participantId']) ?? knownText(metadata['playerId']),
    url = knownText(metadata['thumbnailUrl']);
  return metadata['thumbnailVerified'] === true && url && playerId && savedId === playerId
    ? { participantId: playerId, url }
    : null;
}

// ---------------------------------------------------------------------------
// The step
// ---------------------------------------------------------------------------

/** Resolves at the limit at the latest. The work gets its own error handler, so it can fail late safely. */
async function within<T>(work: Promise<T>, ms: number): Promise<{ value: T } | 'late'> {
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then((value) => ({ value })),
      new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The message and channel to edit, or null when this post must not get a card. */
function editTarget(result: WorkerProcessSuccessResult): { channel: string; message: string } | null {
  const receipt = record(result.receipt),
    sent = record(receipt['payload']);
  const channel = knownText(receipt['channel']),
    message = knownText(receipt['external_id']);
  return result.target === TARGET &&
    result.outbox?.target === TARGET &&
    receipt['receipt_type'] === 'discord.message' &&
    sent['dryRun'] === false &&
    sent['recoveredFromDispatchLedger'] !== true &&
    channel &&
    /^\d+$/u.test(channel) &&
    message &&
    /^\d+$/u.test(message)
    ? { channel, message }
    : null;
}

/** Draws with the same code for real picks, the preview and the image check. */
export async function drawPickCard(
  cards: Cards,
  facts: OfficialPickView,
  teams: PickTeams | null,
  photo: { participantId: string; art: CachedArt } | null,
  deadlineMs: number,
  onWork: (work: Promise<void>) => void = () => {},
): Promise<RenderResult | null> {
  return cards.renderCard(
    'official-pick',
    cards.OFFICIAL_PICK_VERSION,
    facts,
    async () => {
      const context = {
        rightsPolicy: RIGHTS,
        leagueLogos: await cards.loadLeagueLogos(RIGHTS, undefined, undefined, [facts.league.toLowerCase()]),
      } as const;
      const view: OfficialPickView = teams
        ? {
            ...facts,
            away: teams.away.brand,
            home: teams.home.brand,
            ...(teams.team ? { team: teams.team.brand } : {}),
          }
        : facts;
      const prepared = photo ? await cards.preparePhoto(photo.art, photo.participantId, context) : null;
      return cards.officialPickCard(view, context, prepared);
    },
    { rightsPolicy: RIGHTS, deadlineMs, cache: new cards.RenderCache(0), onWork },
  );
}

/** Loads the card package, set up for the worker's small container. */
export async function loadCardPackage(): Promise<Cards> {
  const cards = await import('@unit-talk/presentation-cards');
  cards.limitImageMemory();
  return cards;
}

export function createPickCardStep(
  options: PickCardOptions,
): (result: WorkerProcessSuccessResult) => Promise<void> {
  const limits = { ...PICK_CARD_LIMITS, ...options.limits };
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBaseUrl = options.apiBaseUrl ?? 'https://discord.com/api/v10';
  const cacheDir = options.cacheDir ?? join(tmpdir(), 'unit-talk-player-photos');
  const loadCards = options.loadCards ?? loadCardPackage;
  let off = false;
  const log = (event: string, outboxId: string, fields: Record<string, unknown> = {}): void => {
    try {
      const line = { event, outboxId, ...fields };
      if (options.log) options.log(line);
      else console.log(JSON.stringify(line));
    } catch {
      /* A failed log line must not stop the cycle. */
    }
  };

  async function make(outbox: OutboxRecord): Promise<RenderResult> {
    const facts = readPickFacts(outbox);
    const start = performance.now();
    const left = (): number => limits.makeMs - (performance.now() - start);
    let stopped = false;
    const inTime = (): void => {
      if (stopped || left() <= 0) throw new NoCard('too-slow');
    };
    const images = new Set<Promise<void>>();
    const track = (work: Promise<unknown>): void => {
      const settled: Promise<void> = work
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => {
          images.delete(settled);
        });
      images.add(settled);
    };

    const run = async (): Promise<RenderResult> => {
      const loading = loadCards();
      track(loading);
      let cards: Cards;
      try {
        cards = await loading;
      } catch {
        // It will not load later either. Said once; picks go on as text.
        off = true;
        throw new NoCard('card-package-unavailable');
      }
      inTime();
      const teams = await findTeams(
        outbox,
        facts,
        options.repositories,
        (id) => cards.loadTeam(id, RIGHTS),
        inTime,
      );
      inTime();
      const source = facts.market === 'player-prop' && teams?.team ? confirmedPhoto(outbox) : null;
      let photo: { participantId: string; art: CachedArt } | null = null;
      if (source) {
        const art = await cards
          .fetchAndCacheArt(source.participantId, source.url, {
            cacheDir,
            rightsPolicy: RIGHTS,
            timeoutMs: Math.min(limits.photoMs, left()),
            timeFromStart: true,
            maxSide: 800,
            maxSourceSide: 2048,
            byteCap: 10 * 1024 * 1024,
            refusedSha256: STAND_IN_PHOTOS,
            ...(options.photoFetchImpl ? { fetchImpl: options.photoFetchImpl } : {}),
            onWork: track,
          })
          .catch(() => null);
        // Never two images at once: a photo past its limit finishes before the drawing starts.
        await Promise.all(images);
        inTime();
        if (art) photo = { participantId: source.participantId, art };
      }
      const card = await drawPickCard(cards, facts, teams, photo, Math.min(limits.drawMs, left()), track);
      if (!card) throw new NoCard('not-drawn');
      return card;
    };

    let outcome: { value: RenderResult } | 'late' | { error: unknown };
    try {
      outcome = await within(run(), left());
    } catch (error) {
      outcome = { error };
    }
    stopped = true;
    // Nothing else is claimed until image work that has started has really finished.
    while (images.size > 0) {
      const waited = await within(Promise.all(images), limits.hangMs - (performance.now() - start));
      if (waited === 'late') {
        off = true;
        throw new NoCard('drawing-stuck-cards-off-until-restart');
      }
    }
    if (outcome === 'late') throw new NoCard('too-slow');
    if ('error' in outcome) throw outcome.error;
    if (outcome.value.png.length > MAX_PNG_BYTES) throw new NoCard('image-too-large');
    return outcome.value;
  }

  async function edit(to: { channel: string; message: string }, card: RenderResult): Promise<void> {
    const start = performance.now();
    const left = (): number => limits.editMs - (performance.now() - start);
    const { killSwitch } = options.repositories;
    if (!killSwitch) throw new NoCard('stop-check-missing');
    let killed: { value: boolean } | 'late';
    try {
      killed = await within(
        (async () => killSwitch.isKilled(KILL_SWITCH_TARGET))(),
        left(),
      );
    } catch {
      throw new NoCard('stop-check-failed');
    }
    if (killed === 'late' || left() <= 0) throw new NoCard('stop-check-too-slow');
    if (killed.value !== false) throw new NoCard('stop-engaged');
    const form = new FormData();
    // WORK-2026121705: the card replaces the text. `embeds: []` removes the
    // text embed in the same edit, so members never see both. The post has
    // no content and no flags, and Discord keeps whatever an edit does not mention.
    form.append(
      'payload_json',
      JSON.stringify({
        embeds: [],
        attachments: [{ id: 0, filename: 'official-pick.png', description: card.altText }],
        allowed_mentions: { parse: [] },
      }),
    );
    form.append('files[0]', new Blob([new Uint8Array(card.png)], { type: 'image/png' }), 'official-pick.png');
    const controller = new AbortController();
    const request = (async (): Promise<number> => {
      const response = await fetchImpl(`${apiBaseUrl}/channels/${to.channel}/messages/${to.message}`, {
        method: 'PATCH',
        headers: { Authorization: `Bot ${options.botToken}` },
        body: form,
        signal: controller.signal,
      });
      void response.body?.cancel().catch(() => undefined);
      return response.status;
    })();
    let status: { value: number } | 'late';
    try {
      status = await within(request, left());
    } catch {
      throw new NoCard('edit-failed');
    }
    if (status === 'late') {
      controller.abort();
      // It may still reach Discord. It is never sent a second time.
      throw new NoCard('edit-timed-out');
    }
    if (status.value < 200 || status.value > 299) throw new NoCard(`edit-refused-${status.value}`);
  }

  return async (result) => {
    const to = editTarget(result);
    if (off || !to) return;
    const outboxId = String(result.outbox.id);
    const start = performance.now();
    try {
      const card = await make(result.outbox);
      const drawnMs = Math.round(performance.now() - start);
      await edit(to, card);
      log('worker.pick-card-added', outboxId, { drawnMs, bytes: card.png.length });
    } catch (error) {
      log('worker.pick-card-skipped', outboxId, {
        // Only fixed codes are logged, never an error's own text.
        reason: error instanceof NoCard ? error.message : 'unexpected-error',
      });
    }
  };
}
