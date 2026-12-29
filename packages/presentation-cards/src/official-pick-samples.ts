import type { OfficialPickView } from './types.js';
import { loadTeam, type BrandedTeam } from './team-logos.js';
/** Sample cards for tests and the image check. The bets are made up unless noted. */
export interface SampleCard {
  id: string;
  view: OfficialPickView;
  /** Draw the player photo fixture, see-through or on a solid background. */
  photo?: 'cutout' | 'solid';
}
export type PickSample = Omit<
  OfficialPickView,
  'team' | 'away' | 'home' | 'capper'
> & {
  id: string;
  teams?: [away: string, home: string];
  picked?: 0 | 1;
  capper?: string;
  photo?: 'cutout' | 'solid';
  noLogo?: boolean;
};
/** The five picks of December 16, 2026. */
export const DECEMBER_16: readonly PickSample[] = [
  {
    id: 'warriors-ml',
    league: 'NBA',
    market: 'moneyline',
    name: 'Golden State Warriors',
    teams: ['GOLDEN_STATE_WARRIORS_NBA', 'INDIANA_PACERS_NBA'],
    picked: 0,
    odds: -167,
    stakeUnits: 3,
  },
  {
    id: 'clippers-hornets-over',
    league: 'NBA',
    market: 'game-total',
    name: '',
    side: 'over',
    line: 211.5,
    teams: ['LOS_ANGELES_CLIPPERS_NBA', 'CHARLOTTE_HORNETS_NBA'],
    odds: -110,
    stakeUnits: 3,
  },
  {
    id: 'pistons-ml',
    league: 'NBA',
    market: 'moneyline',
    name: 'Detroit Pistons',
    teams: ['PHOENIX_SUNS_NBA', 'DETROIT_PISTONS_NBA'],
    picked: 1,
    odds: -182,
    stakeUnits: 4,
  },
  {
    id: 'mavericks-ml',
    league: 'NBA',
    market: 'moneyline',
    name: 'Dallas Mavericks',
    teams: ['DALLAS_MAVERICKS_NBA', 'BROOKLYN_NETS_NBA'],
    picked: 0,
    odds: -190,
    stakeUnits: 4,
  },
  {
    id: 'heat-grizzlies-over',
    league: 'NBA',
    market: 'game-total',
    name: '',
    side: 'over',
    line: 226.5,
    teams: ['MIAMI_HEAT_NBA', 'MEMPHIS_GRIZZLIES_NBA'],
    odds: -110,
    stakeUnits: 3,
  },
];
const TATUM: Omit<PickSample, 'id'> = {
  league: 'NBA',
  market: 'player-prop',
  name: 'Jayson Tatum',
  side: 'over',
  line: 27.5,
  stat: 'Points',
  teams: ['NEW_YORK_KNICKS_NBA', 'BOSTON_CELTICS_NBA'],
  picked: 1,
  odds: -115,
  stakeUnits: 2,
};
export const LAYOUT_SAMPLES: readonly PickSample[] = [
  { ...TATUM, id: 'prop-photo', photo: 'cutout' },
  { ...TATUM, id: 'prop-framed-photo', photo: 'solid' },
  { ...TATUM, id: 'prop-no-photo' },
  {
    ...TATUM,
    id: 'prop-photo-long',
    name: 'Shai Gilgeous-Alexander',
    line: 48.5,
    stat: 'Points + Rebounds + Assists',
    photo: 'cutout',
  },
  {
    ...TATUM,
    id: 'prop-framed-long',
    name: 'Shai Gilgeous-Alexander',
    line: 48.5,
    stat: 'Points + Rebounds + Assists',
    photo: 'solid',
  },
  {
    id: 'prop-accents',
    league: 'MLB',
    market: 'player-prop',
    name: 'José Álvarez Núñez',
    side: 'under',
    line: 1.5,
    stat: 'Hits + Runs + RBIs',
    teams: ['HOUSTON_ASTROS_MLB', 'TEXAS_RANGERS_MLB'],
    picked: 0,
    odds: 130,
    stakeUnits: 1,
  },
  {
    id: 'prop-short-accent',
    league: 'NBA',
    market: 'player-prop',
    name: 'Luka Ćć',
    side: 'over',
    line: 8.5,
    stat: 'Assists',
    teams: ['LOS_ANGELES_LAKERS_NBA', 'MINNESOTA_TIMBERWOLVES_NBA'],
    picked: 0,
    odds: -110,
    stakeUnits: 1,
  },
  {
    id: 'prop-team-unknown',
    league: 'NBA',
    market: 'player-prop',
    name: 'Shai Gilgeous-Alexander',
    side: 'over',
    line: 31.5,
    stat: 'Points',
    teams: ['SACRAMENTO_KINGS_NBA', 'OKLAHOMA_CITY_THUNDER_NBA'],
    odds: -120,
    stakeUnits: 1.5,
  },
  {
    id: 'prop-all-unknown',
    league: 'NBA',
    market: 'player-prop',
    name: 'Nikola Jokić',
    side: 'over',
    line: 11.5,
    stat: 'Rebounds',
    matchup: 'Denver Nuggets @ Utah Jazz',
    odds: -120,
    stakeUnits: 1.5,
  },
  {
    id: 'spread',
    league: 'NFL',
    market: 'spread',
    name: 'Kansas City Chiefs',
    line: -6.5,
    teams: ['KANSAS_CITY_CHIEFS_NFL', 'DENVER_BRONCOS_NFL'],
    picked: 0,
    odds: -110,
    stakeUnits: 2,
  },
  {
    id: 'first-half-spread',
    league: 'NFL',
    market: 'spread',
    period: '1st half',
    name: 'Chicago Bears',
    line: 3.5,
    teams: ['GREEN_BAY_PACKERS_NFL', 'CHICAGO_BEARS_NFL'],
    picked: 1,
    odds: -110,
    stakeUnits: 1,
  },
  {
    id: 'under',
    league: 'NFL',
    market: 'game-total',
    name: '',
    side: 'under',
    line: 44.5,
    teams: ['GREEN_BAY_PACKERS_NFL', 'CHICAGO_BEARS_NFL'],
    odds: -105,
    stakeUnits: 1,
  },
  {
    id: 'first-five-total',
    league: 'MLB',
    market: 'game-total',
    period: 'First 5 innings',
    name: '',
    side: 'over',
    line: 4.5,
    teams: ['TORONTO_BLUE_JAYS_MLB', 'ARIZONA_DIAMONDBACKS_MLB'],
    odds: -105,
    stakeUnits: 1,
  },
  {
    id: 'team-total',
    league: 'NBA',
    market: 'team-total',
    name: 'Boston Celtics',
    side: 'over',
    line: 114.5,
    teams: ['NEW_YORK_KNICKS_NBA', 'BOSTON_CELTICS_NBA'],
    picked: 1,
    odds: -115,
    stakeUnits: 2,
  },
  {
    id: 'underdog',
    league: 'NBA',
    market: 'moneyline',
    name: 'Minnesota Timberwolves',
    teams: ['LOS_ANGELES_LAKERS_NBA', 'MINNESOTA_TIMBERWOLVES_NBA'],
    picked: 1,
    odds: 150,
    stakeUnits: 2.5,
  },
  {
    id: 'long-shot',
    league: 'NHL',
    market: 'spread',
    name: 'Vegas Golden Knights',
    line: -1.5,
    teams: ['WASHINGTON_CAPITALS_NHL', 'VEGAS_GOLDEN_KNIGHTS_NHL'],
    picked: 1,
    odds: 12500,
    stakeUnits: 0.25,
  },
  {
    id: 'big-stake',
    league: 'NFL',
    market: 'moneyline',
    name: 'Pittsburgh Steelers',
    teams: ['PITTSBURGH_STEELERS_NFL', 'CLEVELAND_BROWNS_NFL'],
    picked: 0,
    odds: -1400,
    stakeUnits: 10,
  },
  {
    id: 'no-city',
    league: 'MLB',
    market: 'moneyline',
    name: 'Athletics',
    teams: ['OAKLAND_ATHLETICS_MLB', 'SEATTLE_MARINERS_MLB'],
    picked: 0,
    odds: 120,
    stakeUnits: 1,
  },
  {
    id: 'missing-logos',
    league: 'NBA',
    market: 'moneyline',
    name: 'Utah Jazz',
    teams: ['UTAH_JAZZ_NBA', 'CHICAGO_BULLS_NBA'],
    picked: 0,
    noLogo: true,
    odds: -110,
    stakeUnits: 1,
  },
  {
    id: 'missing-logos-total',
    league: 'NBA',
    market: 'game-total',
    name: '',
    side: 'under',
    line: 221,
    teams: ['UTAH_JAZZ_NBA', 'CHICAGO_BULLS_NBA'],
    noLogo: true,
    odds: -110,
    stakeUnits: 1,
  },
  {
    id: 'picked-team-unknown',
    league: 'NBA',
    market: 'spread',
    name: 'Oklahoma City Thunder',
    line: -11.5,
    teams: ['SACRAMENTO_KINGS_NBA', 'OKLAHOMA_CITY_THUNDER_NBA'],
    odds: -110,
    stakeUnits: 1,
  },
  {
    id: 'unknown-teams',
    league: 'NCAAB',
    market: 'spread',
    name: 'North Carolina Central',
    line: 7.5,
    matchup: 'North Carolina Central @ Virginia Tech',
    odds: -110,
    stakeUnits: 1,
  },
  {
    id: 'unknown-total',
    league: 'NCAAB',
    market: 'game-total',
    name: '',
    side: 'under',
    line: 141.5,
    matchup: 'Duke @ Virginia',
    odds: -110,
    stakeUnits: 1,
    capper: 'a-long-capper-name',
  },
];
export async function buildSample(sample: PickSample): Promise<SampleCard> {
  const { id, teams, picked, photo, noLogo, capper, ...view } = sample;
  const team = async (key: string): Promise<BrandedTeam> => {
    const found = await loadTeam(key, 'owner-accepted');
    if (!found) throw new Error(`Unknown sample team ${key}`);
    if (noLogo) delete found.logo;
    return found;
  };
  const sides = teams ? [await team(teams[0]), await team(teams[1])] : null;
  return {
    id,
    ...(photo ? { photo } : {}),
    view: {
      ...view,
      capper: capper ?? 'griff843',
      ...(sides ? { away: sides[0]!, home: sides[1]! } : {}),
      ...(sides && picked !== undefined ? { team: sides[picked]! } : {}),
    },
  };
}

const PERIOD_KEYS: Readonly<Record<string, string>> = {
  '1st half': '1h_',
  'First 5 innings': 'f5_',
};
const SAVED_TYPE = {
  moneyline: 'moneyline',
  spread: 'spread',
  'game-total': 'total_ou',
  'team-total': 'team-total',
  'player-prop': 'player-prop',
} as const;
const SAVED_MARKET = {
  moneyline: 'moneyline',
  spread: 'spread',
  'game-total': 'game_total_ou',
  'team-total': 'team_total_ou',
  'player-prop': 'player_prop_ou',
} as const;
export const samplePlayerId = (sample: PickSample): string =>
  `player:${sample.name}`;
/** The same sample as the worker finds it in its queue: a checked Smart Form pick. Team ids are `team:<key>`. */
export function queuedSample(
  sample: PickSample,
  photoUrl?: string,
): Record<string, unknown> {
  const { market, name, side, line, stat, teams, picked } = sample;
  const period = sample.period ? PERIOD_KEYS[sample.period] : undefined;
  const sided = side ? `${side === 'over' ? 'O' : 'U'} ${line}` : '';
  const ref = (key: string) => ({
    participantId: `team:${key}`,
    displayName: key,
  });
  const prop = market === 'player-prop';
  return {
    market: period
      ? `${period}${market === 'game-total' ? 'total_ou' : market}`
      : SAVED_MARKET[market],
    selection:
      market === 'moneyline'
        ? name
        : market === 'spread'
          ? `${name} ${line! > 0 ? '+' : ''}${line}`
          : [name, stat, sided].filter(Boolean).join(' '),
    line: line ?? null,
    odds: sample.odds,
    stakeUnits: sample.stakeUnits,
    source: 'smart-form',
    metadata: {
      ticketType: 'single',
      sport: sample.league,
      marketType: period
        ? `${period}${SAVED_TYPE[market]}`
        : SAVED_TYPE[market],
      capper: sample.capper ?? 'griff843',
      ...(prop
        ? {
            player: name,
            participantId: samplePlayerId(sample),
            statType: stat,
          }
        : {}),
      ...(market !== 'game-total' && !prop ? { team: name } : {}),
      ...(side ? { overUnder: side } : {}),
      eventName: sample.matchup ?? (teams ? teams.join(' @ ') : null),
      ...(teams
        ? {
            participantResolution: {
              resolution: 'canonical',
              sportId: sample.league,
              away: ref(teams[0]),
              home: ref(teams[1]),
              ...(picked === undefined ? {} : { team: ref(teams[picked]) }),
              ...(prop
                ? {
                    player: {
                      participantId: samplePlayerId(sample),
                      displayName: name,
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(photoUrl ? { thumbnailUrl: photoUrl, thumbnailVerified: true } : {}),
    },
  };
}
