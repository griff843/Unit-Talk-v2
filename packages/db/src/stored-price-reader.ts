/** One game's saved live prices for some markets and one player, oldest first. Reads only. */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createDatabaseClientFromConnection, type DatabaseConnectionConfig } from './client.js';

export interface StoredPriceQuery {
  providerKey: string;
  providerEventId: string;
  /** Null: the game's own lines. */
  providerParticipantId: string | null;
  marketKeys: readonly string[];
  /** Both bounds are needed: they decide which daily partitions are opened. */
  from: string;
  to: string;
}

export interface StoredPriceRow {
  provider_market_key: string;
  bookmaker_key: string | null;
  line: number | string | null;
  over_odds: number | null;
  under_odds: number | null;
  snapshot_at: string | null;
}

export interface StoredPriceReader {
  list(query: StoredPriceQuery): Promise<StoredPriceRow[]>;
  /** When any player's price in this game was last collected, or null. A withdrawn price's opening price still counts. */
  lastPlayerCollection(query: Omit<StoredPriceQuery, 'providerParticipantId'>): Promise<string | null>;
}

/** PostgREST cuts every answer at this many rows without saying so. */
const PAGE = 1000;

export class DatabaseStoredPriceReader implements StoredPriceReader {
  constructor(private readonly client: SupabaseClient) {}

  static fromConnection(connection: DatabaseConnectionConfig): DatabaseStoredPriceReader {
    // The table is not in the generated types.
    return new DatabaseStoredPriceReader(createDatabaseClientFromConnection(connection) as unknown as SupabaseClient);
  }

  async lastPlayerCollection(query: Omit<StoredPriceQuery, 'providerParticipantId'>): Promise<string | null> {
    const { data, error } = await (this.client.from('provider_offer_history')
      .select('snapshot_at')
      .eq('provider_key', query.providerKey)
      .eq('provider_event_id', query.providerEventId)
      .gte('snapshot_at', query.from)
      .lte('snapshot_at', query.to)
      .in('provider_market_key', [...query.marketKeys])
      .not('provider_participant_id', 'is', null)
      .order('snapshot_at', { ascending: false })
      .limit(1) as unknown as Promise<{ data: Array<{ snapshot_at: string }> | null; error: { message: string } | null }>);
    if (error) throw new Error(`Failed to read the last player price collection: ${error.message}`);
    return data?.[0]?.snapshot_at ?? null;
  }

  async list(query: StoredPriceQuery): Promise<StoredPriceRow[]> {
    const rows: StoredPriceRow[] = [];
    for (;;) {
      const scoped = this.client.from('provider_offer_history')
        .select('provider_market_key, bookmaker_key, line, over_odds, under_odds, snapshot_at')
        .eq('provider_key', query.providerKey)
        .eq('provider_event_id', query.providerEventId)
        .gte('snapshot_at', query.from)
        .lte('snapshot_at', query.to)
        .in('provider_market_key', [...query.marketKeys])
        // SGO's own opening and closing prices are sent again with every collection. Only the key's
        // ending names them: live prices of game lines carry `is_opening` too.
        .not('idempotency_key', 'like', '%:open')
        .not('idempotency_key', 'like', '%:close');
      const { data, error } = await ((query.providerParticipantId === null
        ? scoped.is('provider_participant_id', null)
        : scoped.eq('provider_participant_id', query.providerParticipantId))
        .order('snapshot_at', { ascending: true })
        .order('id', { ascending: true })
        .range(rows.length, rows.length + PAGE - 1) as unknown as Promise<{
          data: StoredPriceRow[] | null;
          error: { message: string } | null;
        }>);
      if (error) throw new Error(`Failed to list stored prices: ${error.message}`);
      rows.push(...(data ?? []));
      if ((data ?? []).length < PAGE) return rows;
    }
  }
}
