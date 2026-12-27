import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CatalogBaseline, CatalogParticipant, RosterRule } from './types.js';

/**
 * Synthetic data for the dry run's tests. Team ids are the ones our catalog really uses;
 * every person is invented.
 */

let counter = 0;
const uuid = () => `00000000-0000-4000-8000-${String((counter += 1)).padStart(12, '0')}`;

export function team(sport: string, externalId: string, name: string, metadata = {}): CatalogParticipant {
  return { id: uuid(), external_id: externalId, participant_type: 'team', sport, league: sport, display_name: name, metadata };
}

export function player(
  sport: string,
  externalId: string,
  name: string,
  teamExternalId: string | null,
  metadata = {},
): CatalogParticipant {
  return {
    id: uuid(),
    external_id: externalId,
    participant_type: 'player',
    sport,
    league: sport,
    display_name: name,
    metadata: { headshot_url: null, position: 'G', jersey_number: '1', team_external_id: teamExternalId, ...metadata },
  };
}

/** Lets a test plan a league of a few people. The real sizes have their own tests. */
export const ANY_ROSTER: Readonly<Record<string, RosterRule>> = Object.fromEntries(
  ['NBA', 'NFL', 'MLB', 'NHL', 'NCAAF'].map((sport) => [sport, { teams: null, minPlayers: 0, maxPlayers: Infinity }]),
);

const LEAGUES = ['NBA', 'NFL', 'MLB', 'NHL', 'WNBA', 'NCAAF', 'NCAAB', 'Soccer', 'MMA', 'Tennis'];

export function baselineOf(participants: CatalogParticipant[]): CatalogBaseline {
  return {
    exportedAt: '2026-12-24T00:00:00Z',
    sports: LEAGUES.map((id) => ({ id, display_name: id })),
    leagues: LEAGUES.map((id) => ({ id: id.toLowerCase(), sport_id: id, display_name: id })),
    participants,
  };
}

export interface FakeSgoData {
  teams: Array<Record<string, unknown> & { teamID: string; leagueID: string }>;
  players: Array<Record<string, unknown> & { playerID: string; teamID?: string; listedBy?: string }>;
}

export interface FakeSgo {
  origin: string;
  requests: Array<{ path: string; hadKeyInUrl: boolean; keyHeader: string | undefined }>;
  /** `body` replaces the answer; by default a failure says `success: false`. */
  fail: (match: string, status: number, times?: number, body?: unknown) => void;
  close: () => Promise<void>;
}

/** A loopback SGO with real paging. `pageSize` caps pages below the requested limit. */
export async function startFakeSgo(data: FakeSgoData, options: { pageSize?: number; monthlyUsed?: number } = {}): Promise<FakeSgo> {
  const requests: FakeSgo['requests'] = [];
  const failures: Array<{ match: string; status: number; times: number; body: unknown }> = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake');
    requests.push({
      path: `${url.pathname}${url.search}`,
      hadKeyInUrl: /apikey/i.test(url.search),
      keyHeader: request.headers['x-api-key'] as string | undefined,
    });
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const failure = failures.find((entry) => entry.times > 0 && `${url.pathname}${url.search}`.includes(entry.match));
    if (failure) {
      failure.times -= 1;
      return send(failure.status, failure.body);
    }
    if (url.pathname === '/v2/account/usage') {
      const window = (requestsMax: number, objectsMax: number | 'unlimited', objectsUsed = 0) => ({
        maxRequestsPerInterval: requestsMax,
        maxEntitiesPerInterval: objectsMax,
        currentIntervalRequests: 0,
        currentIntervalEntities: objectsUsed,
      });
      return send(200, {
        data: {
          rateLimits: {
            'per-minute': window(1000, 'unlimited'),
            'per-hour': window(50_000, 250_000),
            'per-day': window(500_000, 3_000_000),
            'per-month': window(1_000_000, 100_000, options.monthlyUsed ?? 0),
          },
        },
      });
    }
    if (url.pathname === '/v2/sports') return send(200, { data: [{ sportID: 'BASKETBALL', name: 'Basketball' }] });
    if (url.pathname === '/v2/leagues') {
      return send(200, {
        data: [
          { leagueID: 'NBA', sportID: 'BASKETBALL', name: 'NBA', enabled: true },
          { leagueID: 'EPL', sportID: 'SOCCER', name: 'Premier League', enabled: true },
        ],
      });
    }
    const rows =
      url.pathname === '/v2/teams'
        ? data.teams.filter((entry) => entry.leagueID === url.searchParams.get('leagueID'))
        : data.players
            .filter((entry) => (entry.listedBy ?? entry.teamID) === url.searchParams.get('teamID'))
            .map(({ listedBy: _listedBy, ...entry }) => entry);
    const size = Math.min(Number(url.searchParams.get('limit') ?? 10), options.pageSize ?? 250);
    const start = Number(url.searchParams.get('cursor') ?? 0);
    const page = rows.slice(start, start + size);
    // Like SGO, a full last page still offers a cursor, and the page after it succeeds with no rows.
    return send(200, { success: true, data: page, ...(page.length === size ? { nextCursor: String(start + size) } : {}) });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    fail: (match, status, times = 1, body = { success: false }) => failures.push({ match, status, times, body }),
    close: () => new Promise((done) => server.close(() => done())),
  };
}
