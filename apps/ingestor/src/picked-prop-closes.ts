import { createDatabaseClientFromConnection, type DatabaseConnectionConfig } from '@unit-talk/db';
import { closingPriceMarketNames } from '@unit-talk/domain';

/**
 * Prices for the player props cappers have picked, just before their games start.
 *
 * Most player props are never collected: none for the leagues limited to game lines, and four
 * stats for NBA. A pick on any other prop settled without a closing price. This asks SGO only for
 * the picked player and stat, and only near the start, so it adds a few rows for each such pick.
 */

/** A close older than 30 minutes is not trusted, so polls start a little before that. */
export const PICKED_PROP_WINDOW_MINUTES = 45;

/** A pick is made at most a week before its game, like the game lines it is picked from. */
const PICK_LOOKBACK_DAYS = 8;
const READ_TIMEOUT_MS = 10_000;

export interface PickedProp {
  providerEventId: string;
  /** SGO's market key, such as `receiving_yards-all-game-ou`. */
  marketKey: string;
  providerParticipantId: string;
}

/** The part of a stored pick that names its game, player and market. */
export interface PickedPropRow {
  market: string;
  market_type_id: string | null;
  providerEventId: string | null;
  /** Null when the pick is not on one player or team. */
  providerParticipantId: string | null;
}

/** The picked props of these games. A read that fails must throw. */
export type PickedPropReader = (providerEventIds: readonly string[]) => Promise<PickedProp[]>;

type ResolveMarketKey = (marketTypeId: string, provider: string) => Promise<string | null>;

const OVER_UNDER_KEY = /^(.+)-all-([a-z0-9]+)-ou$/i;

/** SGO's two ids for one picked prop, or none when it is not an over/under on one player. */
export function pickedPropOddIds(prop: PickedProp): string[] {
  const parts = OVER_UNDER_KEY.exec(prop.marketKey);
  if (!parts) return [];
  const base = `${parts[1]}-${prop.providerParticipantId}-${parts[2]}-ou`;
  return [`${base}-over`, `${base}-under`];
}

/** True when the league's own prop request, with these patterns, already asks for this prop. */
export function isAlreadyCollected(prop: PickedProp, patterns: readonly string[]): boolean {
  const wildcard = pickedPropOddIds({ ...prop, providerParticipantId: 'PLAYER_ID' });
  return wildcard.length > 0 && wildcard.every((id) => patterns.includes(id));
}

export function pickedPropKey(prop: {
  providerEventId: string;
  marketKey: string;
  providerParticipantId: string | null;
}): string {
  return `${prop.providerEventId}|${prop.marketKey}|${prop.providerParticipantId ?? ''}`;
}

/** The games that start soon enough for their next price to be a close. */
export function eventsAboutToStart(
  events: ReadonlyArray<{ providerEventId: string; startsAt: string | null }>,
  snapshotAt: string,
): string[] {
  const now = Date.parse(snapshotAt);
  return [
    ...new Set(
      events
        .filter((event) => {
          // A missing start is NaN, which fails both comparisons.
          const untilStart = Date.parse(event.startsAt ?? '') - now;
          return untilStart > 0 && untilStart <= PICKED_PROP_WINDOW_MINUTES * 60_000;
        })
        .map((event) => event.providerEventId),
    ),
  ];
}

/** Names each pick's market the way closing-line value looks it up, so the two always meet. */
export async function toPickedProps(
  rows: readonly PickedPropRow[],
  resolveMarketKey: ResolveMarketKey,
): Promise<PickedProp[]> {
  const props = new Map<string, PickedProp>();
  for (const row of rows) {
    const { providerEventId, providerParticipantId } = row;
    if (!providerEventId || !providerParticipantId) continue;
    const names = closingPriceMarketNames(row.market, row.market_type_id);
    let marketKey = names.live;
    for (const alias of names.aliases) marketKey ??= await resolveMarketKey(alias, 'sgo');
    marketKey ??= row.market;
    const prop = { providerEventId, marketKey, providerParticipantId };
    if (pickedPropOddIds(prop).length > 0) props.set(pickedPropKey(prop), prop);
  }
  return [...props.values()];
}

export function createPickedPropReader(
  connection: DatabaseConnectionConfig,
  resolveMarketKey: ResolveMarketKey,
): PickedPropReader {
  const client = createDatabaseClientFromConnection(connection);
  // The pick's own game and player, which every form pick with a listed game carries. The edge
  // details name them too, but only when an edge could be worked out.
  return async (providerEventIds) => {
    const events = await client
      .from('events')
      .select('id, external_id')
      .in('external_id', [...providerEventIds])
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));
    if (events.error) throw new Error(`Games of picked props could not be read: ${events.error.message}`);
    const feedIds = new Map((events.data ?? []).map((event) => [event.id, event.external_id]));
    if (feedIds.size === 0) return [];

    const picks = await client
      .from('picks')
      .select('market, market_type_id, event_id:metadata->>eventId, participants(external_id)')
      .eq('source', 'smart-form')
      .gte('created_at', new Date(Date.now() - PICK_LOOKBACK_DAYS * 86_400_000).toISOString())
      .in('metadata->>eventId', [...feedIds.keys()])
      .not('participant_id', 'is', null)
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));
    if (picks.error) throw new Error(`Picked props could not be read: ${picks.error.message}`);
    return toPickedProps(
      (picks.data ?? []).map((pick) => ({
        market: pick.market,
        market_type_id: pick.market_type_id,
        providerEventId: feedIds.get(String(pick.event_id)) ?? null,
        // One pick has one participant; the untyped client can only guess at a list.
        providerParticipantId:
          (pick.participants as unknown as { external_id: string | null } | null)?.external_id ?? null,
      })),
      resolveMarketKey,
    );
  };
}
