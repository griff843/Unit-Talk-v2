import { createDatabaseClientFromConnection, type DatabaseConnectionConfig, type ProviderOfferRepository } from '@unit-talk/db';
import type { BookTimeMemory } from './book-time-memory.js';
import { pickedPropKey, pickedPropOddIds, toPickedProps, type PickedProp } from './picked-prop-closes.js';
import { withProviderDbRetry } from './provider-ingestion-db.js';
import type { ProviderIngestionDbWritePolicy } from './provider-ingestion-policy.js';
import { fetchAndPairSGOProps } from './sgo-fetcher.js';
import { catalogSportId } from './sgo-leagues.js';
import { normalizeSGOPairedProp } from './sgo-normalizer.js';
import { SGO_GAME_LINE_MARKET_KEYS, SGO_GAME_LINE_ODD_IDS } from './sgo-request-contract.js';
import type { SgoUsageBudget } from './sgo-usage-budget.js';

/**
 * Prices for games with an open pick, read far more often than the full rounds.
 *
 * A full round of every league takes minutes, so a warning about a pick's price came about 17
 * minutes after the move. This asks SGO only for those games, and only for the picked player's
 * over/under or the three game lines. It never runs beside the same league's own round, never
 * uses the last half of the SGO budget, and saves a price to history only when it changed.
 */

/** A game this long after its start is over. Its pick is only waiting for a result. */
const GAME_LENGTH_MS = 6 * 3_600_000;
const PICK_LOOKBACK_DAYS = 8;
const READ_TIMEOUT_MS = 10_000;
/** SGO answers at most 100 games a page. */
const MAX_EVENTS = 100;
/** One league's check is given up after this long. */
const LEAGUE_TIMEOUT_MS = 20_000;
/** After a failure the checks rest, so they never add to a problem the full rounds have too. */
const REST_AFTER_FAILURE_MS = 5 * 60_000;
/** The checks wait while this share of any SGO limit is used. The rest is for the full rounds. */
const BUDGET_SHARE = 0.5;

export interface OpenPickGame {
  providerEventId: string;
  sportId: string;
  startsAt: string;
  /** The picked player over/unders. */
  props: PickedProp[];
  /** True when a pick here is on the game itself: moneyline, spread or total. */
  gameLines: boolean;
}

/** The games of open picks. A read that fails must throw. */
export type OpenPickReader = () => Promise<OpenPickGame[]>;

export interface OpenPickChecksOptions {
  readOpenPicks: OpenPickReader;
  intervalMs: number;
}

interface Runtime {
  apiKey: string;
  leagues: readonly string[];
  providerOffers: Pick<ProviderOfferRepository, 'upsertBatch'>;
  budget?: SgoUsageBudget | undefined;
  /** False until the collector's own budget check passes, and after one that did not. */
  mayAsk?: (() => boolean) | undefined;
  bookTimes: BookTimeMemory;
  dbWritePolicy: ProviderIngestionDbWritePolicy;
  /** True while the league's own round is running. */
  isBusy: (league: string) => boolean;
  fetchImpl?: typeof fetch | undefined;
  logger?: Pick<Console, 'warn' | 'info'> | undefined;
  now?: (() => number) | undefined;
  /** How long a full round waits for a check of its league. */
  finishWaitMs?: number | undefined;
}

export class OpenPickChecks {
  private running: { league: string; done: Promise<unknown> } | null = null;
  private passing = false;
  private restUntil = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  /**
   * The last price the checks saved to history for each book, by league and game. Forgotten when the
   * league's own round starts, because that round saves prices too.
   */
  private readonly saved = new Map<string, Map<string, Map<string, string>>>();
  private readonly now: () => number;

  constructor(private readonly options: OpenPickChecksOptions, private readonly runtime: Runtime) {
    this.now = runtime.now ?? Date.now;
  }

  start(): void {
    this.timer = setInterval(() => void this.pass(), this.options.intervalMs);
    this.timer.unref?.();
    this.runtime.logger?.info?.(`[open-picks] checking games with an open pick every ${this.options.intervalMs / 1000}s`);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running?.done;
  }

  /**
   * Waits a short while for a check of this league to end. False when it has not: a slow database
   * write can't be cut off, and the league's own round must not write beside it.
   */
  async finish(league: string): Promise<boolean> {
    this.saved.delete(league);
    if (this.running?.league !== league) return true;
    const limit = this.runtime.finishWaitMs ?? LEAGUE_TIMEOUT_MS + 10_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = await Promise.race([
      this.running.done.then(() => true),
      new Promise<boolean>((done) => { timer = setTimeout(() => done(false), limit); }),
    ]);
    clearTimeout(timer);
    this.saved.delete(league);
    return ended;
  }

  /** One check of every league with an open pick. Never throws, and never overlaps itself. */
  async pass(): Promise<void> {
    if (this.passing || this.now() < this.restUntil) return;
    this.passing = true;
    try {
      const at = this.now();
      const games = (await this.options.readOpenPicks()).filter((game) => at - Date.parse(game.startsAt) < GAME_LENGTH_MS);
      const open = new Set(games.map((game) => game.providerEventId));
      for (const own of this.saved.values()) for (const id of own.keys()) if (!open.has(id)) own.delete(id);

      for (const league of this.runtime.leagues) {
        const own = games.filter((game) => catalogSportId(game.sportId) === catalogSportId(league));
        // A running round reads the same prices, and two writers of one league must not overlap.
        if (own.length === 0 || this.runtime.isBusy(league)) continue;
        // The full rounds are paused, for example because the database size could not be read.
        if (this.runtime.mayAsk && !this.runtime.mayAsk()) return;
        if (this.runtime.budget && !this.runtime.budget.hasSpare(BUDGET_SHARE)) {
          this.runtime.logger?.warn?.('[open-picks] skipped: the rest of the SGO budget is kept for the full rounds');
          return;
        }
        const work = this.check(league, own.slice(0, MAX_EVENTS));
        this.running = { league, done: work.catch(() => undefined) };
        await work;
        this.running = null;
      }
    } catch (error) {
      this.restUntil = this.now() + REST_AFTER_FAILURE_MS;
      this.runtime.logger?.warn?.(
        `[open-picks] check failed, resting ${REST_AFTER_FAILURE_MS / 60_000} minutes: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.running = null;
      this.passing = false;
    }
  }

  private async check(league: string, games: OpenPickGame[]): Promise<void> {
    const signal = AbortSignal.timeout(LEAGUE_TIMEOUT_MS);
    const snapshotAt = new Date(this.now()).toISOString();
    const props = games.flatMap((game) => game.props);
    const lineGames = new Set(games.filter((game) => game.gameLines).map((game) => game.providerEventId));
    const result = await fetchAndPairSGOProps({
      apiKey: this.runtime.apiKey,
      league,
      snapshotAt,
      providerEventIds: games.map((game) => game.providerEventId),
      playerPropOddIdPatterns: [
        ...new Set([...(lineGames.size > 0 ? SGO_GAME_LINE_ODD_IDS : []), ...props.flatMap(pickedPropOddIds)]),
      ],
      // The games are named above, so the window only has to hold every one of them.
      startsAfter: new Date(this.now() - GAME_LENGTH_MS).toISOString(),
      startsBefore: new Date(this.now() + 30 * 86_400_000).toISOString(),
      bookTimes: this.runtime.bookTimes,
      signal,
      ...(this.runtime.budget ? { budget: this.runtime.budget } : {}),
      ...(this.runtime.fetchImpl ? { fetchImpl: this.runtime.fetchImpl } : {}),
    });

    const wanted = new Set(props.map(pickedPropKey));
    const offers = result.pairedProps
      .filter((price) =>
        // One request covers several games, so each game keeps only what was picked in it.
        wanted.has(pickedPropKey(price)) ||
        (lineGames.has(price.providerEventId) && price.providerParticipantId === null && SGO_GAME_LINE_MARKET_KEYS.has(price.marketKey)),
      )
      .map(normalizeSGOPairedProp)
      .filter((offer): offer is NonNullable<typeof offer> => offer !== null);
    if (offers.length === 0) return;

    signal.throwIfAborted();
    const key = (offer: (typeof offers)[number]) => `${pickedPropKey({ ...offer, marketKey: offer.providerMarketKey })}|${offer.bookmakerKey ?? ''}`;
    const price = (offer: (typeof offers)[number]) => `${offer.line}|${offer.overOdds}|${offer.underOdds}`;
    const saved = this.saved.get(league) ?? new Map<string, Map<string, string>>();
    const changed = offers.filter((offer) => saved.get(offer.providerEventId)?.get(key(offer)) !== price(offer));
    const changedKeys = new Set(changed.map((offer) => offer.idempotencyKey));
    await withProviderDbRetry(
      () => this.runtime.providerOffers.upsertBatch(offers, { saveToHistory: (offer) => changedKeys.has(offer.idempotencyKey) }),
      this.runtime.dbWritePolicy,
      { providerKey: 'sgo', sportKey: league },
    );
    for (const offer of changed) {
      const game = saved.get(offer.providerEventId) ?? new Map<string, string>();
      game.set(key(offer), price(offer));
      saved.set(offer.providerEventId, game);
    }
    this.saved.set(league, saved);
    this.runtime.logger?.info?.(`[open-picks] ${league}: ${games.length} game(s), ${offers.length} price(s), ${changed.length} changed`);
  }
}

interface OpenPickRow {
  market: string;
  market_type_id: string | null;
  event_id: string | null;
  mode: string | null;
  // One pick has one participant; the untyped client can only guess at a list.
  participants: unknown;
}

export function createOpenPickReader(
  connection: DatabaseConnectionConfig,
  resolveMarketKey: Parameters<typeof toPickedProps>[1],
): OpenPickReader {
  const client = createDatabaseClientFromConnection(connection);
  return async () => {
    const picks = await client
      .from('picks')
      .select('market, market_type_id, event_id:metadata->>eventId, mode:metadata->>distributionMode, participants(external_id)')
      .eq('source', 'smart-form')
      .eq('status', 'posted')
      .gte('created_at', new Date(Date.now() - PICK_LOOKBACK_DAYS * 86_400_000).toISOString())
      .not('metadata->>eventId', 'is', null)
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));
    if (picks.error) throw new Error(`Open picks could not be read: ${picks.error.message}`);
    // Members are never alerted about a Track Only pick.
    const rows = ((picks.data ?? []) as OpenPickRow[]).filter((pick) => pick.mode !== 'track-only');
    const ids = [...new Set(rows.map((pick) => String(pick.event_id)))];
    if (ids.length === 0) return [];

    const events = await client
      .from('events')
      .select('id, external_id, sport_id, starts_at:metadata->>starts_at')
      .in('id', ids)
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));
    if (events.error) throw new Error(`Games of open picks could not be read: ${events.error.message}`);

    const games: OpenPickGame[] = [];
    for (const event of events.data ?? []) {
      const providerEventId = event.external_id;
      const startsAt = event.starts_at as string | null;
      if (!providerEventId || !startsAt || !Number.isFinite(Date.parse(startsAt))) continue;
      const game: OpenPickGame = { providerEventId, sportId: event.sport_id, startsAt, props: [], gameLines: false };
      for (const pick of rows.filter((row) => row.event_id === event.id)) {
        const props = await toPickedProps([{
          market: pick.market,
          market_type_id: pick.market_type_id,
          providerEventId,
          providerParticipantId: (pick.participants as { external_id: string | null } | null)?.external_id ?? null,
        }], resolveMarketKey);
        // Anything that is not one player's over/under is a pick on the game.
        if (props.length > 0) game.props.push(...props);
        else game.gameLines = true;
      }
      games.push(game);
    }
    return games;
  };
}
