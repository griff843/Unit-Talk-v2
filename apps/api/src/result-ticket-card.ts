/**
 * Draws the result ticket of one finished pick, for the results channel. It posts nothing.
 * Teams and the player's photo are read by the recap cards' own rules, and a ticket and a
 * recap are never drawn at the same time.
 */
import type { TicketLeg, TicketResult } from '@unit-talk/presentation-cards';
import type { PickRecord, RepositoryBundle } from '@unit-talk/db';
import { isUnattributedCapper, resolveCapperIdentity } from './capper-identity.js';
import {
  MAX_RECAP_PNG_BYTES,
  RECAP_CARD_LIMITS,
  TextOnly,
  loadCardPackage,
  pickArtReader,
  stillDrawing,
  takeDrawingTurn,
  trackImage,
  type RecapCardOptions,
} from './recap-card-step.js';

export interface ResultTicketInput {
  pick: PickRecord;
  result: TicketResult;
  stakeUnits: number;
  /** The odds it was settled at. */
  odds: number | null;
  profitLossUnits: number;
  /** The legs of a parlay, with how each ended. Empty for a single pick. */
  legs: readonly {
    selection: string;
    eventName?: string | null | undefined;
    odds?: number | null | undefined;
    outcome?: string | null | undefined;
  }[];
  /** Set when this replaces a result that was shown before. `was` is null when that is not known. */
  correction?: { was: TicketResult | null };
}
export type ResultTicketCardOptions = Pick<
  RecapCardOptions,
  'photoFetchImpl' | 'photoCacheDir' | 'resolveHeadshot' | 'loadCards' | 'log'
> & { limitMs?: number };

/** All of it: the wait for its turn, the reads, the photo and the drawing. */
const LIMIT_MS = 18_000;
const LEG_OUTCOMES: readonly string[] = ['win', 'loss', 'push', 'void', 'pending'];

/** The day of the game in Eastern time, when the pick has it saved. */
function gameDate(metadata: Record<string, unknown>): string | undefined {
  const saved = metadata['eventTime'] ?? metadata['eventStartTime'];
  const at = typeof saved === 'string' ? Date.parse(saved) : NaN;
  if (!Number.isFinite(at)) return undefined;
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'America/New_York',
  }).format(new Date(at));
}

/** Never throws. Null means it can't be drawn in full: the result goes out as text. */
export async function drawResultTicket(
  ticket: ResultTicketInput,
  repositories: Partial<Pick<RepositoryBundle, 'cappers' | 'participants' | 'referenceData'>>,
  options: ResultTicketCardOptions = {},
): Promise<{ png: Uint8Array; altText: string } | null> {
  const start = performance.now();
  const left = (): number => (options.limitMs ?? LIMIT_MS) - (performance.now() - start);
  let stopped = false;
  const inTime = (): void => {
    if (stopped || left() <= 0) throw new TextOnly('too-slow');
  };
  const done = await takeDrawingTurn(left());
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!done || stillDrawing()) throw new TextOnly('still-drawing');
    return await Promise.race([
      make(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TextOnly('too-slow')), Math.max(0, left()));
      }),
    ]);
  } catch (error) {
    const line = {
      service: 'result-ticket-card',
      event: 'result-ticket-card.skipped',
      pickId: ticket.pick.id,
      // Only fixed words are logged, never an error's own text.
      reason: error instanceof TextOnly ? error.message : 'unexpected-error',
    };
    try {
      if (options.log) options.log(line);
      else console.log(JSON.stringify(line));
    } catch {
      /* A failed log line must not matter. */
    }
    return null;
  } finally {
    stopped = true;
    clearTimeout(timer);
    done?.();
  }

  async function make(): Promise<{ png: Uint8Array; altText: string }> {
    const { pick, result, stakeUnits, odds, profitLossUnits, legs, correction } = ticket;
    if (odds === null || !(stakeUnits > 0)) throw new TextOnly('stake-or-odds-missing');
    const metadata = (pick.metadata ?? {}) as Record<string, unknown>;
    const capperId = resolveCapperIdentity(pick);
    const saved = isUnattributedCapper(capperId) ? null : await repositories.cappers?.findById(capperId);
    inTime();
    const capper = saved?.display_name?.trim();
    if (!capper) throw new TextOnly('capper-missing');

    const loading = (options.loadCards ?? loadCardPackage)();
    trackImage(loading);
    const cards = await loading;
    inTime();
    const context = { rightsPolicy: 'owner-accepted' as const };
    const date = gameDate(metadata);
    const common = {
      result,
      units: profitLossUnits,
      ...(date ? { date } : {}),
      ...(correction ? { correction } : {}),
    };
    let card;
    if (legs.length > 0) {
      const shown = legs.map((leg): TicketLeg => {
        if (typeof leg.odds !== 'number') throw new TextOnly('leg-unclear');
        const outcome = leg.outcome ?? undefined;
        if (outcome !== undefined && !LEG_OUTCOMES.includes(outcome)) throw new TextOnly('leg-unclear');
        return {
          selection: leg.selection,
          eventName: leg.eventName ?? null,
          odds: leg.odds,
          ...(outcome ? { outcome: outcome as NonNullable<TicketLeg['outcome']> } : {}),
        };
      });
      card = cards.resultTicketCard({ pick: { parlay: { legs: shown, odds, stakeUnits, capper } }, ...common }, context);
    } else {
      if (typeof pick.odds !== 'number') throw new TextOnly('stake-or-odds-missing');
      const entry = { row: { pick }, odds: pick.odds, stakeUnits };
      const read = pickArtReader(cards, { ...options, repositories }, RECAP_CARD_LIMITS, { left, inTime, track: trackImage });
      const view = await read.view(entry, capper);
      const photo = await read.photo(entry, view, capper);
      card = cards.resultTicketCard({ pick: { view: { ...view, odds }, ...(photo ? { photo } : {}) }, ...common }, context);
    }
    if (!card) throw new TextOnly('does-not-fit');
    const ready = card;
    inTime();
    const drawn = await cards.renderCard('result-ticket', cards.RESULT_TICKET_VERSION, { pick: pick.id, result }, () => ready, {
      ...context,
      deadlineMs: Math.max(1, Math.min(10_000, left())),
      cache: new cards.RenderCache(0),
      onWork: trackImage,
    });
    if (!drawn) throw new TextOnly('not-drawn');
    if (drawn.png.length > MAX_RECAP_PNG_BYTES) throw new TextOnly('image-too-large');
    return { png: drawn.png, altText: drawn.altText };
  }
}
