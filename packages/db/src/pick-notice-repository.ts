/**
 * WORK-2026122995: what happened to a published pick, and telling members about it.
 * The rules live in the database functions of the same names; this only calls them.
 */
import {
  createDatabaseClientFromConnection,
  type DatabaseConnectionConfig,
} from './client.js';

export interface ClaimedPickNotice {
  id: number;
  channelId: string;
  kind: string;
  body: Record<string, unknown>;
  attempt: number;
}

export type PickNoticeOutcome =
  | { outcome: 'sent'; messageId: string }
  /** Discord said no, or the notice can never be sent. */
  | { outcome: 'refused'; reason: string }
  /** It certainly was not sent. */
  | { outcome: 'retry'; reason: string; retrySeconds: number }
  /** It may have been sent, so a person decides. It is never sent again by itself. */
  | { outcome: 'unresolved'; reason: string };

export interface PickNoticeRepository {
  /** Whether this settlement's result is the notice module's to send. Throws if that can't be read. */
  ownsSettlement(settlementId: string): Promise<boolean>;
  claim(worker: string, leaseSeconds: number): Promise<ClaimedPickNotice | null>;
  /** The notice's new status, or null when this claim no longer holds it. */
  finish(notice: ClaimedPickNotice, worker: string, outcome: PickNoticeOutcome): Promise<string | null>;
  /** Saves a line-move or availability update once per key. False when it was already saved or nobody may be told. */
  recordUpdate(input: {
    key: string;
    kind: 'line' | 'availability';
    pickId: string;
    title: string;
    text: string;
    expiresAt: string;
    /** The numbers behind the words, kept to check the update and to draw it. Members don't see them. */
    details?: Record<string, unknown>;
  }): Promise<boolean>;
}

/** The one client method used, so a test can supply a local database. */
export interface PickNoticeRpcClient {
  rpc(
    name: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>;
}

export class DatabasePickNoticeRepository implements PickNoticeRepository {
  constructor(private readonly client: PickNoticeRpcClient) {}

  static fromConnection(connection: DatabaseConnectionConfig): DatabasePickNoticeRepository {
    return new DatabasePickNoticeRepository(
      createDatabaseClientFromConnection(connection) as unknown as PickNoticeRpcClient,
    );
  }

  async ownsSettlement(settlementId: string): Promise<boolean> {
    const { data, error } = await this.client.rpc('pick_notice_owns_settlement', {
      p_settlement_id: settlementId,
    });
    // The function is not there yet, so the module cannot own anything.
    if (error?.code === 'PGRST202') return false;
    if (error || typeof data !== 'boolean') {
      throw new Error(`pick_notice_owns_settlement failed: ${error?.message ?? 'no answer'}`);
    }
    return data;
  }

  async claim(worker: string, leaseSeconds: number): Promise<ClaimedPickNotice | null> {
    const data = await this.call('claim_pick_notice', { p_worker: worker, p_lease_seconds: leaseSeconds });
    const row = (Array.isArray(data) ? data[0] : null) as
      | { id: number; channel_id: string; kind: string; body: Record<string, unknown>; attempt: number }
      | null
      | undefined;
    return row
      ? { id: Number(row.id), channelId: row.channel_id, kind: row.kind, body: row.body, attempt: row.attempt }
      : null;
  }

  async finish(notice: ClaimedPickNotice, worker: string, outcome: PickNoticeOutcome): Promise<string | null> {
    return (await this.call('finish_pick_notice', {
      p_id: notice.id,
      p_worker: worker,
      p_attempt: notice.attempt,
      p_outcome: outcome.outcome,
      p_message_id: outcome.outcome === 'sent' ? outcome.messageId : null,
      p_error: outcome.outcome === 'sent' ? null : outcome.reason.slice(0, 500),
      p_retry_seconds: outcome.outcome === 'retry' ? outcome.retrySeconds : null,
    })) as string | null;
  }

  async recordUpdate(input: Parameters<PickNoticeRepository['recordUpdate']>[0]): Promise<boolean> {
    return (await this.call('record_pick_notice', {
      p_key: input.key,
      p_kind: input.kind,
      p_pick_id: input.pickId,
      p_title: input.title,
      p_text: input.text,
      p_expires_at: input.expiresAt,
      ...(input.details ? { p_details: input.details } : {}),
    })) === true;
  }

  private async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const { data, error } = await this.client.rpc(name, args);
    if (error) throw new Error(`${name} failed: ${error.message}`);
    return data;
  }
}
