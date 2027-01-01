/**
 * Discord Bot Foundation tests
 *
 * Coverage:
 *   - parseBotConfig: validates required vars, throws on missing
 *   - checkRoles: role access gate logic
 *   - loadCommandRegistry: empty registry when commands/ is empty
 *   - createInteractionHandler: dispatch, unknown command, role gate, error handling
 *   - createApiClient: URL construction, error on non-200
 *
 * Tests run with: tsx --test apps/discord-bot/src/discord-bot-foundation.test.ts
 * No live Discord connection required.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import type { AppEnv } from '@unit-talk/config';
import { parseBotConfig, parseQaBotConfig } from './config.js';
import {
  checkRoles,
  requireActivePickRoles,
  requireVipPlusRoles,
} from './role-guard.js';
import { loadCommandRegistry } from './command-registry.js';
import { createInteractionHandler } from './router.js';
import {
  ApiClientError,
  createApiClient,
  type ApiClient,
  type QueriedPick,
  type RecentSettlement,
} from './api-client.js';
import type {
  ChatInputCommandInteraction,
  GuildMember,
  Interaction,
} from 'discord.js';
import type { CommandHandler, CommandRegistry } from './command-registry.js';
import { createPickCommand, parsePickSubmission } from './commands/pick.js';
import { buildCapperRecapEmbed, createRecapCommand } from './commands/recap.js';
import {
  buildStatsEmbed,
  createStatsCommand,
  type CapperStatsResponse,
} from './commands/stats.js';
import {
  buildLeaderboardEmbed,
  createLeaderboardCommand,
  type LeaderboardResponse,
} from './commands/leaderboard.js';
import {
  buildAlertsSetupEmbed,
  createAlertsSetupCommand,
} from './commands/alerts-setup.js';
import { createHelpCommand } from './commands/help.js';
import {
  buildTrialStatusEmbed,
  createTrialStatusCommand,
} from './commands/trial-status.js';
import { buildUpgradeEmbed, createUpgradeCommand } from './commands/upgrade.js';
import {
  buildHeatSignalEmbed,
  createHeatSignalCommand,
} from './commands/heat-signal.js';
import { buildLiveEmbeds, createLiveCommand } from './commands/live.js';
import {
  buildTodayEmbeds,
  createTodayCommand,
  filterTodayPicks,
} from './commands/today.js';
import {
  buildMyPicksEmbeds,
  createMyPicksCommand,
} from './commands/my-picks.js';
import {
  buildResultsEmbeds,
  createResultsCommand,
} from './commands/results.js';
import { buildRecapEmbedData } from './embeds/recap-embed.js';
import { buildPickUrgencyDisplay } from './embeds/urgency-utils.js';
import { buildBettorIntelligenceFields } from './embeds/intelligence-display.js';
import { resolveMemberTier } from './tier-resolver.js';
import {
  buildCapperWelcomeEmbed,
  createCapperOnboardingHandler,
} from './handlers/capper-onboarding-handler.js';
import { createMemberTierSyncHandler } from './handlers/member-tier-sync-handler.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeMinimalEnv(overrides?: Partial<AppEnv>): AppEnv {
  return {
    NODE_ENV: 'development',
    UNIT_TALK_APP_ENV: 'local',
    UNIT_TALK_ACTIVE_WORKSPACE: '/workspace',
    UNIT_TALK_LEGACY_WORKSPACE: '/legacy',
    LINEAR_TEAM_KEY: 'UTV2',
    LINEAR_TEAM_NAME: 'unit-talk-v2',
    NOTION_WORKSPACE_NAME: 'unit-talk-v2',
    SLACK_WORKSPACE_NAME: 'unit-talk-v2',
    DISCORD_BOT_TOKEN: 'test-token',
    DISCORD_CLIENT_ID: 'test-client-id',
    DISCORD_GUILD_ID: '1284478946171293736',
    DISCORD_CAPPER_ROLE_ID: 'role-capper',
    DISCORD_VIP_ROLE_ID: 'role-vip',
    DISCORD_VIP_PLUS_ROLE_ID: 'role-vip-plus',
    DISCORD_TRIAL_ROLE_ID: 'role-trial',
    DISCORD_CAPPER_CHANNEL_ID: 'channel-capper',
    DISCORD_OPERATOR_ROLE_ID: 'role-operator',
    UNIT_TALK_API_URL: 'http://localhost:4000',
    ...overrides,
  } as AppEnv;
}

function makeRegistryEnv(
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    NODE_ENV: 'test',
    UNIT_TALK_APP_ENV: 'local',
    UNIT_TALK_ACTIVE_WORKSPACE: 'C:\\dev\\unit-talk-v2',
    UNIT_TALK_LEGACY_WORKSPACE: 'C:\\dev\\unit-talk-production',
    LINEAR_TEAM_KEY: 'UTV2',
    LINEAR_TEAM_NAME: 'unit-talk-v2',
    NOTION_WORKSPACE_NAME: 'unit-talk-v2',
    SLACK_WORKSPACE_NAME: 'unit-talk-v2',
    DISCORD_BOT_TOKEN: 'test-token',
    DISCORD_CLIENT_ID: 'test-client-id',
    DISCORD_GUILD_ID: '1284478946171293736',
    DISCORD_CAPPER_ROLE_ID: 'role-capper',
    DISCORD_VIP_ROLE_ID: 'role-vip',
    DISCORD_VIP_PLUS_ROLE_ID: 'role-vip-plus',
    DISCORD_TRIAL_ROLE_ID: 'role-trial',
    DISCORD_CAPPER_CHANNEL_ID: 'channel-capper',
    DISCORD_OPERATOR_ROLE_ID: 'role-operator',
    UNIT_TALK_API_URL: 'http://localhost:4000',
    ...overrides,
  };
}

function withEnvVars<T>(
  values: Record<string, string>,
  callback: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }

  return callback().finally(() => {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
}

function makeCommandOptions(
  values: Record<string, string | number | undefined>,
) {
  return {
    getString(name: string, required?: boolean) {
      const value = values[name];
      if (value == null) {
        if (required) throw new Error(`${name} missing`);
        return null;
      }

      return typeof value === 'string' ? value : String(value);
    },
    getInteger(name: string, required?: boolean) {
      const value = values[name];
      if (value == null) {
        if (required) throw new Error(`${name} missing`);
        return null;
      }

      return Number(value);
    },
    getNumber(name: string, required?: boolean) {
      const value = values[name];
      if (value == null) {
        if (required) throw new Error(`${name} missing`);
        return null;
      }

      return Number(value);
    },
  };
}

function makePickInteraction(
  values: Record<string, string | number | undefined>,
) {
  const edited: string[] = [];
  const editedPayloads: Array<{ content?: string; embeds?: unknown[] }> = [];
  const interaction = {
    options: makeCommandOptions(values),
    user: {
      username: 'griff843',
      globalName: 'Griff',
    },
    member: {
      displayName: 'Griff Display',
    },
    editReply: async (payload: { content?: string; embeds?: unknown[] }) => {
      edited.push(payload.content ?? '');
      editedPayloads.push(payload);
    },
  };

  return {
    interaction: interaction as unknown as ChatInputCommandInteraction,
    edited,
    editedPayloads,
  };
}

interface MockRoles {
  heldRoles: string[];
}

function makeMockInteraction(
  opts: {
    commandName?: string;
    roles?: MockRoles | null;
    isChatInputCommand?: boolean;
    guildId?: string | null;
  } = {},
): {
  interaction: Interaction;
  replies: string[];
  deferred: boolean;
  deferredOptions: unknown[];
  edited: string[];
  deferOrder: number;
  executeOrder: number;
  callOrder: number[];
} {
  const replies: string[] = [];
  const edited: string[] = [];
  const deferredOptions: unknown[] = [];
  let deferred = false;
  let deferOrder = -1;
  let executeOrder = -1;
  let step = 0;

  const callOrder: number[] = [];

  const mock = {
    commandName: opts.commandName ?? 'test-cmd',
    isChatInputCommand: () => opts.isChatInputCommand ?? true,
    guildId: opts.guildId === undefined ? 'guild-1' : opts.guildId,
    member:
      opts.roles === null
        ? null
        : {
            roles: {
              cache: {
                has: (id: string) => (opts.roles?.heldRoles ?? []).includes(id),
              },
            },
          },
    reply: async (options: {
      content?: string;
      embeds?: Array<{ description?: string }>;
    }) => {
      replies.push(options.content ?? options.embeds?.[0]?.description ?? '');
    },
    deferReply: async (opts: unknown) => {
      deferred = true;
      deferredOptions.push(opts);
      deferOrder = step++;
      callOrder.push(deferOrder);
    },
    editReply: async (options: {
      content?: string;
      embeds?: Array<{ toJSON(): { description?: string } }>;
    }) => {
      edited.push(
        options.content || options.embeds?.[0]?.toJSON().description || '',
      );
    },
  };

  return {
    interaction: mock as unknown as Interaction,
    replies,
    edited,
    deferredOptions,
    get deferred() {
      return deferred;
    },
    get deferOrder() {
      return deferOrder;
    },
    get executeOrder() {
      return executeOrder;
    },
    callOrder,
    _setExecuteOrder: (o: number) => {
      executeOrder = o;
      step = o;
    },
  } as unknown as {
    interaction: Interaction;
    replies: string[];
    deferred: boolean;
    deferredOptions: unknown[];
    edited: string[];
    deferOrder: number;
    executeOrder: number;
    callOrder: number[];
  };
}

function makeRegistry(commands: CommandHandler[]): CommandRegistry {
  const registry = new Map<string, CommandHandler>();
  for (const cmd of commands) {
    registry.set(cmd.data.name, cmd);
  }
  return registry;
}

function makeMember(
  heldRoles: string[] = [],
  id = 'user-123',
): Pick<GuildMember, 'id' | 'roles'> {
  return {
    id,
    roles: {
      cache: {
        has: (roleId: string) => heldRoles.includes(roleId),
      },
    },
  } as unknown as Pick<GuildMember, 'id' | 'roles'>;
}

function makeStatsResponse(): CapperStatsResponse {
  return {
    scope: 'capper',
    capper: 'Griff',
    window: 30,
    sport: 'NBA',
    picks: 19,
    wins: 12,
    losses: 6,
    pushes: 1,
    winRate: 12 / 18,
    roiPct: 33.3,
    avgClvPct: 2.1,
    beatsLine: 0.71,
    picksWithClv: 14,
    lastFive: ['W', 'W', 'L', 'W', 'W'],
  };
}

function makeLeaderboardResponse(): LeaderboardResponse {
  return {
    window: 30,
    sport: 'NBA',
    minPicks: 3,
    observedAt: '2026-03-27T12:00:00.000Z',
    entries: [
      {
        rank: 1,
        capper: 'Griff',
        picks: 5,
        wins: 4,
        losses: 1,
        pushes: 0,
        winRate: 0.8,
        roiPct: 60,
        avgClvPct: 2.4,
        streak: 5,
      },
      {
        rank: 2,
        capper: 'Casey',
        picks: 4,
        wins: 2,
        losses: 2,
        pushes: 0,
        winRate: 0.5,
        roiPct: 0,
        avgClvPct: 0.4,
        streak: -2,
      },
    ],
  };
}

function makeRecapResponse() {
  return {
    submittedBy: 'Griff Display',
    picks: [
      {
        market: 'NBA points',
        selection: 'Over 24.5',
        result: 'win' as const,
        profitLossUnits: 1,
        clvPercent: 3.8,
        stakeUnits: 1.5,
        settledAt: '2026-03-27T12:00:00.000Z',
      },
      {
        market: 'NBA assists',
        selection: 'Over 8.5',
        result: 'loss' as const,
        profitLossUnits: -1,
        clvPercent: null,
        stakeUnits: null,
        settledAt: '2026-03-26T12:00:00.000Z',
      },
    ],
  };
}

function makeQueriedPick(overrides: Partial<QueriedPick> = {}): QueriedPick {
  return {
    id: overrides.id ?? 'pick-1',
    market: overrides.market ?? 'NBA - Moneyline',
    selection: overrides.selection ?? 'Knicks',
    odds: overrides.odds ?? -110,
    stake_units: overrides.stake_units ?? 1,
    status: overrides.status ?? 'validated',
    source: overrides.source ?? 'discord-bot',
    created_at: overrides.created_at ?? '2026-03-28T12:00:00.000Z',
    promotion_status: overrides.promotion_status ?? 'not_eligible',
    promotion_target: overrides.promotion_target ?? null,
    metadata: overrides.metadata ?? { submittedBy: 'griff843' },
  };
}

function makeRecentSettlement(
  overrides: Partial<RecentSettlement> = {},
): RecentSettlement {
  return {
    id: overrides.id ?? 'settlement-1',
    pick_id: overrides.pick_id ?? 'pick-1',
    status: overrides.status ?? 'settled',
    result: overrides.result ?? 'win',
    settled_at: overrides.settled_at ?? '2026-03-28T14:00:00.000Z',
    created_at: overrides.created_at ?? '2026-03-28T14:00:00.000Z',
    payload: overrides.payload ?? {},
  };
}

// ---------------------------------------------------------------------------
// parseBotConfig tests
// ---------------------------------------------------------------------------

test('parseBotConfig returns BotConfig when all required vars are present', () => {
  const env = makeMinimalEnv();
  const config = parseBotConfig(env);

  assert.equal(config.token, 'test-token');
  assert.equal(config.clientId, 'test-client-id');
  assert.equal(config.guildId, '1284478946171293736');
  assert.equal(config.capperRoleId, 'role-capper');
  assert.equal(config.vipRoleId, 'role-vip');
  assert.equal(config.vipPlusRoleId, 'role-vip-plus');
  assert.equal(config.trialRoleId, 'role-trial');
  assert.equal(config.capperChannelId, 'channel-capper');
  assert.equal(config.operatorRoleId, 'role-operator');
  assert.equal(config.apiUrl, 'http://localhost:4000');
  assert.equal(config.appEnv, 'local');
});

test('parseQaBotConfig maps DISCORD_QA_* env and sandbox role/channel ids into BotConfig', () => {
  const env = makeMinimalEnv({
    DISCORD_QA_BOT_TOKEN: 'qa-token',
    DISCORD_QA_CLIENT_ID: 'qa-client-id',
    DISCORD_QA_GUILD_ID: '1195598141026742343',
    UNIT_TALK_QA_API_URL: 'http://localhost:4001',
  });

  const config = parseQaBotConfig(env, {
    guildId: '1195598141026742343',
    roles: {
      operator: 'qa-operator-role',
      capper: 'qa-capper-role',
      vip: 'qa-vip-role',
      vipPlus: 'qa-vip-plus-role',
    },
    channels: {
      qaAccessCheck: 'qa-access-channel',
      qaPickDelivery: 'qa-pick-delivery-channel',
    },
  });

  assert.equal(config.token, 'qa-token');
  assert.equal(config.clientId, 'qa-client-id');
  assert.equal(config.guildId, '1195598141026742343');
  assert.equal(config.capperRoleId, 'qa-capper-role');
  assert.equal(config.vipRoleId, 'qa-vip-role');
  assert.equal(config.vipPlusRoleId, 'qa-vip-plus-role');
  assert.equal(config.trialRoleId, null);
  assert.equal(config.capperChannelId, 'qa-access-channel');
  assert.equal(config.operatorRoleId, 'qa-operator-role');
  assert.equal(config.apiUrl, 'http://localhost:4001');
});

test('loadCommandRegistry also loads live, today, my-picks, and results commands', async () => {
  await withEnvVars(
    makeRegistryEnv({
      DISCORD_CLIENT_ID: '123',
      DISCORD_GUILD_ID: 'g123',
      DISCORD_CAPPER_ROLE_ID: 'r123',
    }),
    async () => {
      const registry = await loadCommandRegistry();
      for (const commandName of ['live', 'today', 'my-picks', 'results']) {
        assert.ok(
          registry.get(commandName),
          `${commandName} command not found in registry`,
        );
      }
    },
  );
});

test('createApiClient.getPicksByStatus calls GET /api/picks with status and limit params', async () => {
  let capturedUrl = '';
  const mockFetch: typeof fetch = async (input) => {
    capturedUrl = String(input);
    return new Response(JSON.stringify({ picks: [], count: 0 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const client = createApiClient('http://localhost:4000', undefined, mockFetch);
  const result = await client.getPicksByStatus?.(['validated', 'queued'], 25);

  assert.equal(
    capturedUrl,
    'http://localhost:4000/api/picks?status=validated%2Cqueued&limit=25',
  );
  assert.equal(result?.count, 0);
});

test('createApiClient.getRecentSettlements calls GET /api/settlements/recent with limit param', async () => {
  let capturedUrl = '';
  const mockFetch: typeof fetch = async (input) => {
    capturedUrl = String(input);
    return new Response(JSON.stringify({ settlements: [], count: 0 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const client = createApiClient('http://localhost:4000', undefined, mockFetch);
  const result = await client.getRecentSettlements?.(15);

  assert.equal(
    capturedUrl,
    'http://localhost:4000/api/settlements/recent?limit=15',
  );
  assert.equal(result?.count, 0);
});

test('/live command reads only posted picks from the member-safe route', async () => {
  type Payload = {
    content?: string;
    embeds?: Array<{ toJSON(): Record<string, unknown> }>;
  };
  let requestedPath = '';
  const apiClient: ApiClient = {
    get: async <T>(path: string) => {
      requestedPath = path;
      return {
        count: 1,
        picks: [
          makeQueriedPick({
            id: 'pick-1',
            status: 'posted',
            selection: 'Knicks ML',
          }),
        ],
      } as T;
    },
    post: async <T>() => ({}) as T,
    getPicksByStatus: async () =>
      assert.fail('raw picks route must not be called'),
  };
  const command = createLiveCommand(apiClient, ['role-vip']);
  let payload: Payload | null = null;

  await command.execute({
    editReply: async (next: Payload) => {
      payload = next;
    },
  } as never);

  assert.ok(payload);
  const settledPayload = payload as Payload;
  const embed = settledPayload.embeds?.[0]?.toJSON() as {
    title?: string;
    description?: string;
  };
  assert.equal(embed.title, 'Live Board');
  assert.match(embed.description ?? '', /\[POSTED\].*Knicks ML/);
  assert.equal(requestedPath, '/api/member/picks?status=posted&limit=50');
});

test('/today reads posted and settled picks from the member-safe route', async () => {
  let requestedPath = '';
  const apiClient: ApiClient = {
    get: async <T>(path: string) => {
      requestedPath = path;
      return { picks: [], count: 0 } as T;
    },
    post: async <T>() => ({}) as T,
    getPicksByStatus: async () =>
      assert.fail('raw picks route must not be called'),
  };
  const command = createTodayCommand(apiClient, ['role-vip']);
  await command.execute({ editReply: async () => {} } as never);
  assert.equal(
    requestedPath,
    '/api/member/picks?status=posted,settled&limit=200',
  );
});

test('buildLiveEmbeds paginates after 10 picks', () => {
  const embeds = buildLiveEmbeds(
    Array.from({ length: 11 }, (_, index) =>
      makeQueriedPick({ id: `pick-${index}`, selection: `Pick ${index}` }),
    ),
  );

  assert.equal(embeds.length, 2);
  assert.equal(embeds[0]?.toJSON().title, 'Live Board - Page 1/2');
  assert.equal(embeds[1]?.toJSON().title, 'Live Board - Page 2/2');
});

test('filterTodayPicks keeps only picks created on the same UTC date', () => {
  const picks = [
    makeQueriedPick({
      id: 'pick-today',
      created_at: '2026-03-28T01:00:00.000Z',
    }),
    makeQueriedPick({
      id: 'pick-yesterday',
      created_at: '2026-03-27T23:59:00.000Z',
    }),
  ];

  const filtered = filterTodayPicks(
    picks,
    new Date('2026-03-28T13:00:00.000Z'),
  );

  assert.deepEqual(
    filtered.map((pick) => pick.id),
    ['pick-today'],
  );
});

test('buildTodayEmbeds paginates after 10 picks', () => {
  const embeds = buildTodayEmbeds(
    Array.from({ length: 12 }, (_, index) =>
      makeQueriedPick({ id: `today-${index}`, selection: `Today ${index}` }),
    ),
  );

  assert.equal(embeds.length, 2);
});

test('/my-picks ignores mutable Discord names and makes zero protected reads', async () => {
  type Payload = { content?: string; embeds?: unknown[] };
  let apiCalls = 0;
  const apiClient: ApiClient = {
    get: async <T>() => {
      apiCalls += 1;
      return { picks: [], count: 0 } as T;
    },
    post: async <T>() => ({}) as T,
    getPicksByStatus: async () => {
      apiCalls += 1;
      return { picks: [], count: 0 };
    },
  };
  const command = createMyPicksCommand(apiClient, ['role-vip']);
  let payload: Payload | null = null;

  await command.execute({
    user: { username: 'griff843', globalName: 'Griff' },
    member: { displayName: 'Griff Display' },
    editReply: async (next: Payload) => {
      payload = next;
    },
  } as never);

  assert.ok(payload);
  assert.match(JSON.stringify(payload), /canonical member identity/);
  assert.equal((payload as Payload).embeds?.length, 1);
  assert.equal(apiCalls, 0);
});

test('buildMyPicksEmbeds paginates after 10 picks', () => {
  const embeds = buildMyPicksEmbeds(
    Array.from({ length: 13 }, (_, index) =>
      makeQueriedPick({ id: `mine-${index}`, selection: `Mine ${index}` }),
    ),
  );

  assert.equal(embeds.length, 2);
});

test('/results command joins recent settlements to settled picks and shows P/L', async () => {
  type Payload = {
    content?: string;
    embeds?: Array<{ toJSON(): Record<string, unknown> }>;
  };
  const apiClient: ApiClient = {
    get: async <T>() => ({ settlements: [], count: 0 }) as T,
    post: async <T>() => ({}) as T,
    getRecentSettlements: async () => ({
      count: 1,
      settlements: [
        makeRecentSettlement({ pick_id: 'pick-win', result: 'win' }),
      ],
    }),
    getPicksByStatus: async () => ({
      count: 1,
      picks: [
        makeQueriedPick({
          id: 'pick-win',
          selection: 'Knicks ML',
          market: 'NBA - Moneyline',
          odds: 150,
          stake_units: 1,
          status: 'settled',
        }),
      ],
    }),
  };
  const command = createResultsCommand(apiClient);
  let payload: Payload | null = null;

  await command.execute({
    editReply: async (next: Payload) => {
      payload = next;
    },
  } as never);

  assert.ok(payload);
  const settledPayload = payload as Payload;
  const embed = settledPayload.embeds?.[0]?.toJSON() as {
    title?: string;
    description?: string;
  };
  assert.equal(embed.title, 'Recent Results');
  assert.match(embed.description ?? '', /^✅ `\+1\.50u` \*\*Knicks ML\*\*/);
});

test('/results leads with a mark and the units, and never shows an internal market name', () => {
  const picks = [
    makeQueriedPick({ id: 'prop', selection: 'Devin Booker Points O 29.5', market: 'player_points_ou', odds: -105, stake_units: 4 }),
    makeQueriedPick({ id: 'side', selection: 'Heat', market: 'moneyline', odds: -425, stake_units: 3 }),
    makeQueriedPick({ id: 'total', selection: 'O 217.5', market: 'game_total_ou', odds: -110, stake_units: 1 }),
  ];
  const text = buildResultsEmbeds(
    [
      makeRecentSettlement({ id: 's1', pick_id: 'prop', result: 'win' }),
      makeRecentSettlement({ id: 's2', pick_id: 'side', result: 'loss' }),
      makeRecentSettlement({ id: 's3', pick_id: 'total', result: 'push' }),
      { ...makeRecentSettlement({ id: 's4', pick_id: 'side', status: 'manual_review' }), result: null },
      // A parlay with a void leg is paid at its settled price, not the ticket's.
      makeRecentSettlement({ id: 's5', pick_id: 'side', payload: { settledOdds: 200 } }),
    ],
    picks,
  )[0]!.toJSON().description;
  assert.equal(
    text,
    [
      '✅ `+3.81u` **Devin Booker Points O 29.5**',
      '❌ `-3.00u` **Heat** · moneyline',
      '➖ PUSH `0.00u` **O 217.5** · game total',
      '⏳ MANUAL REVIEW **Heat** · moneyline',
      '✅ `+6.00u` **Heat** · moneyline',
    ].join('\n'),
  );
});

test('/results keeps the stat of a prop whose selection leaves it out', () => {
  const text = buildResultsEmbeds(
    ['a', 'b', 'c', 'd'].map((id) => makeRecentSettlement({ id: `s-${id}`, pick_id: id })),
    [
      makeQueriedPick({ id: 'a', selection: 'over', market: 'player_points_ou', odds: -110, stake_units: 1 }),
      makeQueriedPick({ id: 'b', selection: 'Under 7.5', market: 'assists-all-game-ou', odds: -110, stake_units: 1 }),
      makeQueriedPick({ id: 'd', selection: 'Aaron Judge Over 0.5', market: 'player_batting_home_runs_ou', odds: -110, stake_units: 1 }),
      makeQueriedPick({ id: 'c', selection: 'Oso Ighodaro Points O 7.5', market: 'player_points_ou', odds: -110, stake_units: 1 }),
    ],
  )[0]!.toJSON().description;
  assert.equal(
    text,
    [
      '✅ `+0.91u` **over** · points',
      '✅ `+0.91u` **Under 7.5** · assists',
      '✅ `+0.91u` **Oso Ighodaro Points O 7.5**',
      '✅ `+0.91u` **Aaron Judge Over 0.5** · batting home runs',
    ].join('\n'),
  );
});

test('buildResultsEmbeds paginates after 10 settlements', () => {
  const picks = Array.from({ length: 11 }, (_, index) =>
    makeQueriedPick({ id: `pick-${index}`, selection: `Selection ${index}` }),
  );
  const settlements = Array.from({ length: 11 }, (_, index) =>
    makeRecentSettlement({
      id: `settlement-${index}`,
      pick_id: `pick-${index}`,
    }),
  );

  const embeds = buildResultsEmbeds(settlements, picks);

  assert.equal(embeds.length, 2);
});

test('parseBotConfig throws when DISCORD_BOT_TOKEN is missing', () => {
  const env = makeMinimalEnv({ DISCORD_BOT_TOKEN: undefined });
  assert.throws(
    () => parseBotConfig(env),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('DISCORD_BOT_TOKEN'), err.message);
      return true;
    },
  );
});

test('parseBotConfig throws when DISCORD_CLIENT_ID is missing', () => {
  const env = makeMinimalEnv({ DISCORD_CLIENT_ID: undefined });
  assert.throws(
    () => parseBotConfig(env),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('DISCORD_CLIENT_ID'), err.message);
      return true;
    },
  );
});

test('parseBotConfig throws when UNIT_TALK_API_URL is missing', () => {
  const env = makeMinimalEnv({ UNIT_TALK_API_URL: undefined });
  assert.throws(
    () => parseBotConfig(env),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('UNIT_TALK_API_URL'), err.message);
      return true;
    },
  );
});

test('parseBotConfig throws when DISCORD_CAPPER_ROLE_ID is missing', () => {
  const env = makeMinimalEnv({ DISCORD_CAPPER_ROLE_ID: undefined });
  assert.throws(
    () => parseBotConfig(env),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('DISCORD_CAPPER_ROLE_ID'), err.message);
      return true;
    },
  );
});

test('parseBotConfig throws when DISCORD_VIP_ROLE_ID is missing', () => {
  const env = makeMinimalEnv({ DISCORD_VIP_ROLE_ID: undefined });
  assert.throws(
    () => parseBotConfig(env),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('DISCORD_VIP_ROLE_ID'), err.message);
      return true;
    },
  );
});

test('parseBotConfig throws when DISCORD_VIP_PLUS_ROLE_ID is missing', () => {
  const env = makeMinimalEnv({ DISCORD_VIP_PLUS_ROLE_ID: undefined });
  assert.throws(
    () => parseBotConfig(env),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('DISCORD_VIP_PLUS_ROLE_ID'), err.message);
      return true;
    },
  );
});

test('parseBotConfig throws when DISCORD_CAPPER_CHANNEL_ID is missing', () => {
  const env = makeMinimalEnv({ DISCORD_CAPPER_CHANNEL_ID: undefined });
  assert.throws(
    () => parseBotConfig(env),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('DISCORD_CAPPER_CHANNEL_ID'), err.message);
      return true;
    },
  );
});

test('parseBotConfig treats DISCORD_TRIAL_ROLE_ID as optional', () => {
  const env = makeMinimalEnv({ DISCORD_TRIAL_ROLE_ID: undefined });
  const config = parseBotConfig(env);

  assert.equal(config.trialRoleId, null);
});

test('parseBotConfig error message lists all missing vars at once', () => {
  const env = makeMinimalEnv({
    DISCORD_BOT_TOKEN: undefined,
    DISCORD_CLIENT_ID: undefined,
    DISCORD_VIP_ROLE_ID: undefined,
    UNIT_TALK_API_URL: undefined,
  });
  assert.throws(
    () => parseBotConfig(env),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('DISCORD_BOT_TOKEN'), err.message);
      assert.ok(err.message.includes('DISCORD_CLIENT_ID'), err.message);
      assert.ok(err.message.includes('DISCORD_VIP_ROLE_ID'), err.message);
      assert.ok(err.message.includes('UNIT_TALK_API_URL'), err.message);
      return true;
    },
  );
});

test('parseQaBotConfig error message lists missing QA env and sandbox map requirements', () => {
  const env = makeMinimalEnv({
    DISCORD_QA_BOT_TOKEN: undefined,
    DISCORD_QA_CLIENT_ID: undefined,
    DISCORD_QA_GUILD_ID: undefined,
    UNIT_TALK_QA_API_URL: undefined,
  });

  assert.throws(
    () =>
      parseQaBotConfig(env, {
        roles: {
          vipPlus: 'qa-vip-plus-role',
        },
        channels: {},
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('DISCORD_QA_BOT_TOKEN'), err.message);
      assert.ok(err.message.includes('DISCORD_QA_CLIENT_ID'), err.message);
      assert.ok(err.message.includes('DISCORD_QA_GUILD_ID'), err.message);
      assert.ok(err.message.includes('qaMap.roles.capper'), err.message);
      assert.ok(err.message.includes('qaMap.roles.vip'), err.message);
      assert.ok(
        err.message.includes('qaMap.channels.qaAccessCheck|qaBotLog'),
        err.message,
      );
      assert.ok(err.message.includes('UNIT_TALK_QA_API_URL'), err.message);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// tier resolver and trial management command tests
// ---------------------------------------------------------------------------

test('resolveMemberTier returns free when member has no paid roles', () => {
  const context = resolveMemberTier(
    makeMember(),
    parseBotConfig(makeMinimalEnv()),
  );

  assert.equal(context.tier, 'free');
  assert.equal(context.isTrial, false);
  assert.equal(context.isVip, false);
  assert.equal(context.isVipPlus, false);
  assert.equal(context.isCapper, false);
});

test('resolveMemberTier returns trial when member holds the trial role', () => {
  const context = resolveMemberTier(
    makeMember(['role-trial']),
    parseBotConfig(makeMinimalEnv()),
  );

  assert.equal(context.tier, 'trial');
  assert.equal(context.isTrial, true);
});

test('resolveMemberTier returns vip-plus when member holds the highest active tier role', () => {
  const context = resolveMemberTier(
    makeMember(['role-vip', 'role-vip-plus']),
    parseBotConfig(makeMinimalEnv()),
  );

  assert.equal(context.tier, 'vip-plus');
  assert.equal(context.isVip, true);
  assert.equal(context.isVipPlus, true);
});

test('buildTrialStatusEmbed includes capper guidance when the member is also a contributor', () => {
  const embed = buildTrialStatusEmbed({
    discordUserId: 'user-123',
    tier: 'vip',
    isCapper: true,
    isVip: true,
    isVipPlus: false,
    isTrial: false,
    resolvedAt: '2026-03-28T12:00:00.000Z',
  }).toJSON();

  assert.equal(embed.title, 'Your Unit Talk Access - VIP');
  assert.equal(embed.color, 0xc7a34b);
  assert.equal(embed.fields?.[0]?.name, 'Submitting picks');
  assert.equal(
    embed.fields?.[0]?.value,
    'Use the [Unit Talk pick form](https://picks.unit-talk.com/submit).',
  );
  assert.doesNotMatch(String(embed.fields?.[0]?.value), /\/pick\b/);
});

test('/trial-status uses the prepared description for every resolved tier', () => {
  const expected = {
    free: 'Welcome to Unit Talk. Join the conversation in our public channels. For help with your access, open a private ticket in <#1285609124050108436>.',
    trial: 'Your trial includes access to the VIP channels. For help with your trial or access, open a private ticket in <#1285609124050108436>.',
    vip: 'Your access includes the VIP channels. For help finding your way around, visit <#1559933414281322586>.',
    'vip-plus': 'Your access includes the VIP and VIP+ channels. For help finding your way around, visit <#1559933414281322586>.',
    'black-label': 'For help with your access, open a private ticket in <#1285609124050108436>.',
  } as const;

  for (const [tier, description] of Object.entries(expected)) {
    assert.equal(
      buildTrialStatusEmbed(tierContext(tier as keyof typeof expected))
        .toJSON().description,
      description,
      `${tier} description`,
    );
  }
});

test('/trial-status command replies privately with the resolved tier embed', async () => {
  const command = createTrialStatusCommand(parseBotConfig(makeMinimalEnv()));
  const payloads: Array<{
    content?: string;
    embeds?: Array<{ toJSON(): Record<string, unknown> }>;
  }> = [];

  await command.execute({
    member: makeMember(['role-trial']) as unknown as GuildMember,
    editReply: async (payload: {
      content?: string;
      embeds?: Array<{ toJSON(): Record<string, unknown> }>;
    }) => {
      payloads.push(payload);
    },
  } as never);

  assert.equal(command.responseVisibility, 'private');
  assert.equal(payloads.length, 1);
  const embed = payloads[0]?.embeds?.[0]?.toJSON() as {
    title?: string;
    description?: string;
  };
  assert.equal(embed.title, 'Your Unit Talk Access - Trial');
  assert.match(embed.description ?? '', /trial/i);
});

test('buildUpgradeEmbed shows the free-to-paid path', () => {
  const embed = buildUpgradeEmbed({
    discordUserId: 'user-123',
    tier: 'free',
    isCapper: false,
    isVip: false,
    isVipPlus: false,
    isTrial: false,
    resolvedAt: '2026-03-28T12:00:00.000Z',
  }).toJSON();

  assert.equal(embed.title, 'Upgrade');
  assert.match(String(embed.description ?? ''), /VIP provides active official/);
  assert.match(String(embed.description ?? ''), /available to all members/);
});

test('/upgrade command short-circuits when the member is already vip-plus', async () => {
  const command = createUpgradeCommand(parseBotConfig(makeMinimalEnv()));
  const payloads: Array<{ content?: string; embeds?: unknown[] }> = [];

  await command.execute({
    member: makeMember(['role-vip-plus']) as unknown as GuildMember,
    editReply: async (payload: { content?: string; embeds?: unknown[] }) => {
      payloads.push(payload);
    },
  } as never);

  assert.equal(command.responseVisibility, 'private');
  assert.equal(payloads.length, 1);
  assert.match(JSON.stringify(payloads[0]), /highest active tier/);
  assert.equal(payloads[0]?.embeds?.length, 1);
});

// ---------------------------------------------------------------------------
// checkRoles tests
// ---------------------------------------------------------------------------

test('checkRoles returns true when member holds one of the required roles', () => {
  const interaction = {
    guildId: 'guild-1',
    member: { roles: { cache: { has: (id: string) => id === 'role-capper' } } },
  } as unknown as ChatInputCommandInteraction;

  assert.equal(checkRoles(interaction, ['role-capper', 'role-operator']), true);
});

test('checkRoles returns false when member holds none of the required roles', () => {
  const interaction = {
    guildId: 'guild-1',
    member: { roles: { cache: { has: () => false } } },
  } as unknown as ChatInputCommandInteraction;

  assert.equal(checkRoles(interaction, ['role-admin']), false);
});

test('checkRoles fails closed when requiredRoles is empty', () => {
  const interaction = {
    guildId: 'guild-1',
    member: { roles: { cache: { has: () => false } } },
  } as unknown as ChatInputCommandInteraction;

  assert.equal(checkRoles(interaction, []), false);
});

test('checkRoles returns false when member is null', () => {
  const interaction = {
    guildId: 'guild-1',
    member: null,
  } as unknown as ChatInputCommandInteraction;

  assert.equal(checkRoles(interaction, ['role-x']), false);
});

test('checkRoles returns false when member lacks roles.cache', () => {
  // APIInteractionGuildMember shape - roles is a string array, no .cache
  const interaction = {
    guildId: 'guild-1',
    member: { roles: ['role-a', 'role-b'] },
  } as unknown as ChatInputCommandInteraction;

  assert.equal(checkRoles(interaction, ['role-a']), false);
});

test('checkRoles fails closed in a DM or malformed guild context', () => {
  const roles = { cache: { has: () => true } };
  assert.equal(
    checkRoles({ guildId: null, member: { roles } } as never, ['role-vip']),
    false,
  );
  assert.equal(checkRoles({ member: { roles } } as never, ['role-vip']), false);
  assert.equal(
    checkRoles(
      {
        guildId: 'guild-1',
        member: { roles: { cache: { has: true } } },
      } as never,
      ['role-vip'],
    ),
    false,
  );
});

// ---------------------------------------------------------------------------
// Active-pick tier gate (MEMBERSHIP_PRODUCT_CONTRACT.md §3.3)
// ---------------------------------------------------------------------------

const ACTIVE_PICK_ROLE_CONFIG = {
  trialRoleId: 'role-trial',
  vipRoleId: 'role-vip',
  vipPlusRoleId: 'role-vip-plus',
  capperRoleId: 'role-capper',
  operatorRoleId: 'role-operator',
};

test('requireActivePickRoles returns Trial, VIP, VIP+, Capper and Operator', () => {
  assert.deepEqual(requireActivePickRoles(ACTIVE_PICK_ROLE_CONFIG), [
    'role-trial',
    'role-vip',
    'role-vip-plus',
    'role-capper',
    'role-operator',
  ]);
});

test('requireActivePickRoles omits an unconfigured Trial or Operator role', () => {
  assert.deepEqual(
    requireActivePickRoles({
      ...ACTIVE_PICK_ROLE_CONFIG,
      trialRoleId: null,
      operatorRoleId: undefined,
    }),
    ['role-vip', 'role-vip-plus', 'role-capper'],
  );
});

test('requireActivePickRoles never returns an empty (unrestricted) role list', () => {
  const roles = requireActivePickRoles({
    trialRoleId: null,
    vipRoleId: '',
    vipPlusRoleId: '',
    capperRoleId: '',
    operatorRoleId: undefined,
  });
  assert.ok(
    roles.length > 0,
    'an empty list would disable the router role guard',
  );
  assert.deepEqual(roles, ['__member_access_role_config_invalid__']);
});

test('member access role helpers fail closed on blank or overlapping role configuration', () => {
  assert.deepEqual(
    requireActivePickRoles({ ...ACTIVE_PICK_ROLE_CONFIG, trialRoleId: '' }),
    ['__member_access_role_config_invalid__'],
  );
  assert.deepEqual(
    requireVipPlusRoles({
      ...ACTIVE_PICK_ROLE_CONFIG,
      vipPlusRoleId: 'role-vip',
    }),
    ['__member_access_role_config_invalid__'],
  );
});

test('requireVipPlusRoles admits only VIP+, Capper and Operator', () => {
  assert.deepEqual(requireVipPlusRoles(ACTIVE_PICK_ROLE_CONFIG), [
    'role-vip-plus',
    'role-capper',
    'role-operator',
  ]);
});

for (const [name, create] of [
  ['live', createLiveCommand],
  ['today', createTodayCommand],
] as const) {
  test(`/${name} refuses a member without a paid, trial, capper or operator role and never reads picks`, async () => {
    let apiCalls = 0;
    const apiClient: ApiClient = {
      get: async <T>() => {
        apiCalls += 1;
        return { picks: [], count: 0 } as T;
      },
      post: async <T>() => ({}) as T,
      getPicksByStatus: async () => {
        apiCalls += 1;
        return { picks: [], count: 0 };
      },
    };
    const command = create(
      apiClient,
      requireActivePickRoles(ACTIVE_PICK_ROLE_CONFIG),
    );
    const handler = createInteractionHandler(makeRegistry([command]));
    const mock = makeMockInteraction({
      commandName: name,
      roles: { heldRoles: ['role-free'] },
    });

    await handler(mock.interaction);

    assert.equal(mock.replies[0], "You don't have access to this command.");
    assert.equal(mock.deferred, false);
    assert.equal(apiCalls, 0, 'a refused member must not trigger a picks read');
  });

  test(`/${name} admits a VIP member`, async () => {
    let apiCalls = 0;
    const apiClient: ApiClient = {
      get: async <T>() => {
        apiCalls += 1;
        return { picks: [], count: 0 } as T;
      },
      post: async <T>() => ({}) as T,
      getPicksByStatus: async () => {
        apiCalls += 1;
        return { picks: [], count: 0 };
      },
    };
    const command = create(
      apiClient,
      requireActivePickRoles(ACTIVE_PICK_ROLE_CONFIG),
    );
    const handler = createInteractionHandler(makeRegistry([command]));
    const mock = makeMockInteraction({
      commandName: name,
      roles: { heldRoles: ['role-vip'] },
    });

    await handler(mock.interaction);

    assert.equal(mock.deferred, true);
    assert.equal(apiCalls, 1);
  });
}

test('Trial, VIP, VIP+, Capper and Operator personas can read the member-safe pick commands', async () => {
  for (const role of [
    'role-trial',
    'role-vip',
    'role-vip-plus',
    'role-capper',
    'role-operator',
  ]) {
    for (const [name, create] of [
      ['live', createLiveCommand],
      ['today', createTodayCommand],
    ] as const) {
      let apiCalls = 0;
      const apiClient: ApiClient = {
        get: async <T>() => {
          apiCalls += 1;
          return { picks: [], count: 0 } as T;
        },
        post: async <T>() => ({}) as T,
      };
      const handler = createInteractionHandler(
        makeRegistry([
          create(apiClient, requireActivePickRoles(ACTIVE_PICK_ROLE_CONFIG)),
        ]),
      );
      const mock = makeMockInteraction({
        commandName: name,
        roles: { heldRoles: [role] },
      });

      await handler(mock.interaction);

      assert.equal(
        mock.deferred,
        true,
        `${role} should pass /${name} authorization`,
      );
      assert.equal(
        apiCalls,
        1,
        `${role} should make one member-safe /${name} read`,
      );
    }
  }
});

test('/heat-signal enforces VIP+ authorization while inactive capability makes zero requests', async () => {
  const requiredRoles = requireVipPlusRoles(ACTIVE_PICK_ROLE_CONFIG);
  for (const role of ['role-free', 'role-trial', 'role-vip']) {
    let apiCalls = 0;
    const apiClient: ApiClient = {
      get: async <T>() => {
        apiCalls += 1;
        return {} as T;
      },
      post: async <T>() => ({}) as T,
    };
    const handler = createInteractionHandler(
      makeRegistry([createHeatSignalCommand(apiClient, requiredRoles)]),
    );
    const mock = makeMockInteraction({
      commandName: 'heat-signal',
      roles: { heldRoles: [role] },
    });
    await handler(mock.interaction);
    assert.equal(mock.deferred, false, `${role} must be denied`);
    assert.equal(apiCalls, 0);
  }

  for (const role of ['role-vip-plus', 'role-capper', 'role-operator']) {
    let apiCalls = 0;
    const apiClient: ApiClient = {
      get: async <T>() => {
        apiCalls += 1;
        return {} as T;
      },
      post: async <T>() => ({}) as T,
    };
    const handler = createInteractionHandler(
      makeRegistry([createHeatSignalCommand(apiClient, requiredRoles)]),
    );
    const mock = makeMockInteraction({
      commandName: 'heat-signal',
      roles: { heldRoles: [role] },
    });
    await handler(mock.interaction);
    assert.equal(
      mock.deferred,
      true,
      `${role} should pass staff/VIP+ authorization`,
    );
    assert.equal(
      apiCalls,
      0,
      'authorization must not activate dormant intelligence',
    );
    assert.match(mock.edited[0] ?? '', /not live yet/);
  }
});

test('/my-picks gates paid readers but remains unavailable without canonical identity or API reads', async () => {
  const requiredRoles = requireActivePickRoles(ACTIVE_PICK_ROLE_CONFIG);
  let apiCalls = 0;
  const apiClient: ApiClient = {
    get: async <T>() => {
      apiCalls += 1;
      return {} as T;
    },
    post: async <T>() => ({}) as T,
  };
  const command = createMyPicksCommand(apiClient, requiredRoles);

  const free = makeMockInteraction({
    commandName: 'my-picks',
    roles: { heldRoles: ['role-free'] },
  });
  await createInteractionHandler(makeRegistry([command]))(free.interaction);
  assert.equal(free.deferred, false);

  for (const role of [
    'role-trial',
    'role-vip',
    'role-vip-plus',
    'role-capper',
    'role-operator',
  ]) {
    const admitted = makeMockInteraction({
      commandName: 'my-picks',
      roles: { heldRoles: [role] },
    });
    await createInteractionHandler(makeRegistry([command]))(
      admitted.interaction,
    );
    assert.equal(
      admitted.deferred,
      true,
      `${role} should pass the paid-read gate`,
    );
    assert.match(admitted.edited[0] ?? '', /canonical member identity/);
  }
  assert.equal(apiCalls, 0);
});

test('loadCommandRegistry gates /live and /today to the active-pick roles from config', async () => {
  await withEnvVars(makeRegistryEnv(), async () => {
    const registry = await loadCommandRegistry();
    const expected = [
      'role-trial',
      'role-vip',
      'role-vip-plus',
      'role-capper',
      'role-operator',
    ];
    assert.deepEqual(registry.get('live')?.requiredRoles, expected);
    assert.deepEqual(registry.get('today')?.requiredRoles, expected);
    assert.deepEqual(registry.get('my-picks')?.requiredRoles, expected);
    assert.deepEqual(registry.get('heat-signal')?.requiredRoles, [
      'role-vip-plus',
      'role-capper',
      'role-operator',
    ]);
    assert.equal(
      registry.get('results')?.requiredRoles,
      undefined,
      '/results stays open to every member',
    );
  });
});

// ---------------------------------------------------------------------------
// loadCommandRegistry tests
// ---------------------------------------------------------------------------

test('loadCommandRegistry loads the pick command from the commands directory', async () => {
  await withEnvVars(makeRegistryEnv(), async () => {
    const registry = await loadCommandRegistry();
    assert.equal(registry.has('pick'), true);
    assert.ok(registry.get('pick'));
  });
});

test('loadCommandRegistry also loads the stats command from the commands directory', async () => {
  await withEnvVars(makeRegistryEnv(), async () => {
    const registry = await loadCommandRegistry();
    const command = registry.get('stats');
    assert.ok(command);
    assert.equal(command?.data.name, 'stats');
    assert.equal(command?.data.toJSON().options?.length, 3);
  });
});

test('loadCommandRegistry also loads the leaderboard command from the commands directory', async () => {
  await withEnvVars(makeRegistryEnv(), async () => {
    const registry = await loadCommandRegistry();
    const command = registry.get('leaderboard');
    assert.ok(command);
    assert.equal(command?.data.name, 'leaderboard');
    assert.equal(command?.requiredRoles, undefined);
    assert.equal(command?.responseVisibility, 'public');
    assert.equal(command?.data.toJSON().options?.length, 3);
  });
});

test('loadCommandRegistry also loads the recap command from the commands directory', async () => {
  await withEnvVars(makeRegistryEnv(), async () => {
    const registry = await loadCommandRegistry();
    const command = registry.get('recap');
    assert.ok(command);
    assert.equal(command?.data.name, 'recap');
    assert.equal(command?.responseVisibility, 'private');
    assert.equal(command?.data.toJSON().options?.length, 1);
  });
});

test('/stats embed omits CLV fields when picksWithClv is zero', () => {
  const embed = buildStatsEmbed({
    ...makeStatsResponse(),
    picksWithClv: 0,
    avgClvPct: null,
    beatsLine: null,
  }).toJSON();

  assert.equal(
    embed.fields?.some((field) => field.name === 'Avg CLV%'),
    false,
  );
  assert.equal(
    embed.fields?.some((field) => field.name === 'Beats Line'),
    false,
  );
});

test('/stats command calls the operator endpoint with the requested filters', async () => {
  let requestedPath = '';
  const apiClient: ApiClient = {
    async get<T>(path: string) {
      requestedPath = path;
      return { ok: true, data: makeStatsResponse() } as T;
    },
    async post<T>() {
      return {} as T;
    },
  };

  const command = createStatsCommand(apiClient);
  const edited: Array<{ embeds?: unknown[]; content?: string }> = [];

  await command.execute({
    options: {
      getUser(name: string) {
        return name === 'capper'
          ? { username: 'griff843', globalName: 'Griff' }
          : null;
      },
      getMember() {
        return { displayName: 'Griff' };
      },
      getInteger(name: string) {
        return name === 'window' ? 30 : null;
      },
      getString(name: string) {
        return name === 'sport' ? 'NBA' : null;
      },
    },
    editReply: async (payload: { embeds?: unknown[]; content?: string }) => {
      edited.push(payload);
    },
  } as never);

  assert.equal(
    requestedPath,
    '/api/operator/stats?last=30&capper=Griff&sport=NBA',
  );
  assert.equal(edited.length, 1);
  assert.ok(Array.isArray(edited[0]?.embeds));
});

test('/recap command calls the operator recap endpoint and renders settled picks', async () => {
  let requestedPath = '';
  const apiClient: ApiClient = {
    async get<T>(path: string) {
      requestedPath = path;
      return { ok: true, data: makeRecapResponse() } as T;
    },
    async post<T>() {
      return {} as T;
    },
  };

  const command = createRecapCommand(apiClient);
  const edited: Array<{
    embeds?: Array<{ toJSON(): Record<string, unknown> }>;
    content?: string;
  }> = [];

  await command.execute({
    options: {
      getInteger(name: string) {
        return name === 'limit' ? 2 : null;
      },
    },
    member: {
      displayName: 'Griff Display',
    },
    user: {
      username: 'griff843',
    },
    editReply: async (payload: {
      embeds?: Array<{ toJSON(): Record<string, unknown> }>;
      content?: string;
    }) => {
      edited.push(payload);
    },
  } as never);

  assert.equal(
    requestedPath,
    '/api/operator/capper-recap?submittedBy=Griff+Display&limit=2',
  );
  assert.equal(edited.length, 1);
  assert.equal(edited[0]?.content, '');
  const embed = edited[0]?.embeds?.[0]?.toJSON() as {
    title?: string;
    fields?: Array<{ value?: unknown }>;
  };
  assert.equal(embed?.title, 'Griff Display · Last 2 Settled Picks');
  assert.equal(embed?.fields?.length, 2);
  assert.match(String(embed?.fields?.[0]?.value ?? ''), /CLV: \+3\.8%/);
  assert.match(String(embed?.fields?.[0]?.value ?? ''), /Stake: 1\.5u/);
});

test('/recap command returns an empty-state message when no settled picks exist', async () => {
  const apiClient: ApiClient = {
    async get<T>() {
      return {
        ok: true,
        data: {
          submittedBy: 'Griff Display',
          picks: [],
        },
      } as T;
    },
    async post<T>() {
      return {} as T;
    },
  };

  const command = createRecapCommand(apiClient);
  const edited: Array<{ embeds?: unknown[]; content?: string }> = [];

  await command.execute({
    options: {
      getInteger() {
        return null;
      },
    },
    member: {
      displayName: 'Griff Display',
    },
    user: {
      username: 'griff843',
    },
    editReply: async (payload: { embeds?: unknown[]; content?: string }) => {
      edited.push(payload);
    },
  } as never);

  assert.equal(edited.length, 1);
  assert.match(JSON.stringify(edited[0]), /No settled picks found/);
  assert.equal(edited[0]?.embeds?.length, 1);
});

test('buildCapperRecapEmbed renders CLV and stake details in the recap fields', () => {
  const embed = buildCapperRecapEmbed(makeRecapResponse()).toJSON() as {
    title?: string;
    fields?: Array<{ value?: unknown }>;
  };

  assert.equal(embed.title, 'Griff Display · Last 2 Settled Picks');
  assert.equal(embed.fields?.length, 2);
  assert.match(String(embed.fields?.[0]?.value ?? ''), /CLV: \+3\.8%/);
  assert.match(String(embed.fields?.[0]?.value ?? ''), /Stake: 1\.5u/);
});

test('/leaderboard command registers the expected public options', () => {
  const apiClient: ApiClient = {
    get: async <T>() => ({ ok: true, data: makeLeaderboardResponse() }) as T,
    post: async <T>() => ({}) as T,
  };

  const command = createLeaderboardCommand(apiClient);
  const commandJson = command.data.toJSON();

  assert.equal(command.data.name, 'leaderboard');
  assert.equal(command.requiredRoles, undefined);
  assert.equal(command.responseVisibility, 'public');
  assert.deepEqual(
    commandJson.options?.map((option) => option.name),
    ['window', 'sport', 'limit'],
  );
});

test('/leaderboard embed renders rank, record, roi, and streak format', () => {
  const embed = buildLeaderboardEmbed(makeLeaderboardResponse()).toJSON();

  assert.equal(embed.color, 0xc7a34b);
  assert.match(embed.title ?? '', /Leaderboard/);
  assert.equal(embed.fields?.[0]?.name, '#1 Griff');
  assert.equal(
    embed.fields?.[0]?.value,
    '4–1–0  80.0%  +60.0% ROI  🔥5 · 5 settled picks',
  );
  assert.equal(embed.fields?.[1]?.name, '#2 Casey');
  assert.equal(
    embed.fields?.[1]?.value,
    '2–2–0  50.0%  0.0% ROI  🧊2 · 4 settled picks',
  );
  assert.match(JSON.stringify(embed), /Min 3 settled picks/);
});

test('recap embed renders win result, units, and CLV fields', () => {
  const embed = buildRecapEmbedData({
    market: 'points-all-game-ou',
    selection: 'Over 24.5',
    result: 'win',
    stakeUnits: 1,
    profitLossUnits: 1,
    clvPercent: 3.8,
    submittedBy: 'griff843',
  });

  assert.equal(embed.title, 'Win · Over 24.5');
  assert.equal(embed.color, 0x22c55e);
  assert.deepEqual(
    embed.fields?.map((field) => [field.name, field.value]),
    [
      ['Market', 'points-all-game-ou'],
      ['Selection', 'Over 24.5'],
      ['Result', 'Win'],
      ['P/L', '+1.0u'],
      ['CLV% (vs SGO close)', '+3.8%'],
      ['Capper', 'griff843'],
      ['Stake', '1.0u'],
    ],
  );
});

// ---------------------------------------------------------------------------
// createInteractionHandler (router) tests
// ---------------------------------------------------------------------------

test('router ignores non-chat-input interactions silently', async () => {
  const registry = makeRegistry([]);
  const handler = createInteractionHandler(registry);
  const mock = makeMockInteraction({ isChatInputCommand: false });

  await handler(mock.interaction);

  assert.equal(mock.replies.length, 0, 'no reply for non-chat-input');
});

test('router privately acknowledges current bot retired onboarding buttons in guilds and DMs', async () => {
  for (const guildId of ['guild-1', null] as const) {
    for (const customId of [
      'capper_submit_first_pick',
      'capper_handbook',
      'capper_dashboard',
    ]) {
      const replies: unknown[] = [];
      const interaction = {
        customId,
        isButton: () => true,
        isChatInputCommand: () => false,
        message: { author: { id: 'bot-1' } },
        client: { user: { id: 'bot-1' } },
        guildId,
        inGuild: () => guildId !== null,
        replied: false,
        deferred: false,
        reply: async (options: unknown) => replies.push(options),
      } as unknown as Interaction;

      await createInteractionHandler(makeRegistry([]))(interaction);

      assert.deepEqual(replies, [
        {
          content:
            'This older onboarding button is no longer available. Open the Unit Talk server and use /help for current commands.',
          ...(guildId !== null ? { ephemeral: true } : {}),
        },
      ]);
    }
  }
});

test('router ignores unknown, foreign, malformed, and already acknowledged buttons', async () => {
  const cases = [
    { customId: 'unknown', message: { author: { id: 'bot-1' } } },
    { customId: 'capper_handbook', message: { author: { id: 'foreign' } } },
    { customId: 'capper_handbook', message: undefined },
    { customId: 'capper_handbook', message: { author: { id: '' } } },
    { customId: 'capper_handbook', message: { author: { id: 123 } } },
    { customId: 'capper_handbook', message: { author: { id: 'bot-1' } }, replied: true },
    { customId: 'capper_handbook', message: { author: { id: 'bot-1' } }, deferred: true },
  ];

  for (const options of cases) {
    let replyCount = 0;
    const interaction = {
      ...options,
      isButton: () => true,
      isChatInputCommand: () => false,
      client: { user: { id: 'bot-1' } },
      guildId: 'guild-1',
      inGuild: () => true,
      replied: options.replied ?? false,
      deferred: options.deferred ?? false,
      reply: async () => {
        replyCount += 1;
      },
    } as unknown as Interaction;

    await createInteractionHandler(makeRegistry([]))(interaction);
    assert.equal(replyCount, 0);
  }

  for (const botUser of [{ id: '' }, {}, { id: 123 }] as const) {
    let replyCount = 0;
    const interaction = {
      customId: 'capper_handbook',
      isButton: () => true,
      isChatInputCommand: () => false,
      message: { author: { id: 'bot-1' } },
      client: { user: botUser },
      inGuild: () => true,
      replied: false,
      deferred: false,
      reply: async () => {
        replyCount += 1;
      },
    } as unknown as Interaction;

    await createInteractionHandler(makeRegistry([]))(interaction);
    assert.equal(replyCount, 0);
  }
});

test('router retired-button acknowledgement bypasses registry, member, and defer paths', async () => {
  let replyCount = 0;
  const interaction = {
    customId: 'capper_dashboard',
    isButton: () => true,
    isChatInputCommand: () => false,
    message: { author: { id: 'bot-1' } },
    client: { user: { id: 'bot-1' } },
    inGuild: () => true,
    replied: false,
    deferred: false,
    get commandName(): never {
      throw new Error('commandName should not be read');
    },
    get member(): never {
      throw new Error('member should not be read');
    },
    deferReply: async () => {
      throw new Error('deferReply should not be called');
    },
    reply: async () => {
      replyCount += 1;
    },
  } as unknown as Interaction;
  const registry = {
    get: () => {
      throw new Error('registry should not be read');
    },
  } as unknown as CommandRegistry;

  await createInteractionHandler(registry)(interaction);
  assert.equal(replyCount, 1);
});

test('router logs retired-button reply failures without retrying or logging private content', async () => {
  const errors: string[] = [];
  const interaction = {
    customId: 'capper_handbook',
    isButton: () => true,
    isChatInputCommand: () => false,
    message: { author: { id: 'bot-1' } },
    client: { user: { id: 'bot-1' } },
    guildId: 'guild-1',
    inGuild: () => true,
    replied: false,
    deferred: false,
    reply: async () => {
      throw new Error('private reply payload');
    },
  } as unknown as Interaction;

  await createInteractionHandler(makeRegistry([]), {
    error: (message: string) => errors.push(message),
  })(interaction);

  assert.deepEqual(errors, ['[router] Retired onboarding button reply failed']);
});

test('router replies with unknown-command when command not in registry', async () => {
  const registry = makeRegistry([]);
  const handler = createInteractionHandler(registry);
  const mock = makeMockInteraction({ commandName: 'nonexistent' });

  await handler(mock.interaction);

  assert.equal(mock.replies.length, 1);
  assert.equal(mock.replies[0], 'Unknown command.');
  assert.equal(mock.deferred, false, 'must not defer for unknown command');
});

test('router replies access-denied when role guard fails', async () => {
  const fakeCommand: CommandHandler = {
    data: {
      name: 'restricted',
      toJSON: () => ({}),
    } as unknown as import('discord.js').SlashCommandBuilder,
    execute: async () => {
      throw new Error('must not be called');
    },
    requiredRoles: ['role-operator'],
  };
  const registry = makeRegistry([fakeCommand]);
  const handler = createInteractionHandler(registry);
  const mock = makeMockInteraction({
    commandName: 'restricted',
    roles: { heldRoles: [] }, // holds no roles
  });

  await handler(mock.interaction);

  assert.equal(mock.replies[0], "You don't have access to this command.");
  assert.equal(mock.deferred, false, 'must not defer when role guard fails');
});

test('router calls deferReply before execute (ack-within-3s discipline)', async () => {
  let executeCalled = false;
  let deferCalledFirst = false;

  const mock = {
    commandName: 'probe',
    isChatInputCommand: () => true,
    member: { roles: { cache: { has: () => true } } },
    reply: async () => {},
    deferReply: async () => {
      deferCalledFirst = !executeCalled;
    },
    editReply: async () => {},
  } as unknown as Interaction;

  const fakeCommand: CommandHandler = {
    data: {
      name: 'probe',
      toJSON: () => ({}),
    } as unknown as import('discord.js').SlashCommandBuilder,
    execute: async () => {
      executeCalled = true;
    },
  };
  const registry = makeRegistry([fakeCommand]);
  const handler = createInteractionHandler(registry);

  await handler(mock);

  assert.equal(
    deferCalledFirst,
    true,
    'deferReply must be called before execute',
  );
  assert.equal(executeCalled, true, 'execute must be called');
});

test('router calls deferReply and passes interaction to execute when command found and roles pass', async () => {
  let receivedInteraction: unknown = null;
  const fakeCommand: CommandHandler = {
    data: {
      name: 'hello',
      toJSON: () => ({}),
    } as unknown as import('discord.js').SlashCommandBuilder,
    execute: async (interaction) => {
      receivedInteraction = interaction;
    },
    requiredRoles: ['role-user'],
  };
  const registry = makeRegistry([fakeCommand]);
  const handler = createInteractionHandler(registry);
  const mock = makeMockInteraction({
    commandName: 'hello',
    roles: { heldRoles: ['role-user'] },
  });

  await handler(mock.interaction);

  assert.equal(mock.deferred, true, 'deferReply must be called');
  assert.deepEqual(mock.deferredOptions[0], { ephemeral: true });
  assert.ok(
    receivedInteraction !== null,
    'execute must receive the interaction',
  );
});

test('router makes leaderboard replies public when command visibility is public', async () => {
  const fakeCommand: CommandHandler = {
    data: {
      name: 'leaderboard',
      toJSON: () => ({}),
    } as unknown as import('discord.js').SlashCommandBuilder,
    responseVisibility: 'public',
    execute: async () => {},
  };
  const registry = makeRegistry([fakeCommand]);
  const handler = createInteractionHandler(registry);
  const mock = makeMockInteraction({ commandName: 'leaderboard', roles: null });

  await handler(mock.interaction);

  assert.equal(mock.deferred, true);
  assert.deepEqual(mock.deferredOptions[0], { ephemeral: false });
});

test('router catches execute errors and edits reply with generic message', async () => {
  const errors: unknown[] = [];
  const logger = {
    error: (_msg: string, err?: unknown) => {
      errors.push(err);
    },
  };

  const fakeCommand: CommandHandler = {
    data: {
      name: 'boom',
      toJSON: () => ({}),
    } as unknown as import('discord.js').SlashCommandBuilder,
    execute: async () => {
      throw new Error('kaboom');
    },
  };
  const registry = makeRegistry([fakeCommand]);
  const handler = createInteractionHandler(registry, logger);

  const edited: string[] = [];
  const mock = {
    commandName: 'boom',
    isChatInputCommand: () => true,
    member: null,
    reply: async () => {},
    deferReply: async () => {},
    editReply: async (opts: {
      content?: string;
      embeds?: Array<{ description?: string }>;
    }) => {
      edited.push(opts.embeds?.[0]?.description ?? opts.content ?? '');
    },
  } as unknown as Interaction;

  await handler(mock);

  assert.equal(edited.length, 1, 'editReply must be called once');
  assert.ok(
    edited[0]?.includes('unexpected error'),
    'generic error message must mention unexpected error',
  );
  assert.equal(errors.length, 1, 'error must be logged');
  assert.ok(errors[0] instanceof Error);
});

test('router dispatches to correct handler when multiple commands registered', async () => {
  const called: string[] = [];
  const makeCmd = (name: string): CommandHandler => ({
    data: {
      name,
      toJSON: () => ({}),
    } as unknown as import('discord.js').SlashCommandBuilder,
    execute: async () => {
      called.push(name);
    },
  });
  const registry = makeRegistry([
    makeCmd('alpha'),
    makeCmd('beta'),
    makeCmd('gamma'),
  ]);
  const handler = createInteractionHandler(registry);

  for (const name of ['beta', 'gamma', 'alpha']) {
    const m = {
      commandName: name,
      isChatInputCommand: () => true,
      member: null,
      reply: async () => {},
      deferReply: async () => {},
      editReply: async () => {},
    } as unknown as Interaction;
    await handler(m);
  }

  assert.deepEqual(called, ['beta', 'gamma', 'alpha']);
});

// ---------------------------------------------------------------------------
// /pick command tests
// ---------------------------------------------------------------------------

test('/pick command registers the required option contract and private visibility', () => {
  const apiClient: ApiClient = {
    get: async <T>() => ({}) as T,
    post: async <T>() =>
      ({
        ok: true as const,
        data: {
          submissionId: 'sub-1',
          pickId: 'pick-1',
          lifecycleState: 'validated',
          promotionStatus: 'suppressed',
          promotionTarget: null,
          outboxEnqueued: false,
        },
      }) as T,
  };

  const command = createPickCommand(apiClient, 'role-capper');
  const commandJson = command.data.toJSON();

  assert.equal(command.data.name, 'pick');
  assert.deepEqual(command.requiredRoles, ['role-capper']);
  assert.equal(command.responseVisibility, 'private');
  assert.deepEqual(
    commandJson.options?.map((option) => ({
      name: option.name,
      required: option.required,
    })),
    [
      { name: 'market', required: true },
      { name: 'selection', required: true },
      { name: 'odds', required: true },
      { name: 'stake_units', required: true },
      { name: 'event_name', required: false },
      { name: 'confidence', required: false },
      { name: 'event_start_time', required: false },
      { name: 'edge_percent', required: false },
      { name: 'clv_trend', required: false },
    ],
  );
});

test('parsePickSubmission maps slash command values into the canonical submission payload', () => {
  const mock = makePickInteraction({
    market: 'NBA - Player Prop',
    event_name: 'Lakers vs Celtics',
    selection: 'LeBron James Points O 27.5',
    odds: -110,
    stake_units: 2,
    confidence: 0.78,
    event_start_time: '2026-03-28T18:15:00.000Z',
    edge_percent: 2.3,
    clv_trend: 'improving',
  });

  const payload = parsePickSubmission(mock.interaction);

  assert.deepEqual(payload, {
    source: 'discord-bot',
    submittedBy: 'griff843',
    market: 'NBA - Player Prop',
    selection: 'LeBron James Points O 27.5',
    odds: -110,
    stakeUnits: 2,
    confidence: 0.78,
    eventName: 'Lakers vs Celtics',
    metadata: {
      eventStartTime: '2026-03-28T18:15:00.000Z',
      edgePercent: 2.3,
      clvTrend: 'improving',
    },
  });
});

test('parsePickSubmission rejects invalid odds', () => {
  const mock = makePickInteraction({
    market: 'NBA - Moneyline',
    selection: 'Knicks',
    odds: -99,
    stake_units: 1,
  });

  assert.throws(
    () => parsePickSubmission(mock.interaction),
    /odds must be an American odds integer/,
  );
});

test('parsePickSubmission accepts 1 to 5 units in half steps and nothing else', () => {
  const submit = (stake_units: number) =>
    parsePickSubmission(
      makePickInteraction({
        market: 'NBA - Spread',
        selection: 'Knicks -3.5',
        odds: -110,
        stake_units,
      }).interaction,
    ).stakeUnits;
  for (const units of [1, 1.5, 4.5, 5]) assert.equal(submit(units), units);
  for (const units of [0, -1, 0.5, 1.25, 5.5, 1000])
    assert.throws(
      () => submit(units),
      /stake_units must be between 1 and 5, in steps of 0\.5/,
    );
});

test('parsePickSubmission omits eventName when not supplied', () => {
  const mock = makePickInteraction({
    market: 'NBA - Total',
    selection: 'Over 228.5',
    odds: -108,
    stake_units: 1.5,
  });

  const payload = parsePickSubmission(mock.interaction);

  assert.equal(payload.eventName, undefined);
});

test('/pick command posts to /api/submissions and replies with a success embed', async () => {
  let capturedPath = '';
  let capturedBody: unknown;
  const apiClient: ApiClient = {
    get: async <T>() => ({}) as T,
    post: async <T>(path: string, body: unknown) => {
      capturedPath = path;
      capturedBody = body;
      return {
        ok: true as const,
        data: {
          submissionId: 'sub-123',
          pickId: 'pick-456',
        },
      } as T;
    },
  };
  const command = createPickCommand(apiClient, 'role-capper');
  const mock = makePickInteraction({
    market: 'NFL - Moneyline',
    event_name: 'Bills vs Chiefs',
    selection: 'Bills',
    odds: 140,
    stake_units: 1.5,
  });

  await command.execute(mock.interaction);

  assert.equal(capturedPath, '/api/submissions');
  assert.deepEqual(capturedBody, {
    source: 'discord-bot',
    submittedBy: 'griff843',
    market: 'NFL - Moneyline',
    selection: 'Bills',
    odds: 140,
    stakeUnits: 1.5,
    eventName: 'Bills vs Chiefs',
  });
  assert.equal(mock.editedPayloads.length, 1);
  assert.equal(mock.editedPayloads[0]?.content, '');
  const embed = (
    mock.editedPayloads[0]?.embeds?.[0] as { toJSON(): Record<string, unknown> }
  ).toJSON();
  assert.equal(embed.title, 'Pick Submitted');
  assert.deepEqual(embed.fields, [
    { name: 'Submission ID', value: 'sub-123', inline: false },
    { name: 'Pick ID', value: 'pick-456', inline: false },
    { name: 'Market', value: 'NFL - Moneyline', inline: false },
    { name: 'Selection', value: 'Bills', inline: false },
  ]);
});

test('/pick command surfaces API validation failures back to the user', async () => {
  const apiClient: ApiClient = {
    get: async <T>() => ({}) as T,
    post: async <T>() => {
      throw new ApiClientError(
        'bad request',
        400,
        JSON.stringify({
          ok: false,
          error: {
            message: 'selection is required',
          },
        }),
      );
      return {} as T;
    },
  };
  const command = createPickCommand(apiClient, 'role-capper');
  const mock = makePickInteraction({
    market: 'NFL - Moneyline',
    selection: 'Bills',
    odds: 140,
    stake_units: 1.5,
  });

  await command.execute(mock.interaction);

  assert.match(
    JSON.stringify(mock.editedPayloads[0]),
    /Pick submission failed: selection is required/,
  );
});

test('/pick command returns service unavailable when the API cannot be reached', async () => {
  const apiClient: ApiClient = {
    get: async <T>() => ({}) as T,
    post: async <T>() => {
      throw new ApiClientError('network failed');
      return {} as T;
    },
  };
  const command = createPickCommand(apiClient, 'role-capper');
  const mock = makePickInteraction({
    market: 'NFL - Moneyline',
    selection: 'Bills',
    odds: 140,
    stake_units: 1.5,
  });

  await command.execute(mock.interaction);

  assert.match(
    JSON.stringify(mock.editedPayloads[0]),
    /Service temporarily unavailable - try again shortly/,
  );
});

test('buildPickUrgencyDisplay formats countdown, closing soon, and locked states', () => {
  const standard = buildPickUrgencyDisplay(
    '2026-03-28T18:15:00.000Z',
    new Date('2026-03-28T16:00:00.000Z'),
  );
  const closingSoon = buildPickUrgencyDisplay(
    '2026-03-28T16:20:00.000Z',
    new Date('2026-03-28T16:00:00.000Z'),
  );
  const locked = buildPickUrgencyDisplay(
    '2026-03-28T15:55:00.000Z',
    new Date('2026-03-28T16:00:00.000Z'),
  );

  assert.equal(standard?.countdownLabel, 'Starts in 2h 15m');
  assert.equal(standard?.statusLabel, 'Live window open');
  assert.equal(closingSoon?.statusLabel, '⚡ Closing soon');
  assert.equal(locked?.statusLabel, '🔒 Locked');
});

test('buildBettorIntelligenceFields uses bettor-safe labels and avoids internal jargon', () => {
  const fields = buildBettorIntelligenceFields({
    confidence: 0.82,
    metadata: {
      edgePercent: 2.3,
      clvTrend: 'improving',
    },
  });

  assert.deepEqual(
    fields.map((field) => field.name),
    [],
  );
  assert.deepEqual(fields, []);
});

test('/pick command includes urgency and bettor-safe intelligence context when optional metadata is supplied', async () => {
  const apiClient: ApiClient = {
    get: async <T>() => ({}) as T,
    post: async <T>() =>
      ({
        ok: true as const,
        data: {
          submissionId: 'sub-1',
          pickId: 'pick-1',
        },
      }) as T,
  };
  const command = createPickCommand(apiClient, 'role-capper');
  const mock = makePickInteraction({
    market: 'NFL - Spread',
    selection: 'Bills -3.5',
    odds: -110,
    stake_units: 1.5,
    confidence: 0.82,
    event_start_time: '2099-03-28T18:15:00.000Z',
    edge_percent: 2.3,
    clv_trend: 'improving',
  });

  await command.execute(mock.interaction);

  const embed = mock.editedPayloads[0]?.embeds?.[0] as {
    toJSON(): Record<string, unknown>;
  };
  const json = embed.toJSON() as {
    fields?: Array<{ name?: string; value?: string }>;
  };
  const fields = new Map(
    (json.fields ?? []).map((field) => [field.name, field.value] as const),
  );

  assert.match(String(fields.get('Game Time') ?? ''), /2099-03-28 18:15 UTC/);
  assert.match(String(fields.get('Timing') ?? ''), /Starts in/);
  assert.equal(fields.has('Market Edge'), false);
  assert.equal(fields.has('Confidence'), false);
  assert.equal(fields.has('Track Record'), false);
});

// ---------------------------------------------------------------------------
// createApiClient tests
// ---------------------------------------------------------------------------

test('createApiClient.get constructs correct URL and returns JSON', async () => {
  let capturedUrl = '';
  const mockFetch = async (url: string | URL | Request) => {
    capturedUrl = String(url);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const client = createApiClient(
    'http://localhost:4000',
    undefined,
    mockFetch as typeof fetch,
  );
  const result = await client.get<{ ok: boolean }>('/health');

  assert.equal(capturedUrl, 'http://localhost:4000/health');
  assert.equal(result.ok, true);
});

test('createApiClient.get strips trailing slash from base URL', async () => {
  let capturedUrl = '';
  const mockFetch = async (url: string | URL | Request) => {
    capturedUrl = String(url);
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const client = createApiClient(
    'http://localhost:4000/',
    undefined,
    mockFetch as typeof fetch,
  );
  await client.get('/api/health');

  assert.equal(capturedUrl, 'http://localhost:4000/api/health');
});

test('createApiClient.post sends POST with JSON body', async () => {
  let capturedMethod = '';
  let capturedBody = '';
  const mockFetch = async (url: string | URL | Request, init?: RequestInit) => {
    capturedMethod = init?.method ?? '';
    capturedBody = String(init?.body ?? '');
    return new Response(JSON.stringify({ id: 'abc' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const client = createApiClient(
    'http://localhost:4000',
    undefined,
    mockFetch as typeof fetch,
  );
  const result = await client.post<{ id: string }>('/api/submissions', {
    market: 'NBA points',
  });

  assert.equal(capturedMethod, 'POST');
  assert.deepEqual(JSON.parse(capturedBody), { market: 'NBA points' });
  assert.equal(result.id, 'abc');
});

test('createApiClient sends Authorization header when apiKey provided', async () => {
  let capturedHeaders: Record<string, string> = {};
  const mockFetch = async (url: string | URL | Request, init?: RequestInit) => {
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const client = createApiClient(
    'http://localhost:4000',
    'bot-api-key',
    mockFetch as typeof fetch,
  );
  await client.get('/api/picks');

  assert.equal(capturedHeaders['Authorization'], 'Bearer bot-api-key');
});

test('createApiClient omits Authorization header when no apiKey', async () => {
  let capturedHeaders: Record<string, string> = {};
  const mockFetch = async (url: string | URL | Request, init?: RequestInit) => {
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const client = createApiClient(
    'http://localhost:4000',
    undefined,
    mockFetch as typeof fetch,
  );
  await client.get('/api/picks');

  assert.equal(capturedHeaders['Authorization'], undefined);
});

test('createApiClient.get throws on non-200 response', async () => {
  const mockFetch = async () => {
    return new Response('Not found', { status: 404 });
  };

  const client = createApiClient(
    'http://localhost:4000',
    undefined,
    mockFetch as typeof fetch,
  );

  await assert.rejects(
    () => client.get('/api/missing'),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('404'), err.message);
      return true;
    },
  );
});

test('createApiClient.post throws on non-200 response', async () => {
  const mockFetch = async () => {
    return new Response('Bad request', { status: 400 });
  };

  const client = createApiClient(
    'http://localhost:4000',
    undefined,
    mockFetch as typeof fetch,
  );

  await assert.rejects(
    () => client.post('/api/submissions', {}),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('400'), err.message);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// /help command tests
// ---------------------------------------------------------------------------

test('/help command registers with name "help" and no role gate or public visibility', () => {
  const command = createHelpCommand();

  assert.equal(command.data.name, 'help');
  assert.equal(command.requiredRoles, undefined);
  // responseVisibility omitted → router treats it as private/ephemeral
  assert.notEqual(command.responseVisibility, 'public');
});

test('/help command execute shows only the prepared member entries and support links', async () => {
  const command = createHelpCommand();

  let repliedWith: unknown = null;
  const mockInteraction = {
    isChatInputCommand: () => true,
    commandName: 'help',
    deferReply: async () => {},
    editReply: async (payload: unknown) => {
      repliedWith = payload;
    },
  } as unknown as ChatInputCommandInteraction;

  await command.execute(mockInteraction);

  assert.ok(repliedWith !== null, 'editReply was not called');
  const payload = repliedWith as {
    embeds: Array<{ toJSON(): { title?: string; description?: string } }>;
  };
  assert.ok(Array.isArray(payload.embeds), 'embeds must be an array');
  assert.equal(payload.embeds.length, 1, 'exactly one embed expected');

  const embed = payload.embeds[0]?.toJSON();
  assert.equal(embed?.title, 'Unit Talk — Member Tools');
  assert.equal(
    embed?.description,
    '**/stats** — View settled server results.\n**/leaderboard** — Compare capper results.\n**/trial-status** — Check your server access.\n\nNeed a hand? Visit <#1559933414281322586> or open a private ticket in <#1285609124050108436>.',
  );
  assert.doesNotMatch(embed?.description ?? '', /\/pick\b/i);
  assert.doesNotMatch(embed?.description ?? '', /alerts-setup|ops-restart|heat-signal|recap|upgrade/i);
});

test('buildHeatSignalEmbed preserves the dormant capability renderer', () => {
  const embed = buildHeatSignalEmbed(
    {
      total: 2,
      detections: [
        {
          id: 'd1',
          eventId: 'e1',
          marketKey: 'spreads/nfl',
          bookmakerKey: 'fanduel',
          marketType: 'spread',
          direction: 'down',
          tier: 'alert-worthy',
          oldLine: -3,
          newLine: -5.5,
          lineChange: -2.5,
          lineChangeAbs: 2.5,
          velocity: 0.25,
          timeElapsedMinutes: 10,
          currentSnapshotAt: '2026-03-28T12:10:00.000Z',
          notified: true,
          cooldownExpiresAt: null,
        },
        {
          id: 'd2',
          eventId: 'e2',
          marketKey: 'totals/nba',
          bookmakerKey: 'draftkings',
          marketType: 'total',
          direction: 'up',
          tier: 'notable',
          oldLine: 224.5,
          newLine: 226,
          lineChange: 1.5,
          lineChangeAbs: 1.5,
          velocity: 0.05,
          timeElapsedMinutes: 30,
          currentSnapshotAt: '2026-03-28T12:05:00.000Z',
          notified: false,
          cooldownExpiresAt: null,
        },
      ],
    },
    2,
  ).toJSON() as { title?: string; description?: string };
  assert.equal(embed.title, 'Heat Signal - Top 2 Line Movements');
  assert.match(embed.description ?? '', /\[ALERT\].*spreads\/nfl/);
  assert.match(embed.description ?? '', /\[NOTE\].*totals\/nba/);
});

test('/heat-signal returns truthful unavailability with zero protected requests', async () => {
  type EmptyHeatSignalPayload = {
    content?: string;
    embeds?: unknown[];
  };
  let apiCalls = 0;
  const apiClient: ApiClient = {
    get: async <T>() => {
      apiCalls += 1;
      return {} as T;
    },
    post: async <T>() => ({}) as T,
    getRecentAlerts: async () => {
      apiCalls += 1;
      return { detections: [], total: 0 };
    },
  };
  const command = createHeatSignalCommand(apiClient, ['role-vip-plus']);
  let payload: EmptyHeatSignalPayload | null = null;

  await command.execute({
    options: {
      getInteger() {
        return null;
      },
    },
    editReply: async (next: EmptyHeatSignalPayload) => {
      payload = next;
    },
  } as never);

  assert.ok(payload);
  const emptyPayload = payload as EmptyHeatSignalPayload;
  assert.match(
    JSON.stringify(emptyPayload),
    /Line-movement alerts are not live yet/,
  );
  assert.equal(emptyPayload.embeds?.length, 1);
  assert.equal(apiCalls, 0);
});

test('/alerts-setup command requires operator role and registers private visibility', () => {
  const apiClient: ApiClient = {
    get: async <T>() => ({}) as T,
    post: async <T>() => ({}) as T,
    getAlertStatus: async () => ({
      enabled: true,
      dryRun: true,
      systemPicksEnabled: false,
      effectiveMode: 'dry-run',
      minTier: 'notable',
      lookbackMinutes: 60,
      activeSports: ['NBA', 'NHL', 'MLB'],
      systemPickEligibleMarketTypes: ['moneyline', 'spread', 'total'],
      systemPickBlockedMarketTypes: ['player_prop'],
      last1h: { notable: 0, alertWorthy: 0, notified: 0 },
      lastDetectedAt: null,
    }),
  };

  const command = createAlertsSetupCommand(apiClient, ['role-operator']);

  assert.equal(command.data.name, 'alerts-setup');
  assert.deepEqual(command.requiredRoles, ['role-operator']);
  assert.equal(command.responseVisibility, 'private');
});

test('buildAlertsSetupEmbed renders current status fields', () => {
  const embed = buildAlertsSetupEmbed({
    enabled: true,
    dryRun: false,
    systemPicksEnabled: true,
    effectiveMode: 'live',
    minTier: 'alert-worthy',
    lookbackMinutes: 90,
    activeSports: ['NBA', 'NHL', 'MLB'],
    systemPickEligibleMarketTypes: ['moneyline', 'spread', 'total'],
    systemPickBlockedMarketTypes: ['player_prop'],
    last1h: {
      notable: 4,
      alertWorthy: 2,
      notified: 1,
    },
    lastDetectedAt: '2026-03-28T12:10:00.000Z',
  }).toJSON();

  assert.equal(embed.title, 'Alert Agent Status');
  assert.equal(embed.fields?.[0]?.name, 'Agent');
  assert.equal(embed.fields?.[0]?.value, 'Enabled');
  assert.equal(embed.fields?.[1]?.value, 'LIVE');
  assert.equal(embed.fields?.[2]?.value, 'Enabled');
  assert.equal(embed.fields?.[6]?.value, 'moneyline, spread, total');
  assert.equal(embed.fields?.[10]?.value, '2026-03-28T12:10:00.000Z');
});

test('loadCommandRegistry also loads the help command from the commands directory', async () => {
  await withEnvVars(
    makeRegistryEnv({
      DISCORD_CLIENT_ID: '123',
      DISCORD_GUILD_ID: 'g123',
      DISCORD_CAPPER_ROLE_ID: 'r123',
    }),
    async () => {
      const registry = await loadCommandRegistry();
      const command = registry.get('help');
      assert.ok(command, 'help command not found in registry');
      assert.equal(command?.data.name, 'help');
      assert.notEqual(command?.responseVisibility, 'public');
    },
  );
});

// ---------------------------------------------------------------------------
// capper-onboarding-handler tests
// ---------------------------------------------------------------------------

test('buildCapperWelcomeEmbed renders correct title, color, and all four fields', () => {
  const embed = buildCapperWelcomeEmbed('Griff').toJSON() as {
    title?: string;
    color?: number;
    description?: string;
    fields?: Array<{ name: string; value: string }>;
    footer?: { text: string };
  };

  assert.equal(embed.title, 'Capper Onboarding · Griff');
  assert.equal(embed.color, 0xc7a34b);
  assert.ok(
    embed.description?.includes("You've been added as a Unit Talk Capper"),
  );
  assert.equal(embed.fields?.length, 4);
  assert.equal(embed.fields?.[0]?.name, 'Submit a pick');
  assert.equal(embed.fields?.[1]?.name, 'Your stats');
  assert.equal(embed.fields?.[2]?.name, 'Your recap');
  assert.equal(embed.fields?.[3]?.name, 'Questions');
  assert.ok(embed.footer?.text === 'Unit Talk');
});

test('createCapperOnboardingHandler: capper role added → posts welcome embed to channel', async () => {
  const sent: Array<{ embeds: unknown[] }> = [];
  const mockChannel = {
    isTextBased: () => true,
    send: async (payload: { embeds: unknown[] }) => {
      sent.push(payload);
    },
  };
  const mockClient = {
    channels: {
      cache: { get: () => mockChannel },
      fetch: async () => mockChannel,
    },
  };

  const config = {
    capperRoleId: 'role-capper',
    capperChannelId: 'channel-capper',
  };
  const handler = createCapperOnboardingHandler(config, mockClient as never);

  const oldMember = {
    roles: { cache: { keys: () => [].values() } },
    displayName: 'Griff',
  };
  const newMember = {
    roles: { cache: { keys: () => ['role-capper'].values() } },
    displayName: 'Griff',
    user: { username: 'griff843' },
  };

  await handler(oldMember as never, newMember as never);

  assert.equal(sent.length, 1);
  assert.equal((sent[0]?.embeds ?? []).length, 1);
});

test('createCapperOnboardingHandler: non-capper role change → no-op, no channel fetch', async () => {
  let channelFetched = false;
  const mockClient = {
    channels: {
      cache: {
        get: () => {
          channelFetched = true;
          return undefined;
        },
      },
      fetch: async () => {
        channelFetched = true;
        return null;
      },
    },
  };

  const config = {
    capperRoleId: 'role-capper',
    capperChannelId: 'channel-capper',
  };
  const handler = createCapperOnboardingHandler(config, mockClient as never);

  const oldMember = { roles: { cache: { keys: () => [].values() } } };
  const newMember = {
    roles: { cache: { keys: () => ['role-other'].values() } },
    displayName: 'Griff',
    user: { username: 'griff843' },
  };

  await handler(oldMember as never, newMember as never);

  assert.equal(
    channelFetched,
    false,
    'channel should not be fetched for non-capper role change',
  );
});

test('createCapperOnboardingHandler: channel fetch throws → swallowed, does not propagate', async () => {
  const mockClient = {
    channels: {
      cache: { get: () => undefined },
      fetch: async () => {
        throw new Error('channel not found');
      },
    },
  };

  const config = {
    capperRoleId: 'role-capper',
    capperChannelId: 'channel-capper',
  };
  const handler = createCapperOnboardingHandler(config, mockClient as never);

  const oldMember = { roles: { cache: { keys: () => [].values() } } };
  const newMember = {
    roles: { cache: { keys: () => ['role-capper'].values() } },
    displayName: 'Griff',
    user: { username: 'griff843' },
  };

  // Must not throw — handler swallows all errors
  await assert.doesNotReject(async () =>
    handler(oldMember as never, newMember as never),
  );
});

// ---------------------------------------------------------------------------
// ApiClient.syncMemberTier tests
// ---------------------------------------------------------------------------

test('createApiClient.syncMemberTier calls POST /api/member-tiers with correct body', async () => {
  let capturedUrl: string | undefined;
  let capturedBody: unknown;

  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = typeof input === 'string' ? input : (input as URL).toString();
    capturedBody = init?.body ? JSON.parse(init.body as string) : undefined;
    return new Response(
      JSON.stringify({ ok: true, tier: 'vip', action: 'activate' }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      },
    );
  };

  const client = createApiClient('http://localhost:4000', undefined, mockFetch);
  await client.syncMemberTier?.({
    discord_id: 'user-123',
    tier: 'vip',
    action: 'activate',
    source: 'discord-role',
  });

  assert.equal(capturedUrl, 'http://localhost:4000/api/member-tiers');
  assert.deepEqual(capturedBody, {
    discord_id: 'user-123',
    tier: 'vip',
    action: 'activate',
    source: 'discord-role',
  });
});

function captureConsoleError(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  return { lines, restore: () => { console.error = original; } };
}

test('createApiClient.syncMemberTier does not throw but logs a structured member_tier_sync.failed error', async () => {
  const mockFetch: typeof fetch = async () => {
    return new Response('{"error":"server error"}', {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const client = createApiClient('http://localhost:4000', 'super-secret-key', mockFetch);
  const captured = captureConsoleError();
  try {
    await assert.doesNotReject(async () => {
      await client.syncMemberTier?.({
        discord_id: 'user-123',
        tier: 'vip',
        action: 'activate',
        source: 'discord-role',
      });
    });
  } finally {
    captured.restore();
  }

  assert.equal(captured.lines.length, 1, 'a failed sync must not be silent');
  const logged = JSON.parse(captured.lines[0] ?? '{}') as Record<string, unknown>;
  assert.equal(logged.event, 'member_tier_sync.failed');
  assert.equal(logged.status, 403);
  assert.equal(logged.discordId, 'user-123');
  assert.equal(logged.tier, 'vip');
  assert.equal(logged.action, 'activate');
  assert.equal(logged.code, 'http_403');
  assert.ok(!captured.lines[0]?.includes('super-secret-key'), 'the API key must never be logged');
  assert.ok(!captured.lines[0]?.includes('server error'), 'the response body must never be logged');
});

test('createApiClient.syncMemberTier logs a network failure with a null status', async () => {
  const mockFetch: typeof fetch = async () => {
    throw new Error('connect ECONNREFUSED');
  };
  const client = createApiClient('http://localhost:4000', undefined, mockFetch);
  const captured = captureConsoleError();
  try {
    await client.syncMemberTier?.({
      discord_id: 'user-124',
      tier: 'trial',
      action: 'deactivate',
      source: 'discord-role',
    });
  } finally {
    captured.restore();
  }
  const logged = JSON.parse(captured.lines[0] ?? '{}') as Record<string, unknown>;
  assert.equal(logged.event, 'member_tier_sync.failed');
  assert.equal(logged.status, null);
  assert.equal(logged.code, 'network_error');
  assert.equal(logged.action, 'deactivate');
  assert.ok(!('error' in logged), 'no free-text error field is logged');
});

// ---------------------------------------------------------------------------
// createMemberTierSyncHandler tests
// ---------------------------------------------------------------------------

test('createMemberTierSyncHandler activates all five configured Discord-mapped tiers', async () => {
  const synced: Array<{ discord_id: string; tier: string; action: string }> =
    [];
  const mockApiClient: ApiClient = {
    get: async () => ({}) as never,
    post: async () => ({}) as never,
    syncMemberTier: async (params) => {
      synced.push({
        discord_id: params.discord_id,
        tier: params.tier,
        action: params.action,
      });
    },
  };

  const config = parseBotConfig(makeMinimalEnv());
  const handler = createMemberTierSyncHandler(config, mockApiClient);

  const oldMember = {
    id: 'user-999',
    roles: { cache: { keys: () => [].values() } },
  };
  const newMember = {
    id: 'user-999',
    roles: {
      cache: {
        keys: () => ['role-trial', 'role-vip', 'role-vip-plus', 'role-capper', 'role-operator'].values(),
      },
    },
  };

  await handler(oldMember as never, newMember as never);

  assert.deepEqual(
    synced.sort((left, right) => left.tier.localeCompare(right.tier)),
    ['capper', 'operator', 'trial', 'vip', 'vip-plus'].map((tier) => ({
      discord_id: 'user-999',
      tier,
      action: 'activate',
    })),
  );
});

test('createMemberTierSyncHandler deactivates tier when a tier-relevant role is removed', async () => {
  const synced: Array<{ discord_id: string; tier: string; action: string }> =
    [];
  const mockApiClient: ApiClient = {
    get: async () => ({}) as never,
    post: async () => ({}) as never,
    syncMemberTier: async (params) => {
      synced.push({
        discord_id: params.discord_id,
        tier: params.tier,
        action: params.action,
      });
    },
  };

  const config = parseBotConfig(makeMinimalEnv());
  const handler = createMemberTierSyncHandler(config, mockApiClient);

  const oldMember = {
    id: 'user-888',
    roles: { cache: { keys: () => ['role-vip-plus'].values() } },
  };
  const newMember = {
    id: 'user-888',
    roles: { cache: { keys: () => [].values() } },
  };

  await handler(oldMember as never, newMember as never);

  assert.equal(synced.length, 1);
  assert.equal(synced[0]?.discord_id, 'user-888');
  assert.equal(synced[0]?.tier, 'vip-plus');
  assert.equal(synced[0]?.action, 'deactivate');
});

test('createMemberTierSyncHandler ignores roles not in the tier map', async () => {
  const synced: Array<unknown> = [];
  const mockApiClient: ApiClient = {
    get: async () => ({}) as never,
    post: async () => ({}) as never,
    syncMemberTier: async (params) => {
      synced.push(params);
    },
  };

  const config = parseBotConfig(makeMinimalEnv());
  const handler = createMemberTierSyncHandler(config, mockApiClient);

  const oldMember = {
    id: 'user-777',
    roles: { cache: { keys: () => [].values() } },
  };
  const newMember = {
    id: 'user-777',
    roles: {
      cache: { keys: () => ['role-unknown-xyz', 'role-other'].values() },
    },
  };

  await handler(oldMember as never, newMember as never);

  assert.equal(synced.length, 0, 'No syncs for unrecognized roles');
});

test('createMemberTierSyncHandler never crashes, logs a failed sync visibly, and still syncs the other roles', async () => {
  const attempted: string[] = [];
  const mockApiClient: ApiClient = {
    get: async () => ({}) as never,
    post: async () => ({}) as never,
    syncMemberTier: async (params) => {
      attempted.push(params.tier);
      if (params.tier === 'vip') {
        throw new Error('network failure');
      }
    },
  };

  const config = parseBotConfig(makeMinimalEnv());
  const handler = createMemberTierSyncHandler(config, mockApiClient);

  const oldMember = {
    id: 'user-555',
    roles: { cache: { keys: () => [].values() } },
  };
  const newMember = {
    id: 'user-555',
    roles: { cache: { keys: () => ['role-vip', 'role-vip-plus'].values() } },
  };

  const captured = captureConsoleError();
  try {
    await assert.doesNotReject(async () =>
      handler(oldMember as never, newMember as never),
    );
  } finally {
    captured.restore();
  }

  assert.deepEqual(attempted.sort(), ['vip', 'vip-plus'], 'the failing role must not block the other');
  assert.equal(captured.lines.length, 1);
  const logged = JSON.parse(captured.lines[0] ?? '{}') as Record<string, unknown>;
  assert.equal(logged.event, 'member_tier_sync.failed');
  assert.equal(logged.discordId, 'user-555');
  assert.equal(logged.tier, 'vip');
});

// ---------------------------------------------------------------------------
// UTV2-1960 supersedes WORK-2026092814 / PR #1688 and preserves its valid
// member-facing truthful-copy behavior on the canonical issue lane.
// ---------------------------------------------------------------------------

const NOT_LIVE_CLAIMS = [/Best Bets/, /Trader Insights/, /permanently/];

function tierContext(
  tier: 'free' | 'trial' | 'vip' | 'vip-plus' | 'black-label',
) {
  return {
    discordUserId: 'user-123',
    tier,
    isCapper: false,
    isVip: tier === 'vip',
    isVipPlus: tier === 'vip-plus',
    isTrial: tier === 'trial',
    resolvedAt: '2026-09-28T12:00:00.000Z',
  } as const;
}

test('UTV2-1960: /trial-status and /upgrade name no surface that is not live', () => {
  for (const tier of ['free', 'trial', 'vip', 'vip-plus'] as const) {
    const texts = [
      String(
        buildTrialStatusEmbed(tierContext(tier)).toJSON().description ?? '',
      ),
      String(buildUpgradeEmbed(tierContext(tier)).toJSON().description ?? ''),
    ];
    for (const text of texts) {
      for (const claim of NOT_LIVE_CLAIMS) {
        assert.doesNotMatch(text, claim, `${tier}: ${text}`);
      }
    }
  }
  assert.match(
    String(buildUpgradeEmbed(tierContext('free')).toJSON().description ?? ''),
    /Settled results and recaps are available to all members/,
  );
});

test('UTV2-1960: /heat-signal describes line-movement alerts as not live', () => {
  const apiClient: ApiClient = {
    get: async <T>() => ({ detections: [] }) as T,
    post: async <T>() => ({}) as T,
  };
  const command = createHeatSignalCommand(apiClient);
  assert.match(command.data.toJSON().description, /not live yet/);
  assert.doesNotMatch(command.data.toJSON().description, /Show recent notable/);
});

test('UTV2-1960: a recap pick with no CLV omits the metric', () => {
  const embed = buildCapperRecapEmbed(makeRecapResponse()).toJSON() as {
    fields?: Array<{ value?: unknown }>;
  };
  assert.match(String(embed.fields?.[0]?.value ?? ''), /CLV: \+3\.8%/);
  assert.doesNotMatch(String(embed.fields?.[1]?.value ?? ''), /CLV:/);
  assert.doesNotMatch(String(embed.fields?.[1]?.value ?? ''), /CLV: —/);
});

test('UTV2-1960: /stats omits unknown CLV and retains measured CLV', () => {
  const withoutClv = buildStatsEmbed({
    ...makeStatsResponse(),
    picksWithClv: 0,
    avgClvPct: null,
    beatsLine: null,
  }).toJSON();
  const clvField = withoutClv.fields?.find((field) => field.name === 'CLV');
  assert.equal(clvField, undefined);
  assert.equal(
    withoutClv.fields?.some((field) => field.name === 'Avg CLV%'),
    false,
  );

  const withClv = buildStatsEmbed(makeStatsResponse()).toJSON();
  assert.equal(
    withClv.fields?.some((field) => field.name === 'CLV'),
    false,
  );
  assert.equal(
    withClv.fields?.some((field) => field.name === 'Avg CLV%'),
    true,
  );
  assert.equal(
    withClv.fields?.some((field) => field.name.includes('SGO close')),
    false,
  );
});

test('/results labels a corrected result and names the one it replaced', () => {
  const text = JSON.stringify(
    buildResultsEmbeds(
      [
        {
          ...makeRecentSettlement({ result: 'loss' }),
          corrected: true,
          previous_result: 'win',
        },
        makeRecentSettlement({ id: 'settlement-2', result: 'void' }),
      ],
      [makeQueriedPick()],
    ).map((embed) => embed.toJSON()),
  );
  assert.match(text, /❌ `-1\.00u` \*\*Knicks\*\* · [^(]+ \(corrected, was WIN\)/);
  assert.match(text, /⚪ VOID `0\.00u` \*\*Knicks\*\*/);
});

test('/recap labels corrections and voids, and shows no profit figure it was not given', () => {
  const embed = buildCapperRecapEmbed({
    submittedBy: 'Griff',
    picks: [
      {
        ...makeRecapResponse().picks[0]!,
        result: 'loss',
        corrected: true,
        previousResult: 'win',
        profitLossUnits: -1.5,
      },
      { ...makeRecapResponse().picks[0]!, result: 'void', profitLossUnits: 0 },
      { ...makeRecapResponse().picks[0]!, profitLossUnits: null },
    ],
  }).toJSON();
  assert.match(embed.fields?.[0]?.name ?? '', /^L \(corrected\) · /);
  assert.match(embed.fields?.[0]?.value ?? '', /Previous result: Win\nCorrected result: Loss/);
  assert.match(embed.fields?.[1]?.name ?? '', /^V · /);
  assert.doesNotMatch(embed.fields?.[2]?.value ?? '', /P\/L/);
});
