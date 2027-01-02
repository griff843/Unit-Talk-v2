/**
 * A ticket for every finished official pick, in the results channel.
 *
 * This is the only code that posts there. It runs once a settlement is saved, after the
 * result on the pick itself, and doesn't care who posts that one (`owns_results`). Each
 * settlement is claimed by a unique key before its ticket is made, so it is posted once at
 * most. Nothing is ever posted again after an unclear answer, and no ticket is ever edited:
 * a correction is a ticket of its own, and the first one stays.
 */
import { isTrackOnlyPickMetadata, readSettledOdds } from '@unit-talk/contracts';
import type { PickRecord, RepositoryBundle, SettlementRecord } from '@unit-talk/db';
import {
  buildResultReply,
  readSettledPickResult,
  settledProfitLossUnits,
  type PresentationLeg,
  type SettledPickResult,
} from '@unit-talk/domain';
import { readRecapHolds } from './human-capper-recap-gate.js';
import { isEvidencePlanePick } from './settlement-service.js';

/** A row in the live switch table. No row, a failed read or a slow one all mean off. */
export const RESULT_TICKETS_CONTROL = 'result-tickets' as const;
/** The results channel (M19 in the Discord server migration plan). Every ticket goes here. */
export const RESULTS_CHANNEL_ID = '1288606187285254244';
export const RESULT_TICKET_RUN = 'result.ticket';

const OFFICIAL_TARGET = 'discord:official-picks';
const LIMITS = { switchMs: 5_000, drawMs: 20_000, sendMs: 15_000, waitMs: 10_000 };
const SEND_TRIES = 3;

export interface ResultTicket {
  pick: PickRecord;
  result: SettledPickResult;
  stakeUnits: number;
  /** The odds it was settled at. */
  odds: number | null;
  profitLossUnits: number;
  legs: PresentationLeg[];
  /** Set when this replaces a result that was shown before. */
  correction?: { was: SettledPickResult | null };
}
export interface TicketPicture {
  png: Uint8Array;
  altText: string;
}
export type ResultTicketRepositories = Pick<RepositoryBundle, 'outbox' | 'runs'> &
  Partial<
    Pick<
      RepositoryBundle,
      'killSwitch' | 'settlements' | 'cappers' | 'participants' | 'referenceData'
    >
  >;
/** Null means the ticket can't be drawn: the result then goes out as one line of text. */
export type DrawTicket = (
  ticket: ResultTicket,
  repositories: ResultTicketRepositories,
) => Promise<TicketPicture | null>;

/** For tests only. */
export const resultTicketTestHooks: { draw?: DrawTicket; limits?: Partial<typeof LIMITS> } = {};

type Outcome = { posted: boolean; reason?: string; messageId?: string; picture?: boolean; failed?: true };

let queue: Promise<void> = Promise.resolve();
/** Resolves when every ticket asked for so far is done. */
export const resultTicketsDone = (): Promise<void> => queue;

/** Puts one ticket in line. It never throws and nothing waits for it, so it can't hold up grading. */
export function queueResultTicket(
  pick: PickRecord,
  settlement: SettlementRecord,
  repositories: ResultTicketRepositories,
  legs: PresentationLeg[],
  warn?: (message: string) => void,
): void {
  queue = queue
    .then(() => postResultTicket(pick, settlement, repositories, legs))
    .catch(() => warn?.(`The result ticket for pick ${pick.id} failed; it is not tried again.`));
}

async function postResultTicket(
  pick: PickRecord,
  settlement: SettlementRecord,
  repositories: ResultTicketRepositories,
  legs: PresentationLeg[],
): Promise<void> {
  if (!(await ticketsReleased(repositories))) return;
  if (!(await mayShow(pick, settlement, repositories))) return;
  const ticket = await readTicket(pick, settlement, repositories, legs);
  if (!ticket) return;

  let runId: string;
  const details = { pickId: pick.id, settlementRecordId: settlement.id, channel: RESULTS_CHANNEL_ID };
  try {
    // The key is unique in the database: a second try for this settlement ends here.
    const run = await repositories.runs.startRun({
      runType: RESULT_TICKET_RUN,
      actor: 'result-ticket',
      details,
      idempotencyKey: `${RESULT_TICKET_RUN}:${settlement.id}`,
    });
    runId = run.id;
  } catch {
    return;
  }
  const outcome = await makeAndSend(ticket, settlement, repositories);
  await repositories.runs.completeRun({
    runId,
    status: outcome.posted ? 'succeeded' : outcome.failed ? 'failed' : 'cancelled',
    details: { ...details, ...outcome },
  });
}

async function makeAndSend(
  ticket: ResultTicket,
  settlement: SettlementRecord,
  repositories: ResultTicketRepositories,
): Promise<Outcome> {
  const botToken = process.env.DISCORD_BOT_TOKEN?.trim();
  if (!botToken) return { posted: false, reason: 'no_discord_bot_token' };
  const picture = await drawInTime(ticket, repositories);
  // Drawing takes a while. A switch turned off meanwhile stops the post.
  if (!(await mayShow(ticket.pick, settlement, repositories)) || !(await ticketsReleased(repositories)))
    return { posted: false, reason: 'stopped_before_posting' };
  return send(ticket, picture, botToken);
}

async function ticketsReleased(repositories: ResultTicketRepositories): Promise<boolean> {
  const killed = await inTime(
    async () => repositories.killSwitch?.isKilled(RESULT_TICKETS_CONTROL),
    resultTicketTestHooks.limits?.switchMs ?? LIMITS.switchMs,
  );
  return killed === false;
}

/** Only a pick that members got in an official channel, with every recap switch on. */
async function mayShow(
  pick: PickRecord,
  settlement: SettlementRecord,
  repositories: ResultTicketRepositories,
): Promise<boolean> {
  if (
    isEvidencePlanePick(pick) ||
    isTrackOnlyPickMetadata(asRecord(pick.metadata)) ||
    asRecord(settlement.payload)?.['evidencePlane'] === true
  )
    return false;
  const official = (await repositories.outbox.listByPickId(pick.id)).some(
    (row) => row.status === 'sent' && row.target === OFFICIAL_TARGET,
  );
  return official && !(await readRecapHolds([pick], repositories)).has(pick.id);
}

/** What the ticket says. Null when there is no result to show, or it was shown already. */
async function readTicket(
  pick: PickRecord,
  settlement: SettlementRecord,
  repositories: ResultTicketRepositories,
  legs: PresentationLeg[],
): Promise<ResultTicket | null> {
  const now = settledUnits(pick, settlement);
  if (settlement.status !== 'settled' || !now) return null;
  const ticket: ResultTicket = { pick, legs, ...now };
  if (!settlement.corrects_id) return ticket;

  let history: SettlementRecord[] | null;
  try {
    history = (await repositories.settlements?.listByPick(pick.id)) ?? null;
  } catch {
    history = null;
  }
  const seen = new Set([settlement.id]);
  for (let id: string | null = settlement.corrects_id; id; ) {
    const row: SettlementRecord | undefined = history?.find((candidate) => candidate.id === id);
    // It replaces something that can't be read. Say so rather than pass it off as a first result.
    if (!row || seen.has(row.id)) return { ...ticket, correction: { was: null } };
    if (row.status === 'settled') {
      const before = settledUnits(pick, row);
      // Only a note changed: the ticket that is out already says this.
      if (before?.result === now.result && before.profitLossUnits === now.profitLossUnits) return null;
      return { ...ticket, correction: { was: before?.result ?? null } };
    }
    seen.add(row.id);
    id = row.corrects_id;
  }
  // It follows a manual review, which was no result: this is the first one.
  return ticket;
}

function settledUnits(pick: PickRecord, settlement: SettlementRecord) {
  const result = readSettledPickResult(settlement.result);
  const stakeUnits = pick.stake_units;
  // No stake, no profit or loss, so nothing that could be shown.
  if (!result || typeof stakeUnits !== 'number' || !Number.isFinite(stakeUnits) || stakeUnits <= 0)
    return null;
  const odds = readSettledOdds(settlement.payload, pick.odds);
  const profitLossUnits = settledProfitLossUnits(result, stakeUnits, odds);
  return Number.isFinite(profitLossUnits) ? { result, stakeUnits, odds, profitLossUnits } : null;
}

async function drawInTime(
  ticket: ResultTicket,
  repositories: ResultTicketRepositories,
): Promise<TicketPicture | null> {
  const draw: DrawTicket =
    resultTicketTestHooks.draw ??
    // Loaded here, so an API with tickets off never loads the card code.
    (async (...input) => (await import('./result-ticket-card.js')).drawResultTicket(...input));
  return (
    (await inTime(
      () => draw(ticket, repositories),
      resultTicketTestHooks.limits?.drawMs ?? LIMITS.drawMs,
    )) ?? null
  );
}

async function send(ticket: ResultTicket, picture: TicketPicture | null, botToken: string): Promise<Outcome> {
  let withPicture = picture !== null;
  for (let attempt = 1; ; attempt += 1) {
    let response: Response;
    try {
      const form = withPicture && picture ? pictureForm(picture) : null;
      response = await fetch(`https://discord.com/api/v10/channels/${RESULTS_CHANNEL_ID}/messages`, {
        method: 'POST',
        signal: AbortSignal.timeout(LIMITS.sendMs),
        headers: {
          Authorization: `Bot ${botToken}`,
          // A form sets its own content type, with its boundary.
          ...(form ? {} : { 'Content-Type': 'application/json' }),
        },
        body: form ?? JSON.stringify({ content: buildResultReply({ ...ticket, ...bet(ticket) }), allowed_mentions: { parse: [] } }),
      });
    } catch {
      // No answer is not a refusal: the ticket may be up, so it is never sent again.
      return { posted: false, reason: 'discord_answer_unknown', failed: true };
    }
    if (response.ok) {
      const body = asRecord(await response.json().catch(() => null));
      return {
        posted: true,
        picture: withPicture,
        ...(typeof body?.['id'] === 'string' ? { messageId: body['id'] } : {}),
      };
    }
    const { status } = response;
    if (status >= 500 || status < 400 || status === 408)
      return { posted: false, reason: `discord_answer_unknown_${status}`, failed: true };
    // From here on Discord refused it, so nothing is up.
    if (attempt >= SEND_TRIES) return { posted: false, reason: `discord_refused_${status}`, failed: true };
    if (status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      const wait = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1_000;
      if (wait > LIMITS.waitMs) return { posted: false, reason: 'discord_refused_429', failed: true };
      await new Promise((resolve) => setTimeout(resolve, wait));
    } else if (withPicture) {
      withPicture = false;
    } else {
      return { posted: false, reason: `discord_refused_${status}`, failed: true };
    }
  }
}

const bet = ({ pick }: ResultTicket) => ({ market: pick.market, selection: pick.selection });

function pictureForm(picture: TicketPicture): FormData {
  const form = new FormData();
  form.append(
    'payload_json',
    JSON.stringify({
      attachments: [{ id: 0, filename: 'ticket.png', description: picture.altText.slice(0, 1024) }],
      allowed_mentions: { parse: [] },
    }),
  );
  form.append('files[0]', new Blob([new Uint8Array(picture.png)], { type: 'image/png' }), 'ticket.png');
  return form;
}

/** Undefined when it fails or takes longer. */
async function inTime<T>(work: () => Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
