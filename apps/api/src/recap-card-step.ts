/**
 * WORK-2026121592: adds the approved recap cards to a recap that has just posted.
 *
 * The recap's text is posted and recorded before this starts, and nothing waits
 * for it, so a card that is slow, broken or refused can never block, delay or
 * repeat a recap. One try, no retry: a failure is logged and the recap stays
 * text only. Anything the text cannot yet state clearly also means text only.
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
import type { RepositoryBundle } from '@unit-talk/db';
import { filterMemberVisibleDeliveryPicks } from './capper-delivery-authorization.js';
import { isUnattributedCapper, resolveCapperIdentity } from './capper-identity.js';
import { isHumanCapperRecapStopped } from './human-capper-recap-gate.js';
import { resolvePickArtwork, type PickArtworkOptions } from './pick-asset-resolver.js';
import {
  recapCardsReleased,
  type RecapDetail,
  type RecapDetailRow,
  type SentRecapPage,
} from './recap-service.js';

export type Cards = typeof import('@unit-talk/presentation-cards');

const RIGHTS = 'owner-accepted';
export const MAX_RECAP_PNG_BYTES = 800 * 1024;
export const RECAP_CARD_LIMITS = {
  /** Every read and every drawing, together. */
  makeMs: 45_000,
  /** One player's photo, and all of a recap's photos together. Past either, the row shows the team logo. */
  photoMs: 1_500,
  photosMs: 12_000,
  /** All checks of photos on file for picks saved without one, together. It never takes time from the photos. */
  confirmMs: 5_000,
  /** The stop check and the edit, together. */
  editMs: 20_000,
  /** WORK-2026121705: the stop check and every delete of the later pages, together. */
  deleteMs: 20_000,
  /** Image work still running this long after the start turns cards off until a restart. */
  hangMs: 90_000,
} as const;

export type RecapCardRepositories = Pick<
  RepositoryBundle,
  'picks' | 'outbox' | 'settlements'
> &
  Partial<
    Pick<RepositoryBundle, 'killSwitch' | 'cappers' | 'participants' | 'referenceData'>
  >;

export interface RecapCardOptions {
  detail: RecapDetail;
  message: SentRecapPage;
  /**
   * WORK-2026121705: pages 2 and later, posted by this same run. They are
   * deleted once the images have replaced page 1, so the text isn't left
   * under the art.
   */
  laterPages?: readonly SentRecapPage[];
  repositories: RecapCardRepositories;
  botToken?: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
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

/** Set when image work hung: cards stay off until the API restarts. */
let off = false;
/** For tests only. */
export function resetRecapCardsForTests(): void {
  off = false;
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
function priced(row: RecapDetailRow): Priced {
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
    !Number.isInteger(odds) ||
    Math.abs(odds) < 100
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
function queuedPick({ row: { pick } }: Priced, capper: string) {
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

/** The highest winning play, by the text's Top Play order. Undefined on a day without a win. */
export function topWin<T extends Pick<Priced, 'result' | 'units' | 'stakeUnits' | 'row'>>(
  entries: readonly T[],
): T | undefined {
  return entries
    .filter((entry) => entry.result === 'win')
    .sort(
      (a, b) =>
        b.units - a.units ||
        b.stakeUnits - a.stakeUnits ||
        b.row.pick.created_at.localeCompare(a.row.pick.created_at),
    )[0];
}

/** What the card says about one pick, by the pick card's own rules. */
async function pickView(
  cards: Cards,
  entry: Priced,
  capper: string,
  repositories: RecapCardRepositories,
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

export async function addRecapCards(options: RecapCardOptions): Promise<void> {
  const limits = { ...RECAP_CARD_LIMITS, ...options.limits };
  const { detail, message, repositories } = options;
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
  if (off) {
    log('recap-cards.skipped', { reason: 'cards-off-until-restart' });
    return;
  }
  const start = performance.now();
  try {
    const cards = await make();
    const drawnMs = Math.round(performance.now() - start);
    await edit(cards);
    const later = options.laterPages ?? [];
    const removed = later.length > 0 ? await removeLaterPages(later) : { deleted: 0 };
    log('recap-cards.added', {
      images: cards.length,
      bytes: cards.reduce((sum, card) => sum + card.png.length, 0),
      drawnMs,
      ...(later.length > 0
        ? {
            laterPages: later.length,
            deletedPages: removed.deleted,
            ...(removed.reason ? { deleteSkipped: removed.reason } : {}),
          }
        : {}),
    });
  } catch (error) {
    // Only fixed words are logged, never an error's own text.
    log('recap-cards.skipped', {
      reason: error instanceof TextOnly ? error.message : 'unexpected-error',
    });
  }

  async function make(): Promise<RenderResult[]> {
    const left = (): number => limits.makeMs - (performance.now() - start);
    let stopped = false;
    const inTime = (): void => {
      if (stopped || left() <= 0) throw new TextOnly('too-slow');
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

    const run = async (): Promise<RenderResult[]> => {
      // The switch and both stops, read again now that the text has posted.
      const [released, stopped] = await Promise.all([
        recapCardsReleased(repositories),
        isHumanCapperRecapStopped(repositories).catch(() => true),
      ]);
      if (!released) throw new TextOnly('switch-off');
      if (stopped) throw new TextOnly('stop-engaged');
      inTime();
      await checkWindow(detail, repositories, inTime);
      const groups = await groupByCapper(detail.rows.map(priced), repositories, inTime);
      const daily = detail.summary.period === 'daily';
      const summaryNeeded = !daily || groups.length > 1;
      const capperCards = daily
        ? groups.reduce((sum, group) => sum + Math.ceil(group.picks.length / 10), 0)
        : 0;
      if (summaryNeeded && groups.length > 12) throw new TextOnly('too-many-cappers');
      if ((summaryNeeded ? 1 : 0) + capperCards > 10) throw new TextOnly('too-many-images');
      const head: RecapCardHead = { period: detail.summary.period, date: recapCardDate(detail) };

      const loading = (options.loadCards ?? loadCardPackage)();
      track(loading);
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
      /** A photo that is missing, refused or slow gives null, and never costs the recap its card. */
      const photoOf = async (entry: Priced, view: OfficialPickView, capper: string): Promise<RecapPhoto | null> => {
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
        const cutting = cards.prepareRecapPhoto(art ?? undefined, source.participantId, context);
        track(cutting);
        const photo = await cutting;
        photosLeft -= performance.now() - from;
        inTime();
        photos.set(key, photo);
        return photo;
      };
      const drawnRow = async (entry: Priced, capper: string): Promise<RecapCardRow> => {
        const view = await pickView(cards, entry, capper, repositories, teams, inTime);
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
      if (summaryNeeded) {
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
      const drawn: RenderResult[] = [];
      for (const [index, drawing] of drawings.entries()) {
        const render = (plain: boolean): Promise<RenderResult | null> => {
          inTime();
          return cards.renderCard(
            'recap',
            cards.RECAP_CARD_VERSION,
            { window: detail.summary.window, index },
            () => drawing.draw(plain),
            { rightsPolicy: RIGHTS, deadlineMs: Math.min(10_000, left()), cache: new cards.RenderCache(0), onWork: track },
          );
        };
        let card = await render(false);
        if (drawing.photos && (!card || card.png.length > MAX_RECAP_PNG_BYTES)) {
          await Promise.all(images);
          card = await render(true);
        }
        if (!card) throw new TextOnly('not-drawn');
        if (card.png.length > MAX_RECAP_PNG_BYTES) throw new TextOnly('image-too-large');
        drawn.push(card);
      }
      return drawn;
    };

    let outcome: { value: RenderResult[] } | 'late' | { error: unknown };
    try {
      outcome = await within(run(), left());
    } catch (error) {
      outcome = { error };
    }
    stopped = true;
    // Nothing else starts until image work that has started has really finished.
    while (images.size > 0) {
      const waited = await within(Promise.all(images), limits.hangMs - (performance.now() - start));
      if (waited === 'late') {
        off = true;
        throw new TextOnly('drawing-stuck-cards-off-until-restart');
      }
    }
    if (outcome === 'late') throw new TextOnly('too-slow');
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  }

  async function edit(cards: readonly RenderResult[]): Promise<void> {
    const editStart = performance.now();
    const left = (): number => limits.editMs - (performance.now() - editStart);
    let checked: { value: [boolean, boolean] } | 'late';
    try {
      checked = await within(
        Promise.all([recapCardsReleased(repositories), isHumanCapperRecapStopped(repositories)]),
        left(),
      );
    } catch {
      throw new TextOnly('stop-check-failed');
    }
    if (checked === 'late' || left() <= 0) throw new TextOnly('stop-check-too-slow');
    if (!checked.value[0]) throw new TextOnly('switch-off');
    if (checked.value[1] !== false) throw new TextOnly('stop-engaged');
    const botToken = options.botToken ?? process.env.DISCORD_BOT_TOKEN?.trim();
    if (!botToken) throw new TextOnly('bot-token-missing');

    const names = cards.map((_, index) => `recap-${index + 1}.png`);
    const form = new FormData();
    // WORK-2026121705: the images replace the text in the same edit, so
    // members never see both. One image is a plain attachment. Several are
    // each held by an embed with only that image, with no title, fields, text
    // or color: Discord shows those whole, where plain attachments become a
    // grid of cropped thumbnails.
    const embeds =
      cards.length === 1 ? [] : names.map((name) => ({ image: { url: `attachment://${name}` } }));
    form.append(
      'payload_json',
      JSON.stringify({
        embeds,
        attachments: cards.map((card, index) => ({
          id: index,
          filename: names[index],
          description: card.altText,
        })),
        allowed_mentions: { parse: [] },
      }),
    );
    cards.forEach((card, index) =>
      form.append(
        `files[${index}]`,
        new Blob([new Uint8Array(card.png)], { type: 'image/png' }),
        names[index],
      ),
    );
    const controller = new AbortController();
    const request = (async (): Promise<number> => {
      const response = await (options.fetchImpl ?? fetch)(
        `${options.apiBaseUrl ?? 'https://discord.com/api/v10'}/channels/${message.channelId}/messages/${message.messageId}`,
        {
          method: 'PATCH',
          headers: { Authorization: `Bot ${botToken}` },
          body: form,
          signal: controller.signal,
        },
      );
      void response.body?.cancel().catch(() => undefined);
      return response.status;
    })();
    let status: { value: number } | 'late';
    try {
      status = await within(request, left());
    } catch {
      throw new TextOnly('edit-failed');
    }
    if (status === 'late') {
      controller.abort();
      // It may still reach Discord. It is never sent a second time.
      throw new TextOnly('edit-timed-out');
    }
    if (status.value < 200 || status.value > 299) throw new TextOnly(`edit-refused-${status.value}`);
  }

  /**
   * WORK-2026121705: deletes pages 2 and later once page 1 holds the images.
   * Runs only after a successful edit, so a failed edit deletes nothing. The
   * switch and stop are read again first. Each delete is tried once; one that
   * fails is not retried and doesn't stop the next. Outbox rows and receipts
   * are left as they are. Returns how many were deleted and the first fixed
   * reason, if any, that one was not.
   */
  async function removeLaterPages(
    pages: readonly SentRecapPage[],
  ): Promise<{ deleted: number; reason?: string }> {
    const deleteStart = performance.now();
    const left = (): number => limits.deleteMs - (performance.now() - deleteStart);
    let checked: { value: [boolean, boolean] } | 'late';
    try {
      checked = await within(
        Promise.all([recapCardsReleased(repositories), isHumanCapperRecapStopped(repositories)]),
        left(),
      );
    } catch {
      return { deleted: 0, reason: 'delete-stop-check-failed' };
    }
    if (checked === 'late' || left() <= 0) return { deleted: 0, reason: 'delete-stop-check-too-slow' };
    if (!checked.value[0]) return { deleted: 0, reason: 'delete-switch-off' };
    if (checked.value[1] !== false) return { deleted: 0, reason: 'delete-stop-engaged' };
    const botToken = options.botToken ?? process.env.DISCORD_BOT_TOKEN?.trim();
    if (!botToken) return { deleted: 0, reason: 'delete-bot-token-missing' };

    let deleted = 0;
    let reason: string | undefined;
    for (const page of pages) {
      if (left() <= 0) {
        reason ??= 'delete-too-slow';
        break;
      }
      const controller = new AbortController();
      const request = (async (): Promise<number> => {
        const response = await (options.fetchImpl ?? fetch)(
          `${options.apiBaseUrl ?? 'https://discord.com/api/v10'}/channels/${page.channelId}/messages/${page.messageId}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bot ${botToken}` },
            signal: controller.signal,
          },
        );
        void response.body?.cancel().catch(() => undefined);
        return response.status;
      })();
      let status: { value: number } | 'late';
      try {
        status = await within(request, left());
      } catch {
        reason ??= 'delete-failed';
        continue;
      }
      if (status === 'late') {
        controller.abort();
        // It may still reach Discord. It is never sent a second time.
        reason ??= 'delete-timed-out';
        break;
      }
      if (status.value < 200 || status.value > 299) {
        reason ??= `delete-refused-${status.value}`;
        continue;
      }
      deleted += 1;
    }
    return reason ? { deleted, reason } : { deleted };
  }
}
