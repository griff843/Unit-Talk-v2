import type { ParticipantUpsertInput } from '../../../packages/db/src/repositories.js';
import type { FakeSgoData } from './fixtures.js';

/**
 * One invented roster, as our catalog stores it before a refresh and as SGO would describe it
 * now. Same size as production's reported aggregate. Teams are real; every person is made up.
 */
const COUNTS = { MLB: 951, NBA: 228, NHL: 318 } as const;
const NEW_NFL_PLAYERS = 1_760;
const FIRST = ['Avery', 'Blake', 'Cory', 'Devin', 'Ellis', 'Frankie', 'Gray', 'Harper', 'Ira', 'Jules', 'Kit', 'Lane', 'Marlow', 'Noel', 'Oakley', 'Perry', 'Quinn', 'Reese', 'Sage', 'Tatum', 'Umber', 'Vesper', 'Wren', 'Xan', 'Yael', 'Zion', 'Arden', 'Briar', 'Cleo', 'Dale', 'Emery', 'Finley', 'Greer', 'Hollis', 'Indigo', 'Jody', 'Kendall', 'Linden', 'Merritt', 'Nico'];
const START = ['Ash', 'Brin', 'Cald', 'Dun', 'Elder', 'Fair', 'Glen', 'Hazel', 'Iver', 'Kest', 'Lark', 'Marsh'];
const END = ['wick', 'more', 'stead', 'ford', 'ley', 'by', 'ton', 'worth', 'brook', 'combe'];
const POSITION: Record<string, string[]> = { NBA: ['PG', 'SG', 'SF', 'PF', 'C'], NFL: ['QB', 'RB', 'WR', 'TE', 'CB'], MLB: ['P', 'C', 'SS', 'OF'], NHL: ['C', 'LW', 'D', 'G'] };

/** Players with a story. The names are what a person types into the Smart Form's search. */
export const CAST = {
  /** Moved from Boston to Miami, and is listed as out. */
  injuredTransfer: { id: 'RIVER_TRADEWELL_1_NBA', name: 'River Tradewell', from: 'BOSTON_CELTICS_NBA', to: 'MIAMI_HEAT_NBA' },
  /** Stored on Boston, on no current roster. Kept, and reported. */
  stale: { id: 'SASHA_GONEBY_1_NBA', name: 'Sasha Goneby', team: 'BOSTON_CELTICS_NBA' },
  /** Has no team before or after. */
  noTeam: { id: 'TERRY_FREELAND_1_NBA', name: 'Terry Freeland' },
  /** Had no team; now on Denver. */
  firstLink: { id: 'UMA_SIGNSON_1_NBA', name: 'Uma Signson', to: 'DENVER_NUGGETS_NBA' },
  /** Two different people with one name. */
  sameName: { ids: ['JORDAN_TWINLEY_1_NBA', 'JORDAN_TWINLEY_2_NBA'], name: 'Jordan Twinley', teams: ['CHICAGO_BULLS_NBA', 'LOS_ANGELES_LAKERS_NBA'] },
  /** SGO returned a different id for the same name, so a person must decide. Not created. */
  ambiguous: { id: 'MORGAN_MAYBEE_1_NBA', newId: 'MORGAN_MAYBEE_2_NBA', name: 'Morgan Maybee', team: 'UTAH_JAZZ_NBA' },
  /** SGO listed this player on two teams at once. Nothing changes. */
  contradictory: { id: 'CASEY_BOTHWAYS_1_NBA', name: 'Casey Bothways', team: 'ATLANTA_HAWKS_NBA', other: 'CHICAGO_BULLS_NBA' },
  /** SGO replaced the id; the stored participant stays. */
  newProviderId: { id: 'PAT_RENUMBER_1_NBA', newId: 'PAT_RENUMBER_9_NBA', name: 'Pat Renumber', team: 'PHOENIX_SUNS_NBA' },
  accent: { id: 'JOSE_ANOVIEJO_1_NBA', name: 'José Añoviejo', team: 'MILWAUKEE_BUCKS_NBA' },
} as const;

const HURT = { source: 'fixture', status: 'out', injuryNote: 'Ankle', lastUpdatedAt: '2026-12-23T18:00:00.000Z', providerParticipantId: CAST.injuredTransfer.id, metadata: {} };

export function disposableCatalog(teamsBySport: Readonly<Record<string, string[]>>) {
  const stored: ParticipantUpsertInput[] = [];
  const now: FakeSgoData['players'] = [];
  const store = (sport: string, externalId: string, displayName: string, metadata: Record<string, unknown>) =>
    stored.push({ externalId, displayName, participantType: 'player', sport, league: sport, metadata });
  const list = (sport: string, playerID: string, name: string, teamID: string, extra: Record<string, unknown> = {}) =>
    now.push({ playerID, leagueID: sport, teamID, names: { display: name }, position: POSITION[sport]?.[0], jerseyNumber: 11, ...extra });
  const details = (teamId: string | null, position: string | null = null, jersey: string | null = null) => ({
    headshot_url: null, position, jersey_number: jersey, team_external_id: teamId,
  });

  const c = CAST;
  store('NBA', c.injuredTransfer.id, c.injuredTransfer.name, { ...details(c.injuredTransfer.from, 'SG', '7'), headshot_url: 'https://example.test/river.png', availability: HURT });
  list('NBA', c.injuredTransfer.id, c.injuredTransfer.name, c.injuredTransfer.to, { jerseyNumber: undefined });
  store('NBA', c.stale.id, c.stale.name, details(c.stale.team, 'C', '44'));
  store('NBA', c.noTeam.id, c.noTeam.name, details(null));
  store('NBA', c.firstLink.id, c.firstLink.name, details(null));
  list('NBA', c.firstLink.id, c.firstLink.name, c.firstLink.to);
  c.sameName.ids.forEach((id, i) => {
    store('NBA', id, c.sameName.name, details(c.sameName.teams[i] as string));
    list('NBA', id, c.sameName.name, c.sameName.teams[i] as string);
  });
  store('NBA', c.ambiguous.id, c.ambiguous.name, details(c.ambiguous.team));
  list('NBA', c.ambiguous.newId, c.ambiguous.name, c.ambiguous.team);
  store('NBA', c.contradictory.id, c.contradictory.name, details(c.contradictory.team));
  list('NBA', c.contradictory.id, c.contradictory.name, c.contradictory.team);
  list('NBA', c.contradictory.id, c.contradictory.name, c.contradictory.other, { listedBy: c.contradictory.other });
  store('NBA', c.newProviderId.id, c.newProviderId.name, details(c.newProviderId.team));
  list('NBA', c.newProviderId.newId, c.newProviderId.name, c.newProviderId.team, { aliases: [c.newProviderId.id] });
  store('NBA', c.accent.id, c.accent.name, details(c.accent.team));
  list('NBA', c.accent.id, c.accent.name, c.accent.team);

  let person = 0;
  const invent = (sport: string, i: number) => {
    const n = person++;
    const first = FIRST[n % FIRST.length] as string;
    const block = Math.floor(n / FIRST.length);
    const last = `${START[block % START.length]}${END[Math.floor(block / START.length) % END.length]}`;
    const position = POSITION[sport]?.[i % (POSITION[sport]?.length ?? 1)] ?? null;
    return { id: `${first}_${last}_1_${sport}`.toUpperCase(), name: `${first} ${last}`, position, jersey: i % 99 };
  };
  const teamOf = (sport: string, i: number) => {
    const teams = teamsBySport[sport] ?? [];
    return teams[i % teams.length] as string;
  };
  for (const [sport, count] of Object.entries(COUNTS)) {
    const already = stored.filter((row) => row.sport === sport).length;
    for (let i = 0; i < count - already; i += 1) {
      const who = invent(sport, i);
      const team = teamOf(sport, i);
      store(sport, who.id, who.name, details(team));
      // Three baseball moves go through; twelve hockey moves are over the limit and wait.
      const moved = (sport === 'MLB' && i < 3) || (sport === 'NHL' && i < 12);
      list(sport, who.id, who.name, moved ? teamOf(sport, i + 1) : team, { position: who.position, jerseyNumber: who.jersey });
    }
  }
  for (let i = 0; i < NEW_NFL_PLAYERS; i += 1) {
    const who = invent('NFL', i);
    list('NFL', who.id, who.name, teamOf('NFL', i), { position: who.position, jerseyNumber: who.jersey });
  }
  // Marked the way real proof rows are, with names that would show up in a search.
  for (let i = 0; i < 26; i += 1) {
    store('NBA', `proof-fixture-${i}`, i === 0 ? c.injuredTransfer.name : `Proof Fixture ${i}`, { proofIssue: i % 2 ? 'UTV2-614' : 'UTV2-618' });
  }
  const provider: FakeSgoData = {
    teams: Object.entries(teamsBySport).flatMap(([sport, ids]) => ids.map((teamID) => ({ teamID, leagueID: sport, names: { long: teamID } }))),
    players: now,
  };
  return { stored, provider };
}
