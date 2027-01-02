/**
 * WORK-2026121553: draws the approved pick card for an official pick that is about
 * to be posted.
 *
 * The delivery adapter posts the pick once, with this picture in it, so the post is
 * never edited and Discord never marks it "(edited)". Nothing here posts anything.
 * A card that is slow or broken holds a pick for `makeMs` at most: the reason is
 * logged and the pick goes out as text.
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
import { alertPickId, readAlert, type AlertBody } from './alert-card.js';

export type Cards = typeof import('@unit-talk/presentation-cards');

const TARGET = 'discord:official-picks';
const RIGHTS = 'owner-accepted';
export const MAX_PNG_BYTES = 800 * 1024;
/** NBA's grey stand-in for a player without a photo, by the file as downloaded. */
export const STAND_IN_PHOTOS: readonly string[] = [
  'e366885fc4212e3a4100f49ed48ad866fd05b32e2d25898c2c24205e789e2632',
];
export const PICK_CARD_LIMITS = {
  /** Loading the package, reading the teams, the photo and the drawing, together. The longest a pick waits. */
  makeMs: 5000,
  drawMs: 2000,
  photoMs: 1500,
} as const;

export interface PickCardOptions {
  repositories: Pick<RepositoryBundle, 'participants' | 'referenceData'> &
    Partial<Pick<RepositoryBundle, 'outbox'>>;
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

/** A reason to post the pick as text. Its message is a fixed code and is safe to log. */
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
  const matchup = knownText(metadata['eventName']),
    startsAt = knownText(metadata['eventTime']);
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
    ...(startsAt ? { startsAt } : {}),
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

/** Draws with the same code for real picks, the preview and the image check. */
export async function drawPickCard(
  cards: Cards,
  facts: OfficialPickView,
  teams: PickTeams | null,
  photo: { participantId: string; art: CachedArt } | null,
  deadlineMs: number,
  onWork: (work: Promise<void>) => void = () => {},
  /** Draws the card of an update on this pick instead. */
  alert: AlertBody | null = null,
): Promise<RenderResult | null> {
  return cards.renderCard(
    alert ? 'pick-alert' : 'official-pick',
    alert ? cards.PICK_ALERT_VERSION : cards.OFFICIAL_PICK_VERSION,
    alert ? { facts, alert } : facts,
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
      return alert
        ? cards.pickAlertCard({ ...alert, pick: view }, context, prepared)
        : cards.officialPickCard(view, context, prepared);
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

/** What the delivery adapter puts in the post. */
export type PickCardPicture = Pick<RenderResult, 'png' | 'altText'>;

/** Both never throw. Null means: post it as text. */
export interface CardDrawers {
  pick(outbox: OutboxRecord): Promise<PickCardPicture | null>;
  /** The card for a saved line or hedge update, from the pick as it was posted. */
  update(noticeId: number, body: Record<string, unknown>): Promise<PickCardPicture | null>;
}

export const createPickCardDrawer = (options: PickCardOptions): CardDrawers['pick'] =>
  createCardDrawers(options).pick;

/** One set for the whole worker, because a small container draws one picture at a time. */
export function createCardDrawers(options: PickCardOptions): CardDrawers {
  const limits = { ...PICK_CARD_LIMITS, ...options.limits };
  const cacheDir = options.cacheDir ?? join(tmpdir(), 'unit-talk-player-photos');
  const loadCards = options.loadCards ?? loadCardPackage;
  let off = false;
  /** Image work that is still running, also after its pick went out as text. */
  const images = new Set<Promise<void>>();
  /** The card being made now. Picks and updates are sent side by side, so they take turns. */
  let making: Promise<unknown> | null = null;
  const log = (event: string, about: Record<string, unknown>, fields: Record<string, unknown>): void => {
    try {
      const line = { event, ...about, ...fields };
      if (options.log) options.log(line);
      else console.log(JSON.stringify(line));
    } catch {
      /* A failed log line must not stop the pick. */
    }
  };

  interface Source {
    outbox: OutboxRecord;
    facts: OfficialPickView;
    alert: AlertBody | null;
  }
  async function make(read: () => Source | Promise<Source>): Promise<RenderResult> {
    const start = performance.now();
    const left = (): number => limits.makeMs - (performance.now() - start);
    while (making) if ((await within(making, left())) === 'late') throw new NoCard('still-drawing');
    const work = makeNow(read, left);
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    making = settled;
    try {
      return await work;
    } finally {
      if (making === settled) making = null;
    }
  }

  async function makeNow(
    read: () => Source | Promise<Source>,
    left: () => number,
  ): Promise<RenderResult> {
    // A small container draws one picture at a time.
    if (images.size > 0) throw new NoCard('still-drawing');
    let stopped = false;
    const inTime = (): void => {
      if (stopped || left() <= 0) throw new NoCard('too-slow');
    };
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
      const { outbox, facts, alert } = await read();
      inTime();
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
      const card = await drawPickCard(cards, facts, teams, photo, Math.min(limits.drawMs, left()), track, alert);
      if (!card) throw new NoCard('not-drawn');
      return card;
    };

    let outcome: { value: RenderResult } | 'late';
    try {
      outcome = await within(run(), left());
    } finally {
      // The pick is posted now, so work that is still waiting must not start anything.
      stopped = true;
    }
    if (outcome === 'late') throw new NoCard('too-slow');
    if (outcome.value.png.length > MAX_PNG_BYTES) throw new NoCard('image-too-large');
    return outcome.value;
  }

  async function attempt(
    name: 'pick-card' | 'update-card',
    about: Record<string, unknown>,
    read: () => Source | Promise<Source>,
  ): Promise<PickCardPicture | null> {
    const start = performance.now();
    try {
      const card = await make(read);
      log(`worker.${name}-drawn`, about, {
        drawnMs: Math.round(performance.now() - start),
        bytes: card.png.length,
      });
      return card;
    } catch (error) {
      log(`worker.${name}-skipped`, about, {
        // Only fixed codes are logged, never an error's own text.
        reason: error instanceof NoCard ? error.message : 'unexpected-error',
      });
      return null;
    }
  }

  return {
    pick: async (outbox) =>
      off || outbox.target !== TARGET
        ? null
        : attempt('pick-card', { outboxId: outbox.id }, () => ({
            outbox,
            facts: readPickFacts(outbox),
            alert: null,
          })),
    update: async (noticeId, body) => {
      const pickId = alertPickId(body);
      if (off || !pickId || !options.repositories.outbox) return null;
      return attempt('update-card', { noticeId }, async () => {
        const rows = await options.repositories.outbox!.listByPickId(pickId);
        const outbox = rows.find((row) => row.status === 'sent' && row.target === TARGET);
        if (!outbox) throw new NoCard('pick-not-posted');
        const facts = readPickFacts(outbox);
        const alert = readAlert(body, facts);
        if (!alert) throw new NoCard('update-unclear');
        return { outbox, facts, alert };
      });
    },
  };
}
