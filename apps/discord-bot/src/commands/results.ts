import { marketLabel } from '@unit-talk/domain';
import {
  memberTextPages,
  createMemberEmbed,
  replyWithPrivateError,
  replyWithPages,
} from '../embeds/presentation.js';
import { readSettledOdds } from '@unit-talk/contracts';
import {
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import {
  createApiClient,
  type ApiClient,
  type PicksQueryResponse,
  type QueriedPick,
  type RecentSettlement,
  type SettlementsRecentResponse,
} from '../api-client.js';
import { loadBotConfig } from '../config.js';
import type { CommandHandler } from '../command-registry.js';

const PAGE_SIZE = 10;

export function createResultsCommand(apiClient: ApiClient): CommandHandler {
  return {
    data: new SlashCommandBuilder()
      .setName('results')
      .setDescription('Show recent settled results with outcome visibility'),
    async execute(interaction: ChatInputCommandInteraction): Promise<void> {
      try {
        const settlements = apiClient.getRecentSettlements
          ? await apiClient.getRecentSettlements(50)
          : await apiClient.get<SettlementsRecentResponse>(
              '/api/settlements/recent?limit=50',
            );
        const settledPicks = apiClient.getPicksByStatus
          ? await apiClient.getPicksByStatus(['settled'], 200)
          : await apiClient.get<PicksQueryResponse>(
              '/api/picks?status=settled&limit=200',
            );

        if (settlements.settlements.length === 0) {
          await interaction.editReply({
            content: '',
            embeds: [
              createMemberEmbed().setDescription(
                'No recent results are available yet.',
              ),
            ],
          });
          return;
        }

        await replyWithPages(
          interaction,
          buildResultsEmbeds(settlements.settlements, settledPicks.picks),
        );
      } catch {
        await replyWithPrivateError(
          interaction,
          'Results are temporarily unavailable.',
        );
      }
    },
  };
}

export function buildResultsEmbeds(
  settlements: RecentSettlement[],
  picks: QueriedPick[],
) {
  const picksById = new Map(picks.map((pick) => [pick.id, pick] as const));
  const pages = paginate(settlements, PAGE_SIZE);

  return pages.flatMap((page, index) =>
    memberTextPages(
      pages.length > 1
        ? `Recent Results - Page ${index + 1}/${pages.length}`
        : 'Recent Results',
      page
        .map((settlement) =>
          formatSettlementLine(
            settlement,
            picksById.get(settlement.pick_id) ?? null,
          ),
        )
        .join('\n'),
    ),
  );
}

// The mark carries win or loss by shape as well as colour. Other results also keep their word.
const RESULT_MARKS: Readonly<Record<string, string>> = {
  win: '✅',
  loss: '❌',
  push: '➖ PUSH',
  void: '⚪ VOID',
  cancelled: '⚪ VOID',
};

/** Mark and units come first, so a column of them can be read at a glance. */
function formatSettlementLine(
  settlement: RecentSettlement,
  pick: QueriedPick | null,
) {
  const mark =
    RESULT_MARKS[settlement.result ?? ''] ??
    `⏳ ${resultLabel(settlement.result) ?? settlement.status.toUpperCase().replaceAll('_', ' ')}`;
  const units = computeProfitLossUnits(
    settlement.result,
    pick && { ...pick, odds: readSettledOdds(settlement.payload, pick.odds) },
  );
  const market = pick ? resultMarket(pick) : '';

  return [
    mark,
    units === null ? '' : `\`${formatUnits(units)}\``,
    `**${pick?.selection ?? 'Settled pick'}**`,
    market ? `· ${market}` : '',
    formatCorrection(settlement),
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * A capper's prop names its stat in the selection. A generated one can be only a side, or
 * `Aaron Judge Over 0.5`, so its stat has to come from the market.
 */
function resultMarket(pick: QueriedPick): string {
  const label = marketLabel(pick.market);
  if (label !== 'player prop') return label;
  const stat = pick.market
    .trim()
    .toLowerCase()
    .replace(/^player[._-]/u, '')
    .replace(/(-all-game)?[._-]ou$/u, '')
    .replace(/[._-]+/gu, ' ');
  const selection = pick.selection.toLowerCase();
  const generated = /\b(over|under)\b|^[ou]?[\s\d.]*$/u.test(selection);
  return generated && !selection.includes(stat) ? stat : '';
}

function resultLabel(result: string | null | undefined) {
  if (!result) return null;
  return result === 'cancelled' ? 'VOID' : result.toUpperCase();
}

function formatCorrection(settlement: RecentSettlement) {
  if (!settlement.corrected) return '';
  const previous = resultLabel(settlement.previous_result);
  return previous ? `(corrected, was ${previous})` : '(corrected)';
}

function computeProfitLossUnits(
  result: string | null,
  pick: QueriedPick | null,
) {
  if (!pick) {
    return null;
  }

  const stake =
    typeof pick.stake_units === 'number' && Number.isFinite(pick.stake_units)
      ? pick.stake_units
      : null;
  if (stake === null) return null;

  if (result === 'push' || result === 'void' || result === 'cancelled') {
    return 0;
  }

  if (result === 'loss') {
    return -stake;
  }

  if (result !== 'win') {
    return null;
  }

  if (
    typeof pick.odds !== 'number' ||
    !Number.isFinite(pick.odds) ||
    pick.odds === 0
  ) {
    return null;
  }

  return pick.odds > 0
    ? stake * (pick.odds / 100)
    : stake * (100 / Math.abs(pick.odds));
}

/** Always two decimals, so the figures line up. */
function formatUnits(value: number) {
  const rounded = Math.round(value * 100) / 100;
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(2)}u`;
}

function paginate<T>(items: T[], pageSize: number) {
  const pages: T[][] = [];

  for (let index = 0; index < items.length; index += pageSize) {
    pages.push(items.slice(index, index + pageSize));
  }

  return pages;
}

export function createDefaultCommand(rootDir?: string): CommandHandler {
  const config = loadBotConfig(rootDir);
  return createResultsCommand(createApiClient(config.apiUrl, config.apiKey));
}
