/**
 * WORK-2026121592: draws the approved recap cards for a recap that is about to post.
 *
 * The recap service posts them in one message in place of the text, so the post
 * is never edited and Discord never marks it "(edited)". Nothing here posts
 * anything. A card that is slow or broken holds a recap for `makeMs` at most: the
 * reason is logged and the recap goes out as text. Anything the text cannot yet
 * state clearly also means text only.
 *
 * The card package (and its image library) loads inside the step. Only its types
 * are imported here, so an API with cards off never loads it.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  OfficialPickView,
  RecapBackdrop,
  RecapCapperTotals,
  RecapCardHead,
  RecapCardRow,
  RecapPhoto,
  RenderResult,
  TemplateContext,
} from '@unit-talk/presentation-cards';
import { isTrackOnlyPickMetadata } from '@unit-talk/contracts';
import type { RepositoryBundle, SettlementRecord } from '@unit-talk/db';
import { filterMemberVisibleDeliveryPicks } from './capper-delivery-authorization.js';
import { isUnattributedCapper, resolveCapperIdentity } from './capper-identity.js';
import { isHumanCapperRecapStopped } from './human-capper-recap-gate.js';
import { resolvePickArtwork, type PickArtworkOptions } from './pick-asset-resolver.js';
import {
  RECAP_CARDS_MAKE_MS,
  recapCardsReleased,
  type RecapDetail,
  type RecapDetailRow,
  type RecapArt,
} from './recap-service.js';

export type Cards = typeof import('@unit-talk/presentation-cards');

const RIGHTS = 'owner-accepted';
export const MAX_RECAP_PNG_BYTES = 800 * 1024;
export const RECAP_CARD_LIMITS = {
  /** Every read and every drawing, together. The longest a recap waits. */
  makeMs: RECAP_CARDS_MAKE_MS,
  /** One player's photo, and all of a recap's photos together. Past either, the row shows the team logo. */
  photoMs: 1_500,
  photosMs: 12_000,
  /** All checks of photos on file for picks saved without one, together. It never takes time from the photos. */
  confirmMs: 5_000,
  /** The moving version of the monthly card. Past it, the still picture goes out. */
  movingMs: 15_000,
} as const;

/** One drawn card. With `moving`, that animated WebP is posted in place of the still picture. */
type DrawnCard = RenderResult & { moving?: Buffer };
const fileOf = (card: DrawnCard, index: number) =>
  card.moving
    ? { name: `recap-${index + 1}.webp`, type: 'image/webp', bytes: card.moving }
    : { name: `recap-${index + 1}.png`, type: 'image/png', bytes: card.png };

export type RecapCardRepositories = Pick<
  RepositoryBundle,
  'picks' | 'outbox' | 'settlements'
> &
  Partial<
    Pick<RepositoryBundle, 'killSwitch' | 'cappers' | 'participants' | 'referenceData'>
  >;

export interface RecapCardOptions {
  detail: RecapDetail;
  repositories: RecapCardRepositories;
  photoFetchImpl?: typeof fetch;
  photoCacheDir?: string;
  /** Test seam for confirming a player's current photo. */
  resolveHeadshot?: PickArtworkOptions['resolveHeadshot'];
  loadCards?: () => Promise<Cards>;
  limits?: Partial<Record<keyof typeof RECAP_CARD_LIMITS, number>>;
  log?: (line: Record<string, unknown>) => void;
}

/** A reason to leave the recap as text. Its message is a fixed word and is safe to log. */
export class TextOnly extends Error {}

/** Image work that is still running, also after its recap went out as text. */
const images = new Set<Promise<void>>();
/** Notes image work from its start to its real end. */
export function trackImage(work: Promise<unknown>): void {
  const settled: Promise<void> = work
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => {
      images.delete(settled);
    });
  images.add(settled);
}
let turn: Promise<void> = Promise.resolve();
/**
 * A recap and a result ticket never draw at the same time: each waits for the one before it.
 * Null when that takes longer than `ms`. Call the result when done.
 */
export async function takeDrawingTurn(ms: number): Promise<(() => void) | null> {
  const before = turn;
  let done = (): void => {};
  turn = new Promise((resolve) => (done = resolve));
  if ((await within(before, ms)) === 'late') {
    // Its place in the line opens by itself once the one before it is done.
    void before.then(done);
    return null;
  }
  return done;
}
/** Whether image work that outlived its card is still running. */
export const stillDrawing = (): boolean => images.size > 0;
/** For tests only. */
export function resetRecapCardsForTests(): void {
  images.clear();
  turn = Promise.resolve();
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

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

// ---------------------------------------------------------------------------
// What main's recap text cannot state clearly yet
// ---------------------------------------------------------------------------

type History = ReadonlyMap<string, readonly SettlementRecord[]>;
const isVoid = (result: string | null): boolean => result === 'void' || result === 'cancelled';

/**
 * Weekly and monthly: a busy period nearly always has a void or a corrected result, so the card
 * counts them in a note instead of giving way to text. The newest row must still say what the
 * recap says, since a correction can be saved while it is being made.
 */
async function readHistories(
  detail: RecapDetail,
  repositories: RecapCardRepositories,
  inTime: () => void,
): Promise<History> {
  if (detail.limitReached) throw new TextOnly('result-limit');
  let histories: History;
  try {
    histories = await repositories.settlements.listByPickIds(detail.rows.map((row) => row.pick.id));
  } catch {
    throw new TextOnly('settlement-read-failed');
  }
  inTime();
  for (const { pick, result } of detail.rows) {
    const newest = [...(histories.get(pick.id) ?? [])]
      .filter((row) => row.status === 'settled')
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    if (!newest || (isVoid(newest.result) ? 'void' : newest.result) !== result)
      throw new TextOnly('correction');
  }
  return histories;
}

/** Settlements the text leaves out or counts twice: a void, a correction, two results for one pick. */
async function checkWindow(
  detail: RecapDetail,
  repositories: RecapCardRepositories,
  inTime: () => void,
): Promise<void> {
  if (detail.limitReached) throw new TextOnly('result-limit');
  // Every row of every pick in the recap, whenever it was saved, also after
  // the window closed: main reads only the window, so a later correction
  // would leave an old result on the card.
  for (const { pick } of detail.rows) {
    let rows;
    try {
      rows = await repositories.settlements.listByPick(pick.id);
    } catch {
      throw new TextOnly('settlement-read-failed');
    }
    inTime();
    const newest = [...rows].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    if (rows.length !== 1 || rows.some((row) => row.corrects_id !== null) || !newest)
      throw new TextOnly('correction');
    // A recap shows a void (WORK-2026121579); the cards draw none.
    if (newest.result !== 'win' && newest.result !== 'loss' && newest.result !== 'push')
      throw new TextOnly('void-or-correction');
  }
  const settled = detail.windowSettlements.filter(
    (row) => row.status === 'settled' && asRecord(row.payload)?.['evidencePlane'] !== true,
  );
  const seen = new Map<string, number>();
  for (const row of settled) seen.set(row.pick_id, (seen.get(row.pick_id) ?? 0) + 1);
  const unclear = new Set(
    settled
      .filter(
        (row) =>
          (row.result !== 'win' && row.result !== 'loss' && row.result !== 'push') ||
          row.corrects_id !== null ||
          (seen.get(row.pick_id) ?? 0) > 1,
      )
      .map((row) => row.pick_id),
  );
  if (unclear.size === 0) return;
  const shown = new Set(detail.rows.map((row) => row.pick.id));
  if ([...unclear].some((id) => shown.has(id))) throw new TextOnly('void-or-correction');
  // A pick members never see, such as Track Only, doesn't count.
  const picks = await repositories.picks.findPicksByIds([...unclear]);
  inTime();
  const visible = await filterMemberVisibleDeliveryPicks([...picks.values()], repositories.outbox);
  inTime();
  if (visible.some((pick) => !isTrackOnlyPickMetadata(asRecord(pick.metadata))))
    throw new TextOnly('void-or-correction');
  if (picks.size !== unclear.size) throw new TextOnly('void-or-correction');
}

interface Priced {
  row: RecapDetailRow;
  /** The cards draw no void: a recap with one stays text. */
  result: 'win' | 'loss' | 'push';
  stakeUnits: number;
  odds: number;
  units: number;
}
function priced(row: RecapDetailRow, daily = true): Priced {
  const result = row.result;
  if (result === 'void') throw new TextOnly('void-or-correction');
  const odds = row.pick.odds;
  if (
    row.stakeUnits === null ||
    !Number.isFinite(row.stakeUnits) ||
    row.stakeUnits <= 0 ||
    row.profitLossUnits === null ||
    !Number.isFinite(row.profitLossUnits) ||
    typeof odds !== 'number' ||
    // A parlay with a dropped leg was paid at a price of its own, which only a daily would print.
    (daily && (!Number.isInteger(odds) || Math.abs(odds) < 100))
  )
    throw new TextOnly('stake-or-odds-missing');
  return { row, result, stakeUnits: row.stakeUnits, odds, units: row.profitLossUnits };
}

interface CapperGroup {
  id: string;
  name: string;
  picks: Priced[];
}
/** Grouped by `picks.capper_id`, in the text's order. The name is the saved display name. */
async function groupByCapper(
  rows: readonly Priced[],
  repositories: RecapCardRepositories,
  inTime: () => void,
): Promise<CapperGroup[]> {
  const cappers = repositories.cappers;
  if (!cappers) throw new TextOnly('capper-missing');
  const groups = new Map<string, CapperGroup>();
  for (const entry of rows) {
    const id = resolveCapperIdentity(entry.row.pick);
    if (isUnattributedCapper(id)) throw new TextOnly('capper-missing');
    let group = groups.get(id);
    if (!group) {
      let saved;
      try {
        saved = await cappers.findById(id);
      } catch {
        throw new TextOnly('capper-read-failed');
      }
      inTime();
      const name = typeof saved?.display_name === 'string' ? saved.display_name.trim() : '';
      if (!name) throw new TextOnly('capper-missing');
      group = { id, name, picks: [] };
      groups.set(id, group);
    }
    group.picks.push(entry);
  }
  const names = new Set([...groups.values()].map((group) => group.name.toLowerCase()));
  // Two cappers with one shown name couldn't be told apart.
  if (names.size !== groups.size) throw new TextOnly('capper-names-alike');
  return [...groups.values()];
}

/** The saved pick in the shape the card package reads. */
function queuedPick({ row: { pick } }: SavedPick, capper: string) {
  return {
    payload: {
      market: pick.market,
      selection: pick.selection,
      line: pick.line,
      odds: pick.odds,
      stakeUnits: pick.stake_units,
      source: pick.source,
      metadata: { ...(asRecord(pick.metadata) ?? {}), capper },
    },
  };
}

/** The highest winning plays, by the text's Top Play order. None on a day without a win. */
export function topWins<T extends Pick<Priced, 'result' | 'units' | 'stakeUnits' | 'row'>>(
  entries: readonly T[],
  count: number,
): T[] {
  return entries
    .filter((entry) => entry.result === 'win')
    .sort(
      (a, b) =>
        b.units - a.units ||
        b.stakeUnits - a.stakeUnits ||
        b.row.pick.created_at.localeCompare(a.row.pick.created_at),
    )
    .slice(0, count);
}
export const topWin = <T extends Pick<Priced, 'result' | 'units' | 'stakeUnits' | 'row'>>(
  entries: readonly T[],
): T | undefined => topWins(entries, 1)[0];

/** One label for each day of a recap window, such as "MON 28". */
export function recapWindowDays(startsAt: string, endsAt: string): string[] {
  const day = 24 * 60 * 60 * 1000,
    start = Date.parse(startsAt);
  return Array.from({ length: Math.max(1, Math.round((Date.parse(endsAt) - start) / day)) }, (_, i) => {
    // Noon and not 11:00, so a clock change never moves a label to the day before.
    const at = new Date(start + i * day + 60 * 60 * 1000);
    const part = (options: Intl.DateTimeFormatOptions): string =>
      new Intl.DateTimeFormat('en-US', { ...options, timeZone: PERIOD_DATE_ZONE }).format(at);
    return `${part({ weekday: 'short' })} ${part({ day: 'numeric' })}`.toUpperCase();
  });
}

/** What the card says about one pick, by the pick card's own rules. */
async function pickView(
  cards: Cards,
  entry: SavedPick,
  capper: string,
  repositories: Pick<RecapCardRepositories, 'participants' | 'referenceData'>,
  teams: Map<string, Promise<Awaited<ReturnType<Cards['loadTeam']>>>>,
  inTime: () => void,
): Promise<OfficialPickView> {
  const queued = queuedPick(entry, capper);
  let facts: OfficialPickView;
  try {
    facts = cards.readPickFacts(queued);
  } catch (error) {
    throw new TextOnly(error instanceof cards.NoCard ? `pick-${error.message}` : 'pick-unclear');
  }
  if (facts.odds !== entry.odds || facts.stakeUnits !== Math.round(entry.stakeUnits * 100) / 100)
    throw new TextOnly('pick-unclear');
  const { participants, referenceData } = repositories;
  if (!participants || !referenceData) throw new TextOnly('teams-unknown');
  const load = (id: string) => {
    if (!teams.has(id)) teams.set(id, cards.loadTeam(id, RIGHTS));
    return teams.get(id)!;
  };
  let found;
  try {
    found = await cards.findTeams(queued, facts, { participants, referenceData }, load, inTime);
  } catch (error) {
    if (error instanceof TextOnly) throw error;
    throw new TextOnly('teams-unknown');
  }
  if (!found) throw new TextOnly('teams-unknown');
  return {
    ...facts,
    away: found.away.brand,
    home: found.home.brand,
    ...(found.team ? { team: found.team.brand } : {}),
  };
}

/** What reading a pick's teams and photo needs of it. */
export type SavedPick = Pick<Priced, 'odds' | 'stakeUnits'> & { row: Pick<RecapDetailRow, 'pick'> };
export interface ArtWork {
  /** Milliseconds left for the whole card. */
  left: () => number;
  /** Throws once the time is up. */
  inTime: () => void;
  /** Notes image work that is running, so nothing else is drawn beside it. */
  track: (work: Promise<unknown>) => void;
}
/** Reads the teams and the player's photo of saved picks. Recap cards and result tickets share it. */
export function pickArtReader(
  cards: Cards,
  options: Pick<RecapCardOptions, 'photoFetchImpl' | 'photoCacheDir' | 'resolveHeadshot'> & {
    repositories: Pick<RecapCardRepositories, 'participants' | 'referenceData'>;
  },
  limits: Record<'photoMs' | 'photosMs' | 'confirmMs', number>,
  { left, inTime, track }: ArtWork,
) {
  const { repositories } = options;
  const teams = new Map<string, Promise<Awaited<ReturnType<Cards['loadTeam']>>>>();
  const photos = new Map<string, RecapPhoto | null>();
  let photosLeft: number = limits.photosMs;
  let confirmLeft: number = limits.confirmMs;
  const current = new Map<string, Awaited<ReturnType<typeof resolvePickArtwork>>>();
  /** A pick saved before its player had a photo: the photo on file now, confirmed as at submission. */
  const currentPhoto = async (queued: ReturnType<typeof queuedPick>) => {
    const { market, metadata } = queued.payload as { market: string; metadata: Record<string, unknown> };
    const id = metadata['participantId'] ?? metadata['playerId'];
    if (typeof id !== 'string') return null;
    if (!current.has(id)) {
      if (confirmLeft <= 0) return null;
      const from = performance.now();
      current.set(
        id,
        await resolvePickArtwork({ participantId: id, marketKey: market }, repositories.participants, {
          deadlineMs: Math.max(0, Math.min(confirmLeft, left())),
          ...(options.resolveHeadshot ? { resolveHeadshot: options.resolveHeadshot } : {}),
        }),
      );
      confirmLeft -= performance.now() - from;
      inTime();
    }
    const { url, verified } = current.get(id)!;
    return cards.confirmedPhoto({
      payload: { ...queued.payload, metadata: { ...metadata, thumbnailUrl: url, thumbnailVerified: verified } },
    });
  };
  /** A photo that is missing, refused or slow gives null, and never costs a card. */
  const photoOf = async (entry: SavedPick, view: OfficialPickView, capper: string): Promise<RecapPhoto | null> => {
    if (view.market !== 'player-prop' || !view.team) return null;
    const queued = queuedPick(entry, capper);
    const source = cards.confirmedPhoto(queued) ?? (await currentPhoto(queued));
    if (!source) return null;
    const key = `${source.participantId}|${source.url}`;
    const known = photos.get(key);
    if (known !== undefined) return known;
    if (photosLeft <= 0) return null;
    const from = performance.now();
    const art = await cards
      .fetchAndCacheArt(source.participantId, source.url, {
        cacheDir: options.photoCacheDir ?? join(tmpdir(), 'unit-talk-recap-photos'),
        rightsPolicy: RIGHTS,
        timeoutMs: Math.min(limits.photoMs, photosLeft, left()),
        timeFromStart: true,
        maxSide: 800,
        maxSourceSide: 2048,
        byteCap: 10 * 1024 * 1024,
        refusedSha256: cards.STAND_IN_PHOTO_SHA256,
        ...(options.photoFetchImpl ? { fetchImpl: options.photoFetchImpl } : {}),
        onWork: track,
      })
      .catch(() => null);
    // Never two images at once: a photo past its limit finishes before anything else starts.
    await Promise.all(images);
    inTime();
    const cutting = cards.prepareRecapPhoto(art ?? undefined, source.participantId, { rightsPolicy: RIGHTS });
    track(cutting);
    const photo = await cutting;
    photosLeft -= performance.now() - from;
    inTime();
    photos.set(key, photo);
    return photo;
  };
  return {
    view: (entry: SavedPick, capper: string): Promise<OfficialPickView> =>
      pickView(cards, entry, capper, repositories, teams, inTime),
    photo: photoOf,
  };
}

// ---------------------------------------------------------------------------
// The step
// ---------------------------------------------------------------------------

const PERIOD_DATE_ZONE = 'America/New_York';
/** The card's date: the window's own label, with the weekday for one day. */
export function recapCardDate(detail: Pick<RecapDetail, 'summary'>): string {
  const { period, window } = detail.summary;
  const date = window.label.split(' - ').slice(1).join(' - ').trim();
  if (!date) throw new TextOnly('date-unclear');
  if (period !== 'daily' || /-/u.test(date)) return date;
  const weekday = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    timeZone: PERIOD_DATE_ZONE,
  }).format(new Date(window.startsAt));
  return `${weekday}, ${date}`;
}

/** Loads the card package, set up to draw one image at a time. */
export async function loadCardPackage(): Promise<Cards> {
  const cards = await import('@unit-talk/presentation-cards');
  cards.limitImageMemory();
  return cards;
}

/** Never throws. Null means: post the recap as text. */
export async function drawRecapCards(options: RecapCardOptions): Promise<RecapArt | null> {
  const limits = { ...RECAP_CARD_LIMITS, ...options.limits };
  const { detail, repositories } = options;
  const where = {
    period: detail.summary.period,
    windowEndsAt: detail.summary.window.endsAt,
  };
  const log = (event: string, fields: Record<string, unknown> = {}): void => {
    try {
      const line = { service: 'recap-cards', event, ...where, ...fields };
      if (options.log) options.log(line);
      else console.log(JSON.stringify(line));
    } catch {
      /* A failed log line must not matter. */
    }
  };
  const start = performance.now();
  const done = await takeDrawingTurn(limits.makeMs);
  try {
    // A small server draws one picture at a time.
    if (!done || stillDrawing()) throw new TextOnly('still-drawing');
    const cards = await make();
    log('recap-cards.drawn', {
      images: cards.length,
      bytes: cards.reduce((sum, card, index) => sum + fileOf(card, index).bytes.length, 0),
      drawnMs: Math.round(performance.now() - start),
    });
    return { form: recapCardsForm(cards) };
  } catch (error) {
    // Only fixed words are logged, never an error's own text.
    log('recap-cards.skipped', {
      reason: error instanceof TextOnly ? error.message : 'unexpected-error',
    });
    return null;
  } finally {
    done?.();
  }

  async function make(): Promise<DrawnCard[]> {
    const left = (): number => limits.makeMs - (performance.now() - start);
    let stopped = false;
    const inTime = (): void => {
      if (stopped || left() <= 0) throw new TextOnly('too-slow');
    };

    const run = async (): Promise<DrawnCard[]> => {
      await checkSwitches();
      inTime();
      const daily = detail.summary.period === 'daily';
      let histories: History = new Map();
      if (daily) await checkWindow(detail, repositories, inTime);
      else histories = await readHistories(detail, repositories, inTime);
      // A void is counted in the card's note, and is in no record, units or ROI.
      const counted = daily ? detail.rows : detail.rows.filter((row) => row.result !== 'void');
      if (counted.length === 0) throw new TextOnly('only-voids');
      const groups = await groupByCapper(counted.map((row) => priced(row, daily)), repositories, inTime);
      const summaryNeeded = !daily || groups.length > 1;
      const capperCards = daily
        ? groups.reduce((sum, group) => sum + Math.ceil(group.picks.length / 10), 0)
        : 0;
      if (summaryNeeded && groups.length > 12) throw new TextOnly('too-many-cappers');
      if ((summaryNeeded ? 1 : 0) + capperCards > 10) throw new TextOnly('too-many-images');
      const head: RecapCardHead = { period: detail.summary.period, date: recapCardDate(detail) };

      const loading = (options.loadCards ?? loadCardPackage)();
      trackImage(loading);
      let cards: Cards;
      try {
        cards = await loading;
      } catch {
        throw new TextOnly('card-package-unavailable');
      }
      inTime();
      const context: TemplateContext = { rightsPolicy: RIGHTS };
      const totals = (group: CapperGroup): RecapCapperTotals => ({
        name: group.name,
        results: group.picks.map((entry) => ({
          result: entry.result,
          units: entry.units,
          stakeUnits: entry.stakeUnits,
        })),
      });
      const ordered = cards.byBestUnits(groups.map((group) => ({ ...totals(group), group })));
      const { view: viewOf, photo: photoOf } = pickArtReader(cards, options, limits, { left, inTime, track: trackImage });
      const drawnRow = async (entry: Priced, capper: string): Promise<RecapCardRow> => {
        const view = await viewOf(entry, capper);
        const photo = await photoOf(entry, view, capper);
        return {
          view,
          result: entry.result,
          units: entry.units,
          stakeUnits: entry.stakeUnits,
          ...(photo ? { photo } : {}),
        };
      };
      const rowOf = new Map<Priced, RecapCardRow>();
      if (daily)
        for (const { group } of ordered)
          for (const entry of group.picks) rowOf.set(entry, await drawnRow(entry, group.name));
      // A capper's only pick is drawn as a pick card, which has its league's logo.
      const leagues = daily
        ? ordered.filter(({ group }) => group.picks.length === 1).map(({ group }) => rowOf.get(group.picks[0]!)!.view.league.toLowerCase())
        : [];
      const pickContext: TemplateContext = leagues.length
        ? { ...context, leagueLogos: await cards.loadLeagueLogos(RIGHTS, undefined, undefined, leagues) }
        : context;
      inTime();
      /** Decoration: a summary whose best play can't be read keeps the plain background. */
      const backdropOf = async (from: readonly CapperGroup[]): Promise<RecapBackdrop | undefined> => {
        const best = topWin(from.flatMap((group) => group.picks));
        if (!best) return undefined;
        const row = rowOf.get(best);
        if (row) return row;
        try {
          return await drawnRow(best, from.find((group) => group.picks.includes(best))!.name);
        } catch {
          inTime();
          return undefined;
        }
      };
      const withoutPhoto = <T extends RecapBackdrop>({ photo: _photo, ...rest }: T) => rest;
      /** `plain` draws the same card without photos, for when one with them can't be used. */
      const drawings: { photos: boolean; draw: (plain: boolean) => ReturnType<Cards['recapSummaryCard']> }[] = [];
      if (!daily) {
        const { startsAt, endsAt } = detail.summary.window;
        const from = Date.parse(startsAt),
          to = Date.parse(endsAt);
        const notes = {
          voids: detail.rows.length - counted.length,
          corrected: counted.filter(({ pick }) => histories.get(pick.id)!.some((row) => row.corrects_id !== null)).length,
        };
        const weekly = detail.summary.period === 'weekly';
        // All the plays or none: "best plays" without the best would be wrong. With several cappers
        // only the monthly names one, the best of them all.
        const [bestPlay] = topWins(groups[0]!.picks, 1);
        let plays: RecapCardRow[] = [];
        if (groups.length === 1 || !weekly)
          try {
            for (const entry of topWins(groups.flatMap((group) => group.picks), weekly || groups.length > 1 ? 1 : 3))
              plays.push(await drawnRow(entry, groups.find((group) => group.picks.includes(entry))!.name));
          } catch {
            inTime();
            plays = [];
          }
        const firstSettled = (entry: Priced): number => {
          const times = histories
            .get(entry.row.pick.id)!
            .filter((row) => row.status === 'settled')
            .map((row) => Date.parse(row.created_at));
          return Math.min(Math.max(Math.min(...times), from), to - 1);
        };
        const timed = ordered.map(({ name, group }) => ({
          name,
          results: group.picks.map((entry) => ({
            result: entry.result,
            units: entry.units,
            stakeUnits: entry.stakeUnits,
            settledAt: firstSettled(entry),
            best: entry === bestPlay,
          })),
        }));
        drawings.push({
          photos: plays.some((play) => play.photo),
          draw: (plain) => {
            const shown = plain ? plays.map(withoutPhoto) : plays;
            return weekly
              ? cards.recapClimbCard(timed, head, context, { startsAt: from, endsAt: to, days: recapWindowDays(startsAt, endsAt) }, shown[0], notes)
              : cards.recapPosterCard(timed, head, context, shown, notes);
          },
        });
      } else if (summaryNeeded) {
        const best = await backdropOf(groups);
        drawings.push({
          photos: !!best?.photo,
          draw: (plain) =>
            cards.recapSummaryCard(ordered, head, context, best && plain ? withoutPhoto(best) : best),
        });
      }
      if (daily) {
        for (const { group } of ordered) {
          const rows = group.picks.map((entry) => rowOf.get(entry)!);
          const best = await backdropOf([group]);
          for (let from = 0; from < rows.length; from += 10) {
            const part = rows.slice(from, from + 10);
            const page =
              rows.length > 10
                ? `Picks ${from + 1}-${from + part.length} of ${rows.length}`
                : undefined;
            drawings.push({
              photos: !!best?.photo || part.some((row) => row.photo),
              draw: (plain) =>
                cards.recapCapperCard(
                  group.name,
                  plain ? part.map(withoutPhoto) : part,
                  head,
                  rows.length === 1 ? pickContext : context,
                  rows,
                  page,
                  best && plain ? withoutPhoto(best) : best,
                ),
            });
          }
        }
      }
      /** Motion is an extra: whatever goes wrong with it, the still picture goes out. */
      const movingOf = async (card: RenderResult): Promise<Buffer | undefined> => {
        const work = cards.movingTriangles(Buffer.from(card.svg));
        trackImage(work);
        // Three seconds stay for the last checks, so a slow server still posts its picture.
        const made = await within(work, Math.min(limits.movingMs, left() - 3_000)).catch(() => null);
        inTime();
        if (made === null || made === 'late' || !made.value || made.value.length > MAX_RECAP_PNG_BYTES) {
          log('recap-cards.still', { reason: made === 'late' ? 'too-slow' : 'not-usable' });
          return undefined;
        }
        return made.value;
      };
      const drawn: DrawnCard[] = [];
      for (const [index, drawing] of drawings.entries()) {
        const render = (plain: boolean): Promise<RenderResult | null> => {
          inTime();
          return cards.renderCard(
            'recap',
            cards.RECAP_CARD_VERSION,
            { window: detail.summary.window, index },
            () => drawing.draw(plain),
            { rightsPolicy: RIGHTS, deadlineMs: Math.min(10_000, left()), cache: new cards.RenderCache(0), onWork: trackImage },
          );
        };
        const monthly = detail.summary.period === 'monthly';
        let card = await render(false);
        // The moving picture is far smaller than the still one, so only the one that goes out must fit.
        let moving = monthly && card ? await movingOf(card) : undefined;
        if (drawing.photos && (!card || (!moving && card.png.length > MAX_RECAP_PNG_BYTES))) {
          await Promise.all(images);
          card = await render(true);
          moving = monthly && card ? await movingOf(card) : undefined;
        }
        if (!card) throw new TextOnly('not-drawn');
        if (!moving && card.png.length > MAX_RECAP_PNG_BYTES) throw new TextOnly('image-too-large');
        drawn.push(moving ? { ...card, moving } : card);
      }
      // Again, since drawing takes a while.
      await checkSwitches();
      return drawn;
    };

    let outcome: { value: DrawnCard[] } | 'late';
    try {
      outcome = await within(run(), left());
    } finally {
      // The recap is posted now, so work that is still waiting must not start anything.
      stopped = true;
    }
    if (outcome === 'late') throw new TextOnly('too-slow');
    return outcome.value;
  }

  async function checkSwitches(): Promise<void> {
    const [released, stopEngaged] = await Promise.all([
      recapCardsReleased(repositories),
      isHumanCapperRecapStopped(repositories).catch(() => true),
    ]);
    if (!released) throw new TextOnly('switch-off');
    if (stopEngaged) throw new TextOnly('stop-engaged');
  }
}

/**
 * One image is a plain attachment. Several are each held by an embed with only
 * that image, with no title, fields, text or color: Discord shows those whole,
 * where plain attachments become a grid of cropped thumbnails.
 */
function recapCardsForm(cards: readonly DrawnCard[]): FormData {
  const files = cards.map(fileOf);
  const names = files.map((file) => file.name);
  const form = new FormData();
  form.append(
    'payload_json',
    JSON.stringify({
      ...(cards.length === 1
        ? {}
        : { embeds: names.map((name) => ({ image: { url: `attachment://${name}` } })) }),
      attachments: cards.map((card, index) => ({
        id: index,
        filename: names[index],
        description: card.altText,
      })),
      allowed_mentions: { parse: [] },
    }),
  );
  files.forEach((file, index) =>
    form.append(`files[${index}]`, new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name),
  );
  return form;
}
