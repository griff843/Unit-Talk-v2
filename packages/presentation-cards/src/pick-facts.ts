import { finiteMetric, knownText } from '@unit-talk/domain';
import type { BrandedTeam } from './team-logos.js';
import type { OfficialPickView } from './types.js';
/**
 * WORK-2026121592: what a saved pick says, and which teams it is about.
 *
 * The same rules as `apps/worker/src/pick-card.ts`, which the API cannot import.
 * Until the worker uses this copy, a change to one must be made in both.
 */

/** A saved pick in the shape the delivery queue uses. */
export interface QueuedPick {
  payload: unknown;
}
/** The reads the team lookup needs. The database repositories fit this shape. */
export interface TeamReads {
  participants: {
    findById(id: string): Promise<{
      id: string;
      participant_type: string;
      sport: string | null;
      external_id: string | null;
    } | null>;
  };
  referenceData: {
    getEventBrowse(eventId: string): Promise<{
      participants: readonly {
        participantType: string;
        participantId: string;
        canonicalId?: string | null;
        role?: string | null;
      }[];
    } | null>;
  };
}

/** NBA's grey stand-in for a player without a photo, by the file as downloaded. */
export const STAND_IN_PHOTO_SHA256: readonly string[] = [
  'e366885fc4212e3a4100f49ed48ad866fd05b32e2d25898c2c24205e789e2632',
];

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const record = (value: unknown): Json => (isRecord(value) ? value : {});

/** A reason to leave the post as text. Its message is a fixed code and is safe to log. */
export class NoCard extends Error {}

const PERIODS: Readonly<Record<string, string>> = {
  '1h': '1st half',
  '2h': '2nd half',
  '1q': '1st quarter',
  '2q': '2nd quarter',
  '3q': '3rd quarter',
  '4q': '4th quarter',
  '1p': '1st period',
  f3: 'First 3 innings',
  f5: 'First 5 innings',
  f7: 'First 7 innings',
};
const MARKET_TYPES: Readonly<Record<string, OfficialPickView['market']>> = {
  moneyline: 'moneyline',
  spread: 'spread',
  total: 'game-total',
  total_ou: 'game-total',
  'team-total': 'team-total',
  'player-prop': 'player-prop',
};
interface MarketType {
  market: OfficialPickView['market'];
  period: string | null;
}

function readMarketType(value: unknown): MarketType | null {
  const text = knownText(value);
  if (!text) return null;
  const match = /^([1-4][hqp]|f[357])_(moneyline|spread|total_ou)$/u.exec(text);
  const key = match ? match[2]! : text;
  if (!Object.hasOwn(MARKET_TYPES, key)) return null;
  if (match && !Object.hasOwn(PERIODS, match[1]!)) return null;
  return { market: MARKET_TYPES[key]!, period: match ? match[1]! : null };
}

/** The names a whole-game bet is saved under. Any other name, such as `h1_spread`, is not guessed at. */
const GAME_KEYS: Readonly<Record<string, OfficialPickView['market']>> = {
  moneyline: 'moneyline',
  game_moneyline: 'moneyline',
  spread: 'spread',
  game_spread: 'spread',
  total_ou: 'game-total',
  game_total_ou: 'game-total',
  team_total_ou: 'team-total',
};
/** A part of a player prop's name that can mean less than the whole game: `1h`, `q3`, `first`. */
const PART_OF_GAME =
  /^(?:[1-9](?:h|q|p|i|st|nd|rd|th)|[hqpif][1-9]|ot|(?:first|second|third|fourth|last)(?:half|quarter|period|inning)?|half|halves|quarter|period|inning)$/u;

/**
 * The market the pick is graded on must be the market the card names. Only known
 * names pass: the text post shows the saved name, so a card must never turn a bet
 * on part of a game into one on the whole game.
 */
function marketKeyAgrees(key: string, type: MarketType): boolean {
  const text = key.toLowerCase();
  if (type.market === 'player-prop')
    return (
      /^(?:player[._][a-z0-9_]+|[a-z0-9_-]+-all-game-ou)$/u.test(text) &&
      !text.split(/[._-]/u).some((part) => PART_OF_GAME.test(part))
    );
  const match = /^([1-4][hqp]|f[357])_(moneyline|spread|total_ou)$/u.exec(text);
  const name = match ? match[2]! : text;
  return (
    Object.hasOwn(GAME_KEYS, name) && GAME_KEYS[name] === type.market && (match?.[1] ?? null) === type.period
  );
}

/** Letters and digits only, without accents, and with plain numbers compared as numbers. */
const comparable = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/\s+/u)
    .map((word) =>
      /^[+-]?\d+(?:\.\d+)?$/u.test(word) ? String(Number(word)) : word.replace(/[^\p{L}\p{N}]/gu, ''),
    )
    .filter(Boolean)
    .join(' ');

/** The saved selection must say the same thing as the separately saved fields. */
function selectionAgrees(
  selection: string,
  p: Pick<OfficialPickView, 'market' | 'name' | 'side' | 'line' | 'stat'>,
): boolean {
  const sides = p.side === 'over' ? ['Over', 'O'] : ['Under', 'U'];
  const accepted =
    p.market === 'moneyline'
      ? [p.name, `${p.name} ML`, `${p.name} Moneyline`]
      : p.market === 'spread'
        ? [p.name, `${p.name} ${p.line}`]
        : sides.map((side) =>
            [p.name, p.stat, side, p.line].filter((part) => part !== undefined && part !== '').join(' '),
          );
  const said = comparable(selection);
  return accepted.some((value) => comparable(value) === said);
}

/** Throws `NoCard` when anything the card states is missing, unclear or contradicted. */
export function readPickFacts(outbox: QueuedPick): OfficialPickView {
  const payload = record(outbox.payload),
    metadata = record(payload['metadata']);
  const ticket = knownText(metadata['ticketType']);
  if ((ticket && ticket !== 'single') || (metadata['legs'] ?? null) !== null) throw new NoCard('parlay');
  const type = readMarketType(metadata['marketType']),
    key = knownText(payload['market']),
    typeId = metadata['marketTypeId'] ?? null;
  if (!type || !key || !marketKeyAgrees(key, type)) throw new NoCard('market-unclear');
  if (typeId !== null && !marketKeyAgrees(String(typeId), type)) throw new NoCard('market-unclear');
  const { market } = type;
  const league = knownText(metadata['sport'])?.toUpperCase(),
    capper = knownText(metadata['capper']),
    selection = knownText(payload['selection']);
  if (!league) throw new NoCard('league-missing');
  if (!capper) throw new NoCard('capper-missing');
  if (!selection) throw new NoCard('selection-missing');
  const odds = payload['odds'];
  if (!finiteMetric(odds) || !Number.isInteger(odds) || Math.abs(odds) < 100) throw new NoCard('odds-missing');
  const savedUnits = payload['stakeUnits'];
  const stakeUnits = typeof savedUnits === 'string' && savedUnits.trim() ? Number(savedUnits) : savedUnits;
  if (
    !finiteMetric(stakeUnits) ||
    stakeUnits <= 0 ||
    Math.abs(Math.round(stakeUnits * 100) / 100 - stakeUnits) > 1e-9
  )
    throw new NoCard('units-missing');
  const line = payload['line'];
  if (market !== 'moneyline' && !finiteMetric(line)) throw new NoCard('line-missing');
  const direction = knownText(metadata['overUnder'])?.toLowerCase();
  const side = direction === 'over' || direction === 'under' ? direction : undefined;
  const sided = market === 'game-total' || market === 'team-total' || market === 'player-prop';
  if (sided && !side) throw new NoCard('side-missing');
  const stat = market === 'player-prop' ? knownText(metadata['statType']) : undefined;
  if (market === 'player-prop' && !stat) throw new NoCard('stat-missing');
  const name =
    market === 'game-total' ? '' : knownText(metadata[market === 'player-prop' ? 'player' : 'team']);
  if (name === undefined) throw new NoCard('name-missing');
  const matchup = knownText(metadata['eventName']),
    startsAt = knownText(metadata['eventTime']);
  const facts: OfficialPickView = {
    league,
    market,
    name,
    odds,
    stakeUnits: Math.round(stakeUnits * 100) / 100,
    capper,
    ...(type.period ? { period: PERIODS[type.period]! } : {}),
    ...(market !== 'moneyline' && finiteMetric(line) ? { line } : {}),
    ...(sided && side ? { side } : {}),
    ...(stat ? { stat } : {}),
    ...(matchup ? { matchup } : {}),
    ...(startsAt ? { startsAt } : {}),
  };
  if (!selectionAgrees(selection, facts)) throw new NoCard('selection-disagrees');
  return facts;
}

/** `participantResolution`, only where the server checked it: a canonical Smart Form pick. */
function checkedResolution(outbox: QueuedPick): Json | null {
  const payload = record(outbox.payload);
  const resolution = record(record(payload['metadata'])['participantResolution']);
  return payload['source'] === 'smart-form' && resolution['resolution'] === 'canonical' ? resolution : null;
}
const idOf = (value: unknown): string | undefined => knownText(record(value)['participantId']);

interface KnownTeam {
  participantId: string;
  brand: BrandedTeam;
}
export interface PickTeams {
  away: KnownTeam;
  home: KnownTeam;
  team: KnownTeam | null;
}

export async function findTeams(
  outbox: QueuedPick,
  facts: OfficialPickView,
  repositories: TeamReads,
  loadTeam: (externalId: string) => Promise<BrandedTeam | null>,
  /** Throws once the time is up, so that a late read starts nothing new. */
  inTime: () => void = () => {},
): Promise<PickTeams | null> {
  const metadata = record(record(outbox.payload)['metadata']);
  const resolution = checkedResolution(outbox);
  const events = new Map<string, ReturnType<typeof repositories.referenceData.getEventBrowse>>();
  const readEvent = (eventId: string) => {
    if (!events.has(eventId)) events.set(eventId, repositories.referenceData.getEventBrowse(eventId));
    return events.get(eventId)!;
  };
  const resolvedEventId = knownText(resolution?.['eventId']);
  const readTeam = async (id: string): Promise<KnownTeam | null> => {
    let participant = await repositories.participants.findById(id);
    inTime();
    if (!participant && resolvedEventId) {
      // An old `teams.id`: matched by id, inside the pick's own event only.
      const event = await readEvent(resolvedEventId);
      inTime();
      const match = event?.participants.find((row) => row.participantType === 'team' && row.canonicalId === id);
      if (match) participant = await repositories.participants.findById(match.participantId);
      inTime();
    }
    if (
      !participant ||
      participant.participant_type !== 'team' ||
      participant.sport?.toUpperCase() !== facts.league ||
      !participant.external_id
    )
      return null;
    const brand = await loadTeam(participant.external_id);
    inTime();
    return brand && brand.league === facts.league ? { participantId: participant.id, brand } : null;
  };
  const pair = async (awayId: string | undefined, homeId: string | undefined) => {
    if (!awayId || !homeId) return null;
    const away = await readTeam(awayId),
      home = away && (await readTeam(homeId));
    return away && home && away.participantId !== home.participantId ? { away, home } : null;
  };

  let sides = await pair(idOf(resolution?.['away']), idOf(resolution?.['home']));
  const eventId = knownText(metadata['eventId']);
  if (!sides && eventId && metadata['eventIdSource'] !== 'event_name') {
    const event = await readEvent(eventId);
    inTime();
    const only = (role: string): string | undefined => {
      const rows = event?.participants.filter((row) => row.participantType === 'team' && row.role === role) ?? [];
      return rows.length === 1 ? rows[0]!.participantId : undefined;
    };
    sides = await pair(only('away'), only('home'));
  }
  if (!sides) return null;
  if (facts.market === 'game-total') return { ...sides, team: null };

  const prop = facts.market === 'player-prop';
  const pickedId = prop
    ? // The form can leave the team empty. The player's own team was checked with the player.
      idOf(resolution?.['player']) &&
      (idOf(resolution?.['team']) ?? knownText(record(resolution?.['player'])['teamId']))
    : (idOf(resolution?.['team']) ?? knownText(metadata['teamId']));
  const picked = pickedId ? await readTeam(pickedId) : null;
  const team = [sides.away, sides.home].find((side) => side.participantId === picked?.participantId) ?? null;
  // The id decides. The saved name can only veto it, never choose a team.
  const named = !team || prop || ` ${comparable(facts.name)} `.includes(` ${comparable(team.brand.nickname)} `);
  return { ...sides, team: named ? team : null };
}

/** The address the API confirmed for exactly this prop's player, or null. */
export function confirmedPhoto(outbox: QueuedPick): { participantId: string; url: string } | null {
  const metadata = record(record(outbox.payload)['metadata']);
  const playerId = idOf(checkedResolution(outbox)?.['player']),
    savedId = knownText(metadata['participantId']) ?? knownText(metadata['playerId']),
    url = knownText(metadata['thumbnailUrl']);
  return metadata['thumbnailVerified'] === true && url && playerId && savedId === playerId
    ? { participantId: playerId, url }
    : null;
}
