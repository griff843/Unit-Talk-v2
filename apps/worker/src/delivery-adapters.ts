import {
  buildBreakdownPresentation,
  buildPickPresentation,
  finiteMetric,
  goodDownToText,
  knownText,
} from '@unit-talk/domain';
import { loadEnvironment } from '@unit-talk/config';
import type { OutboxRecord } from '@unit-talk/db';
import {
  discordMessageNonce,
  followButtonRow,
  isHumanDeliveryTarget,
  parseGovernedTargetFromDeliveryTarget,
  readParlayLegDisplay,
  readPickBreakdown,
  readPinnedDeliveryDestination,
} from '@unit-talk/contracts';
import { createLogger, serializeError } from '@unit-talk/observability';
import type { DeliveryAdapter } from './runner.js';

const logger = createLogger({
  service: 'worker',
});

const DISCORD_PUBLIC_THREAD_TYPE = 11;
const DEFAULT_DISCORD_REQUEST_TIMEOUT_MS = 25000;
const DISCORD_AUDIT_LOG_REASON_MAX_LENGTH = 512;

export interface DeliveryAdapterSelectionOptions {
  kind: 'stub' | 'discord';
  dryRun: boolean;
  drawCard?: DrawPickCard | undefined;
}

/** The picture a pick is posted with, or null to post it as text. Never throws. */
export type DrawPickCard = (
  outbox: OutboxRecord,
) => Promise<{ png: Uint8Array; altText: string } | null>;

export function createDeliveryAdapter(
  options: DeliveryAdapterSelectionOptions,
): DeliveryAdapter {
  if (options.kind === 'discord') {
    return createDiscordDeliveryAdapter({
      dryRun: options.dryRun,
      drawCard: options.drawCard,
    });
  }

  return createStubDeliveryAdapter({
    dryRun: options.dryRun,
  });
}

export function createSimulationDeliveryAdapter(): DeliveryAdapter {
  return async (outbox) => ({
    receiptType: 'worker.simulation',
    status: 'sent',
    channel: `simulated:${outbox.target}`,
    externalId: `sim:${outbox.id}`,
    payload: {
      adapter: 'simulation',
      simulated: true,
      target: outbox.target,
      outboxId: outbox.id,
    },
  });
}

export function createStubDeliveryAdapter(options?: {
  channelPrefix?: string;
  dryRun?: boolean;
}): DeliveryAdapter {
  const channelPrefix = options?.channelPrefix ?? 'stub';
  const dryRun = options?.dryRun ?? true;

  return async (outbox) => ({
    receiptType: dryRun ? 'worker.dry-run' : 'worker.stub',
    status: 'sent',
    channel: `${channelPrefix}:${outbox.target}`,
    externalId: `${dryRun ? 'dry' : 'stub'}:${outbox.id}`,
    payload: {
      adapter: 'stub',
      dryRun,
      target: outbox.target,
      outboxId: outbox.id,
    },
  });
}

export function createDiscordDeliveryAdapter(options?: {
  dryRun?: boolean;
  botToken?: string;
  targetMap?: Record<string, string>;
  gameThreadMap?: Record<string, string>;
  strategyRoomRecipientMap?: Record<string, string>;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Abort fetch after this many ms (default 25000). Set 0 to disable. */
  fetchTimeoutMs?: number;
  /** Puts "I'm on this" under official picks. Off unless the setting is exactly `true`. */
  followButton?: boolean;
  drawCard?: DrawPickCard | undefined;
}): DeliveryAdapter {
  const dryRun = options?.dryRun ?? true;
  const environment = loadDeliveryEnvironment();
  const botToken =
    options?.botToken ??
    environment?.DISCORD_BOT_TOKEN ??
    process.env.DISCORD_BOT_TOKEN;
  const targetMap =
    options?.targetMap ??
    readDiscordTargetMap(
      environment?.UNIT_TALK_DISCORD_TARGET_MAP ??
        process.env.UNIT_TALK_DISCORD_TARGET_MAP,
    );
  const gameThreadMap =
    options?.gameThreadMap ??
    readDiscordTargetMap(
      readEnvironmentValue(environment, 'UNIT_TALK_DISCORD_GAME_THREAD_MAP') ??
        process.env.UNIT_TALK_DISCORD_GAME_THREAD_MAP,
    );
  const strategyRoomRecipientMap =
    options?.strategyRoomRecipientMap ??
    readDiscordTargetMap(
      readEnvironmentValue(
        environment,
        'UNIT_TALK_DISCORD_STRATEGY_ROOM_RECIPIENT_MAP',
      ) ?? process.env.UNIT_TALK_DISCORD_STRATEGY_ROOM_RECIPIENT_MAP,
    );
  const followButton =
    options?.followButton ??
    (readEnvironmentValue(environment, 'UNIT_TALK_PERSONAL_ALERTS_ENABLED') ??
      process.env.UNIT_TALK_PERSONAL_ALERTS_ENABLED) === 'true';
  const apiBaseUrl = options?.apiBaseUrl ?? 'https://discord.com/api/v10';
  const fetchImpl = options?.fetchImpl ?? fetch;
  const fetchTimeoutMs =
    options?.fetchTimeoutMs ?? DEFAULT_DISCORD_REQUEST_TIMEOUT_MS;
  // The existing message POST supports disabling its adapter-level timer for
  // tests. The new Official Picks inspection/mutation requests do not: each
  // one must always have a bounded deadline.
  const discordRequestTimeoutMs =
    Number.isFinite(fetchTimeoutMs) && fetchTimeoutMs > 0
      ? fetchTimeoutMs
      : DEFAULT_DISCORD_REQUEST_TIMEOUT_MS;

  return async (outbox: OutboxRecord) => {
    if (!dryRun) {
      if (!botToken) {
        throw new Error(
          'DISCORD_BOT_TOKEN is required for live Discord delivery.',
        );
      }

      if (
        outbox.target !== 'discord:game-threads' &&
        outbox.target !== 'discord:strategy-room' &&
        readPinnedDeliveryDestination(outbox.payload) === null
      ) {
        resolveDiscordChannelId(outbox.target, targetMap);
      }

      // WORK-2026092901: whether the message POST was ever issued. Before it,
      // a failure is `not-sent`; after it, a failure without a definitive
      // Discord answer is `ambiguous` -- the message may exist.
      let requestIssued = false;
      // One time limit for the whole delivery: the route, the picture and every
      // post together. It ends before the worker's delivery watchdog, which cannot
      // stop a request and would leave a posted pick without its receipt.
      const startedAt = performance.now();
      const timeLeft = (): number =>
        fetchTimeoutMs > 0 ? fetchTimeoutMs - (performance.now() - startedAt) : Infinity;
      /** With less than this, a post could be cut off and its outcome unknown. */
      const enoughToPost = (): boolean => timeLeft() >= Math.min(5_000, fetchTimeoutMs / 5);
      try {
        const route = await resolveDiscordDeliveryRoute(outbox, {
          targetMap,
          gameThreadMap,
          strategyRoomRecipientMap,
          apiBaseUrl,
          botToken,
          fetchImpl,
          discordRequestTimeoutMs,
        });
        // Drawn before the only post, so the pick is never edited afterwards.
        let card = options?.drawCard ? await options.drawCard(outbox) : null;
        if (!enoughToPost()) throw new Error('no time left to post; nothing was sent');
        const post = async (): Promise<Response> => {
          const controller = fetchTimeoutMs > 0 ? new AbortController() : null;
          const fetchTimer = controller
            ? setTimeout(() => controller.abort(), timeLeft())
            : null;
          try {
            requestIssued = true;
            return await fetchImpl(
              `${apiBaseUrl}/channels/${route.channelId}/messages`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Bot ${botToken}`,
                  // A form sets its own content type, with its boundary.
                  ...(card ? {} : { 'Content-Type': 'application/json' }),
                },
                body: card
                  ? buildPickCardForm(outbox, card, followButton)
                  : JSON.stringify(buildDiscordMessagePayload(outbox, followButton)),
                ...(controller ? { signal: controller.signal } : {}),
              },
            );
          } finally {
            if (fetchTimer) clearTimeout(fetchTimer);
          }
        };

        let response = await post();
        // A refused picture with no time left for the text: the next try starts afresh.
        const refusedLate = card !== null && isDiscordRefusal(response.status) && !enoughToPost();
        if (card && isDiscordRefusal(response.status) && !refusedLate) {
          // Discord refused the post, so there is no message: the pick must not be
          // lost over its picture. Anything less certain is never sent again here.
          logger.warn('Discord refused the pick card; posting the pick as text', {
            outboxId: outbox.id,
            status: response.status,
          });
          void response.body?.cancel().catch(() => undefined);
          card = null;
          response = await post();
        }

        if (!response.ok) {
          const errorText = await response.text();
          const isTerminal = isDiscordRefusal(response.status) && !refusedLate;

          return {
            receiptType: 'discord.message',
            status: isTerminal ? 'terminal-failure' : 'retryable-failure',
            // A 4xx (including 429) is Discord refusing the request: no message
            // was created. A 5xx says nothing about whether one was.
            dispatch:
              response.status >= 400 && response.status < 500
                ? 'rejected'
                : 'ambiguous',
            // UTV2-1929: the channel a receipt records is where the message
            // actually went, not the logical target that was asked for. See
            // the success receipt below for why that distinction is
            // load-bearing.
            channel: route.channelId,
            reason: `HTTP ${response.status}: ${errorText}`,
            payload: {
              adapter: 'discord',
              dryRun: false,
              target: outbox.target,
              outboxId: outbox.id,
              ...route.payload,
              httpStatus: response.status,
            },
          };
        }

        const body = (await response.json()) as { id?: unknown };
        if (typeof body?.id !== 'string' || body.id.length === 0) {
          // Discord answered 2xx: the message was created, but its id is
          // unreadable. Not a failure to retry -- a delivery to reconcile.
          return {
            receiptType: 'discord.message',
            status: 'retryable-failure',
            dispatch: 'ambiguous',
            channel: route.channelId,
            reason: 'Discord accepted the message but returned no message id',
            payload: {
              adapter: 'discord',
              dryRun: false,
              target: outbox.target,
              outboxId: outbox.id,
              ...route.payload,
              httpStatus: response.status,
            },
          };
        }

        return {
          receiptType: 'discord.message',
          status: 'sent',
          dispatch: 'delivered',
          // UTV2-1929 RECEIPT_CHANNEL_IS_THE_RESOLVED_DESTINATION.
          //
          // This used to record `outbox.target` -- the logical target name,
          // e.g. `discord:official-picks`. That made the receipt a restatement
          // of the request rather than a record of the delivery, and it broke
          // the one consumer that needs to know where a pick actually landed:
          // `resolveRecapChannel` in apps/api/src/grading-service.ts resolves
          // the settlement recap's channel from this field, and it requires a
          // numeric Discord id (or the shared target map, which UTV2-1923
          // deliberately exempts human capper targets from). A human capper
          // pick could therefore be delivered and then never receive its
          // settlement recap -- measured in production on 2026-09-18 against
          // outbox 684ba33f-45c4-4a80-adf0-db8286c90815.
          //
          // `route.channelId` is the destination this request was actually
          // POSTed to, including the pinned per-capper channel and a DM
          // channel. The logical target is still recorded, in `payload.target`.
          channel: route.channelId,
          externalId: body.id,
          idempotencyKey: `${outbox.id}:${outbox.target}:receipt`,
          payload: {
            adapter: 'discord',
            dryRun: false,
            target: outbox.target,
            outboxId: outbox.id,
            ...route.payload,
            messageId: body.id,
            ...(card ? { pickCard: true } : {}),
          },
        };
      } catch (error) {
        return {
          receiptType: 'discord.message',
          status: 'retryable-failure',
          dispatch: requestIssued ? 'ambiguous' : 'not-sent',
          channel: outbox.target,
          reason: error instanceof Error ? error.message : 'network error',
          payload: {
            adapter: 'discord',
            dryRun: false,
            target: outbox.target,
            outboxId: outbox.id,
          },
        };
      }
    }

    return {
      receiptType: 'discord.message',
      status: 'sent',
      channel: outbox.target,
      externalId: `discord-dry:${outbox.id}`,
      idempotencyKey: `${outbox.id}:${outbox.target}:dry-receipt`,
      payload: {
        adapter: 'discord',
        dryRun: true,
        target: outbox.target,
        outboxId: outbox.id,
      },
    };
  };
}

interface DiscordRouteResolutionOptions {
  targetMap: Record<string, string>;
  gameThreadMap: Record<string, string>;
  strategyRoomRecipientMap: Record<string, string>;
  apiBaseUrl: string;
  botToken: string;
  fetchImpl: typeof fetch;
  discordRequestTimeoutMs: number;
}

interface DiscordDeliveryRoute {
  channelId: string;
  payload: Record<string, unknown>;
}

async function resolveDiscordDeliveryRoute(
  outbox: OutboxRecord,
  options: DiscordRouteResolutionOptions,
): Promise<DiscordDeliveryRoute> {
  if (outbox.target === 'discord:game-threads') {
    return resolveDiscordGameThreadRoute(outbox, options);
  }

  if (outbox.target === 'discord:strategy-room') {
    return resolveDiscordStrategyRoomRoute(outbox, options);
  }

  // UTV2-1923 WORKER_PINNED_DESTINATION_GUARD_START
  // A human capper's official pick goes to THAT capper's picks-only
  // destination, pinned onto the row by the server at enqueue time. The shared
  // `UNIT_TALK_DISCORD_TARGET_MAP` entry is not a fallback for it: falling back
  // would send every capper's picks to one channel, which is precisely the
  // behaviour this routing replaced. So for the human delivery target a missing
  // or malformed pin is a REFUSAL, not a reason to use the map.
  const governedTarget = parseGovernedTargetFromDeliveryTarget(outbox.target);
  const pinned = readPinnedDeliveryDestination(outbox.payload);
  if (pinned) {
    if (governedTarget !== null && isHumanDeliveryTarget(governedTarget)) {
      await ensurePinnedOfficialPicksThread(outbox, pinned, options);
    }

    return {
      channelId: pinned.channelId,
      payload: {
        channelId: pinned.channelId,
        route: 'capper-pinned',
        capperId: pinned.capperId,
        guildId: pinned.guildId,
        destinationSource: pinned.source,
      },
    };
  }

  if (governedTarget !== null && isHumanDeliveryTarget(governedTarget)) {
    throw new Error(
      `Human capper delivery for outbox ${outbox.id} carries no pinned destination; refusing to fall back to a shared channel mapping.`,
    );
  }
  // UTV2-1923 WORKER_PINNED_DESTINATION_GUARD_END

  const channelId = resolveDiscordChannelId(outbox.target, options.targetMap);
  return {
    channelId,
    payload: {
      channelId,
      route: 'channel',
    },
  };
}

interface PinnedDiscordDestination {
  channelId: string;
  guildId: string;
}

interface DiscordThreadState {
  archived: boolean;
  locked: boolean;
}

async function ensurePinnedOfficialPicksThread(
  outbox: OutboxRecord,
  pinned: PinnedDiscordDestination,
  options: DiscordRouteResolutionOptions,
): Promise<void> {
  const initialState = await readPinnedDiscordThread(pinned, options);
  if (!initialState.archived) {
    return;
  }

  const reopenError = await performDiscordRequestWithDeadline(
    options.fetchImpl,
    `${options.apiBaseUrl}/channels/${pinned.channelId}`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bot ${options.botToken}`,
        'Content-Type': 'application/json',
        'X-Audit-Log-Reason': buildOfficialPicksReopenReason(outbox),
      },
      // Discord requires a thread manager to reopen a locked thread. Preserve
      // that lock explicitly while reopening the archived thread.
      body: JSON.stringify({ archived: false, locked: true }),
    },
    options.discordRequestTimeoutMs,
    async (response) =>
      response.ok
        ? null
        : {
            status: response.status,
            text: await response.text(),
          },
  );

  if (reopenError) {
    throw new Error(
      `Discord pinned Official Picks thread reopen failed: HTTP ${reopenError.status}: ${reopenError.text}`,
    );
  }

  const reopenedState = await readPinnedDiscordThread(pinned, options);
  if (reopenedState.archived) {
    throw new Error(
      `Discord pinned Official Picks thread ${pinned.channelId} remained archived after reopen.`,
    );
  }
}

async function readPinnedDiscordThread(
  pinned: PinnedDiscordDestination,
  options: DiscordRouteResolutionOptions,
): Promise<DiscordThreadState> {
  return performDiscordRequestWithDeadline(
    options.fetchImpl,
    `${options.apiBaseUrl}/channels/${pinned.channelId}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bot ${options.botToken}`,
      },
    },
    options.discordRequestTimeoutMs,
    async (response) => {
      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(
          `Discord pinned Official Picks thread read failed: HTTP ${response.status}: ${errorText}`,
        );
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new Error(
          `Discord pinned Official Picks thread ${pinned.channelId} returned malformed JSON.`,
        );
      }

      return parsePinnedDiscordThread(body, pinned);
    },
  );
}

function parsePinnedDiscordThread(
  value: unknown,
  pinned: PinnedDiscordDestination,
): DiscordThreadState {
  if (!isRecord(value)) {
    throw new Error(
      `Discord pinned Official Picks destination ${pinned.channelId} returned a malformed channel.`,
    );
  }

  if (value.id !== pinned.channelId) {
    throw new Error(
      `Discord pinned Official Picks destination id mismatch: expected ${pinned.channelId}.`,
    );
  }
  if (value.guild_id !== pinned.guildId) {
    throw new Error(
      `Discord pinned Official Picks destination guild mismatch for ${pinned.channelId}.`,
    );
  }
  if (value.type !== DISCORD_PUBLIC_THREAD_TYPE) {
    throw new Error(
      `Discord pinned Official Picks destination ${pinned.channelId} is not a public thread (type ${DISCORD_PUBLIC_THREAD_TYPE}).`,
    );
  }

  const threadMetadata = value.thread_metadata;
  if (
    !isRecord(threadMetadata) ||
    typeof threadMetadata.archived !== 'boolean' ||
    typeof threadMetadata.locked !== 'boolean'
  ) {
    throw new Error(
      `Discord pinned Official Picks destination ${pinned.channelId} has malformed thread_metadata.`,
    );
  }
  if (!threadMetadata.locked) {
    throw new Error(
      `Discord pinned Official Picks destination ${pinned.channelId} is unlocked; refusing delivery.`,
    );
  }

  return {
    archived: threadMetadata.archived,
    locked: threadMetadata.locked,
  };
}

function buildOfficialPicksReopenReason(outbox: OutboxRecord): string {
  const reason = encodeURIComponent(
    `Unit Talk worker reopening locked Official Picks thread for outbox ${outbox.id}`,
  );
  return reason.slice(0, DISCORD_AUDIT_LOG_REASON_MAX_LENGTH);
}

async function performDiscordRequestWithDeadline<T>(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit,
  timeoutMs: number,
  consume: (response: Response) => Promise<T> | T,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const request = (async () =>
    consume(await fetchImpl(input, { ...init, signal: controller.signal })))();
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error(`Discord request timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([request, timeout]);
  } catch (error) {
    if (timedOut) {
      throw new Error(`Discord request timed out after ${timeoutMs}ms.`);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function resolveDiscordGameThreadRoute(
  outbox: OutboxRecord,
  options: DiscordRouteResolutionOptions,
): DiscordDeliveryRoute {
  const fallbackChannelId = resolveDiscordChannelId(
    outbox.target,
    options.targetMap,
  );
  const eventKey = readOutboxEventKey(outbox);
  const threadId = eventKey ? options.gameThreadMap[eventKey] : undefined;

  if (!threadId) {
    logger.warn(
      'Discord game-thread route missing; falling back to channel delivery',
      {
        outboxId: outbox.id,
        target: outbox.target,
        eventKey,
        fallbackChannelId,
      },
    );

    return {
      channelId: fallbackChannelId,
      payload: {
        channelId: fallbackChannelId,
        route: 'game-thread-fallback',
        eventKey,
        fallback: true,
      },
    };
  }

  return {
    channelId: threadId,
    payload: {
      channelId: threadId,
      parentChannelId: fallbackChannelId,
      route: 'game-thread',
      eventKey,
      fallback: false,
    },
  };
}

async function resolveDiscordStrategyRoomRoute(
  outbox: OutboxRecord,
  options: DiscordRouteResolutionOptions,
): Promise<DiscordDeliveryRoute> {
  const recipientId = resolveStrategyRoomRecipientId(
    outbox,
    options.strategyRoomRecipientMap,
  );
  const response = await options.fetchImpl(
    `${options.apiBaseUrl}/users/@me/channels`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bot ${options.botToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recipient_id: recipientId,
      }),
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `Failed to create Discord DM channel: HTTP ${response.status}: ${errorText}`,
    );
  }

  const body = (await response.json()) as { id?: unknown };
  if (typeof body.id !== 'string' || body.id.length === 0) {
    throw new Error(
      'Discord DM channel response did not include a channel id.',
    );
  }

  return {
    channelId: body.id,
    payload: {
      channelId: body.id,
      route: 'strategy-room-dm',
      recipientId,
    },
  };
}

function resolveStrategyRoomRecipientId(
  outbox: OutboxRecord,
  strategyRoomRecipientMap: Record<string, string>,
) {
  const payload = isRecord(outbox.payload) ? outbox.payload : {};
  const metadata = isRecord(payload.metadata) ? payload.metadata : {};
  const metadataRecipientId =
    typeof metadata.strategyRoomRecipientId === 'string'
      ? metadata.strategyRoomRecipientId.trim()
      : '';
  const mappedRecipientId =
    strategyRoomRecipientMap[outbox.target]?.trim() ?? '';
  const recipientId = metadataRecipientId || mappedRecipientId;

  if (!recipientId) {
    throw new Error(
      'No Discord strategy-room recipient mapping found. Set UNIT_TALK_DISCORD_STRATEGY_ROOM_RECIPIENT_MAP or metadata.strategyRoomRecipientId.',
    );
  }

  return recipientId;
}

function readOutboxEventKey(outbox: OutboxRecord) {
  const payload = isRecord(outbox.payload) ? outbox.payload : {};
  const metadata = isRecord(payload.metadata) ? payload.metadata : {};
  const eventId =
    typeof metadata.eventId === 'string' ? metadata.eventId.trim() : '';
  const eventName =
    typeof metadata.eventName === 'string' ? metadata.eventName.trim() : '';

  return eventId || eventName || null;
}

function loadDeliveryEnvironment() {
  try {
    return loadEnvironment();
  } catch (err) {
    logger.warn(
      'Failed to load delivery environment — delivery will be skipped',
      {
        err: serializeError(err),
      },
    );
    return undefined;
  }
}

function readDiscordTargetMap(rawValue?: string) {
  const raw = rawValue?.trim();
  if (!raw) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, string>;
    return parsed;
  } catch {
    throw new Error('UNIT_TALK_DISCORD_TARGET_MAP must be valid JSON.');
  }
}

function readEnvironmentValue(
  environment: ReturnType<typeof loadDeliveryEnvironment>,
  key: string,
) {
  if (!environment) {
    return undefined;
  }

  return (environment as unknown as Record<string, string | undefined>)[key];
}

function resolveDiscordChannelId(
  target: string,
  targetMap: Record<string, string>,
) {
  const mapped = targetMap[target];
  if (mapped) {
    return mapped;
  }

  const direct = target.replace(/^discord:/, '');
  if (/^\d+$/.test(direct)) {
    return direct;
  }

  throw new Error(
    `No Discord channel mapping found for target "${target}". Set UNIT_TALK_DISCORD_TARGET_MAP or use a discord:<channelId> target.`,
  );
}

/** Discord said no and will again. A 429 only means later. */
function isDiscordRefusal(status: number): boolean {
  return status >= 400 && status < 500 && status !== 429;
}

/** The pick as its picture. The alt text says what the text post would. Discord shows a breakdown under it. */
function buildPickCardForm(
  outbox: OutboxRecord,
  card: { png: Uint8Array; altText: string },
  followButton: boolean,
): FormData {
  const filename = 'official-pick.png';
  const form = new FormData();
  const embeds = buildCardEmbeds(outbox);
  form.append(
    'payload_json',
    JSON.stringify({
      nonce: discordMessageNonce(outbox.id),
      enforce_nonce: true,
      attachments: [{ id: 0, filename, description: card.altText }],
      // A card is only ever drawn for an official pick.
      ...(followButton ? { components: [followButtonRow(outbox.pick_id)] } : {}),
      allowed_mentions: { parse: [] },
      ...(embeds.length > 0 ? { embeds } : {}),
    }),
  );
  form.append(
    'files[0]',
    new Blob([new Uint8Array(card.png)], { type: 'image/png' }),
    filename,
  );
  return form;
}

export function buildDiscordMessagePayload(outbox: OutboxRecord, followButton = false) {
  const payload = isRecord(outbox.payload) ? outbox.payload : {};
  const metadata = isRecord(payload.metadata) ? payload.metadata : {};
  const target = parseGovernedTargetFromDeliveryTarget(outbox.target);
  const family =
    target !== null && isHumanDeliveryTarget(target)
      ? 'official-pick'
      : 'pick-posted';
  const embed = buildPickPresentation(family, {
    selection: knownText(payload.selection),
    market: knownText(payload.market),
    line: finiteMetric(payload.line) ? payload.line : undefined,
    odds: finiteMetric(payload.odds) ? payload.odds : undefined,
    stakeUnits: readStakeUnits(payload.stakeUnits),
    capper: knownText(metadata.capper),
    sport: knownText(metadata.sport),
    eventName: knownText(metadata.eventName),
    eventTime: knownText(metadata.eventTime) ?? knownText(metadata.gameTime),
    notes: knownText(metadata.thesis),
    breakdown: readBreakdown(payload, metadata),
    legs: readParlayLegDisplay(metadata),
    // WORK-2026110302: only an identity-verified image is shown. Legacy or
    // caller-supplied thumbnails lack the flag and fall back to the text brand.
    thumbnailUrl:
      metadata.thumbnailVerified === true
        ? knownText(metadata.thumbnailUrl)
        : undefined,
  });
  return {
    content: undefined,
    nonce: discordMessageNonce(outbox.id),
    enforce_nonce: true,
    embeds: [embed],
    ...(followButton && family === 'official-pick'
      ? { components: [followButtonRow(outbox.pick_id)] }
      : {}),
  };
}

function readBreakdown(payload: Record<string, unknown>, metadata: Record<string, unknown>) {
  const breakdown = readPickBreakdown(metadata);
  return breakdown && { ...breakdown, goodDownTo: goodDownToText({ line: payload.line, odds: payload.odds, metadata }) };
}

/** What goes under the card in the same post: the breakdown, or nothing. */
export function buildCardEmbeds(outbox: OutboxRecord) {
  const payload = isRecord(outbox.payload) ? outbox.payload : {};
  const breakdown = readBreakdown(payload, isRecord(payload.metadata) ? payload.metadata : {});
  return breakdown ? [buildBreakdownPresentation(breakdown, readStakeUnits(payload.stakeUnits))] : [];
}

function readStakeUnits(value: unknown): number | null {
  if (finiteMetric(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
