/**
 * "I'm on this": who asked to hear about a pick, and the private messages they get.
 * The rules live in the database functions; this only calls them.
 */
import { createDatabaseClientFromConnection, type DatabaseConnectionConfig } from './client.js';
import type { PickNoticeOutcome, PickNoticeRpcClient } from './pick-notice-repository.js';

export type FollowState = 'on' | 'already' | 'closed' | 'unavailable';
export interface FollowResult {
  state: FollowState;
  selection: string | null;
  odds: number | null;
}

export interface ClaimedPersonalNotice {
  id: number;
  discordId: string;
  channelId: string;
  pickId: string;
  kind: string;
  body: Record<string, unknown>;
  attempt: number;
  expiresAt: string | null;
}

/** `blocked` and `no-access` also stop every alert for that member. */
export type PersonalNoticeOutcome = PickNoticeOutcome | { outcome: 'blocked' | 'no-access'; reason: string };

export interface PersonalAlertRepository {
  follow(discordId: string, pickId: string, channelId: string): Promise<FollowResult>;
  /** Stops one pick, or all of them when `pickId` is null. Returns how many stopped. */
  stop(discordId: string, pickId: string | null, reason: 'member' | 'blocked'): Promise<number>;
  claim(worker: string, leaseSeconds: number): Promise<ClaimedPersonalNotice | null>;
  finish(notice: ClaimedPersonalNotice, worker: string, outcome: PersonalNoticeOutcome): Promise<string | null>;
}

export class DatabasePersonalAlertRepository implements PersonalAlertRepository {
  constructor(private readonly client: PickNoticeRpcClient) {}

  static fromConnection(connection: DatabaseConnectionConfig): DatabasePersonalAlertRepository {
    return new DatabasePersonalAlertRepository(
      createDatabaseClientFromConnection(connection) as unknown as PickNoticeRpcClient,
    );
  }

  async follow(discordId: string, pickId: string, channelId: string): Promise<FollowResult> {
    const row = first(await this.call('follow_pick', {
      p_discord_id: discordId, p_pick_id: pickId, p_channel_id: channelId,
    })) as { state: FollowState; selection: string | null; odds: number | string | null } | null;
    if (!row) throw new Error('follow_pick returned nothing');
    return { state: row.state, selection: row.selection, odds: row.odds === null ? null : Number(row.odds) };
  }

  async stop(discordId: string, pickId: string | null, reason: 'member' | 'blocked'): Promise<number> {
    return Number(await this.call('stop_pick_follows', { p_discord_id: discordId, p_pick_id: pickId, p_reason: reason }));
  }

  async claim(worker: string, leaseSeconds: number): Promise<ClaimedPersonalNotice | null> {
    const row = first(await this.call('claim_personal_notice', { p_worker: worker, p_lease_seconds: leaseSeconds })) as {
      id: number; discord_id: string; channel_id: string; pick_id: string; kind: string;
      body: Record<string, unknown>; attempt: number; expires_at: string | null;
    } | null;
    return row && {
      id: Number(row.id), discordId: row.discord_id, channelId: row.channel_id, pickId: row.pick_id,
      kind: row.kind, body: row.body, attempt: row.attempt, expiresAt: row.expires_at,
    };
  }

  async finish(notice: ClaimedPersonalNotice, worker: string, outcome: PersonalNoticeOutcome): Promise<string | null> {
    return (await this.call('finish_personal_notice', {
      p_id: notice.id,
      p_worker: worker,
      p_attempt: notice.attempt,
      p_outcome: outcome.outcome,
      p_message_id: outcome.outcome === 'sent' ? outcome.messageId : null,
      p_error: outcome.outcome === 'sent' ? null : outcome.reason.slice(0, 500),
      p_retry_seconds: outcome.outcome === 'retry' ? outcome.retrySeconds : null,
    })) as string | null;
  }

  private async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const { data, error } = await this.client.rpc(name, args);
    if (error) throw new Error(`${name} failed: ${error.message}`);
    return data;
  }
}

function first(data: unknown): unknown {
  return Array.isArray(data) ? (data[0] ?? null) : null;
}
