/**
 * A member's first weeks: the owner's private reminders and the bot's day 5 message.
 * The rules live in the database functions; this only calls them.
 */
import { createDatabaseClientFromConnection, type DatabaseConnectionConfig } from './client.js';
import type { PickNoticeOutcome, PickNoticeRpcClient } from './pick-notice-repository.js';

export type MemberPlan = 'trial' | 'vip' | 'vip-plus';
export type FirstWeeksSwitch = 'member-reminders' | 'member-day-five';

export interface PaidMember {
  id: string;
  name: string;
  plan: MemberPlan;
  staff: boolean;
}

export interface FirstWeeksMessage {
  id: number;
  day: 2 | 5 | 20;
  attempt: number;
  channelId: string;
  discordId: string;
  name: string;
  plan: MemberPlan;
  joinedAt: string;
  /** How often the owner was already reminded about this one. */
  reminded: number;
}

/** `blocked` also stops every later message to that member. */
export type FirstWeeksOutcome = PickNoticeOutcome | { outcome: 'blocked'; reason: string };

export interface FirstWeeksRooms {
  owner: string | null;
  cappers: string | null;
  recaps: string | null;
  help: string | null;
}

export interface MemberWeeksRepository {
  /** True when its switch is open and every channel it needs is set. */
  isOpen(name: FirstWeeksSwitch): Promise<boolean>;
  rooms(): Promise<FirstWeeksRooms>;
  /** Saves who holds a paid role now. Returns how many are new. */
  read(members: readonly PaidMember[]): Promise<number>;
  claim(worker: string, leaseSeconds: number): Promise<FirstWeeksMessage | null>;
  finish(message: FirstWeeksMessage, worker: string, outcome: FirstWeeksOutcome): Promise<string | null>;
  answer(id: number, answer: 'done' | 'later'): Promise<boolean>;
  /** A private channel means yes. Null means stop. */
  setPermission(discordId: string, name: string, privateChannelId: string | null): Promise<void>;
  /** Whether this person ever said yes, so the bot may pass on what they write. */
  saidYes(discordId: string): Promise<boolean>;
}

/** What is used of the database client, so a test can supply a local database. */
export interface MemberWeeksClient extends PickNoticeRpcClient {
  from(table: string): {
    select(columns: string): {
      eq(column: string, value: string | boolean): {
        maybeSingle(): PromiseLike<{ data: unknown; error: { message: string } | null }>;
      };
    };
  };
}

export class DatabaseMemberWeeksRepository implements MemberWeeksRepository {
  constructor(private readonly client: MemberWeeksClient) {}

  static fromConnection(connection: DatabaseConnectionConfig): DatabaseMemberWeeksRepository {
    return new DatabaseMemberWeeksRepository(
      createDatabaseClientFromConnection(connection) as unknown as MemberWeeksClient,
    );
  }

  async isOpen(name: FirstWeeksSwitch): Promise<boolean> {
    const { data, error } = await this.client.rpc('member_weeks_open', { p_switch: name });
    // The function is not there yet, so nothing can be on.
    if (error?.code === 'PGRST202') return false;
    if (error) throw new Error(`member_weeks_open failed: ${error.message}`);
    return data === true;
  }

  async rooms(): Promise<FirstWeeksRooms> {
    const row = (await this.one(
      'member_weeks_settings', 'owner_channel_id, cappers_channel_id, recaps_channel_id, help_channel_id', 'id', true,
    )) as Record<string, string | null> | null;
    return {
      owner: row?.['owner_channel_id'] ?? null,
      cappers: row?.['cappers_channel_id'] ?? null,
      recaps: row?.['recaps_channel_id'] ?? null,
      help: row?.['help_channel_id'] ?? null,
    };
  }

  async read(members: readonly PaidMember[]): Promise<number> {
    return Number(await this.call('member_weeks_read', { p_members: members }));
  }

  async claim(worker: string, leaseSeconds: number): Promise<FirstWeeksMessage | null> {
    const data = await this.call('member_weeks_claim', { p_worker: worker, p_lease_seconds: leaseSeconds });
    const row = (Array.isArray(data) ? data[0] : null) as {
      id: number; day: 2 | 5 | 20; attempt: number; channel_id: string; discord_id: string; name: string;
      plan: MemberPlan; joined_at: string; reminded: number;
    } | null | undefined;
    return row
      ? {
          id: Number(row.id), day: row.day, attempt: row.attempt, channelId: row.channel_id, discordId: row.discord_id,
          name: row.name, plan: row.plan, joinedAt: row.joined_at, reminded: row.reminded,
        }
      : null;
  }

  async finish(message: FirstWeeksMessage, worker: string, outcome: FirstWeeksOutcome): Promise<string | null> {
    return (await this.call('member_weeks_finish', {
      p_id: message.id,
      p_worker: worker,
      p_attempt: message.attempt,
      p_outcome: outcome.outcome,
      p_message_id: outcome.outcome === 'sent' ? outcome.messageId : null,
      p_error: outcome.outcome === 'sent' ? null : outcome.reason.slice(0, 500),
      p_retry_seconds: outcome.outcome === 'retry' ? outcome.retrySeconds : null,
    })) as string | null;
  }

  async answer(id: number, answer: 'done' | 'later'): Promise<boolean> {
    return (await this.call('member_weeks_answer', { p_id: id, p_answer: answer })) === true;
  }

  async setPermission(discordId: string, name: string, privateChannelId: string | null): Promise<void> {
    await this.call('member_weeks_permission', {
      p_discord_id: discordId, p_name: name, p_private_channel_id: privateChannelId,
    });
  }

  async saidYes(discordId: string): Promise<boolean> {
    const row = (await this.one('member_weeks_people', 'said_yes_at', 'discord_id', discordId)) as { said_yes_at: string | null } | null;
    return Boolean(row?.said_yes_at);
  }

  private async one(table: string, columns: string, key: string, value: string | boolean): Promise<unknown> {
    const { data, error } = await this.client.from(table).select(columns).eq(key, value).maybeSingle();
    if (error) throw new Error(`reading ${table} failed: ${error.message}`);
    return data;
  }

  private async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const { data, error } = await this.client.rpc(name, args);
    if (error) throw new Error(`${name} failed: ${error.message}`);
    return data;
  }
}
