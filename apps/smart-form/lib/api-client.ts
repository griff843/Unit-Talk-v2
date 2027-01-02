import { getSession } from 'next-auth/react';
import type { CatalogData } from './catalog';

const API = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://127.0.0.1:4000';
const HIDDEN_SPORTSBOOK_IDS = new Set(['williamhill', 'sgo']);
const DEFAULT_OPERATOR_SPORTSBOOK = { id: 'fanatics', name: 'Fanatics' } as const;

export interface LeagueBrowseResult {
  id: string;
  sportId: string;
  displayName: string;
}

export interface ReferenceDataAvailability {
  sportId: string;
  teamsAvailable: boolean;
  playersAvailable: boolean;
}

export interface MatchupBrowseTeam {
  participantId: string;
  teamId: string | null;
  displayName: string;
  role: 'home' | 'away';
  imageUrl?: string | null;
}

export interface MatchupBrowseResult {
  eventId: string;
  externalId: string | null;
  eventName: string;
  eventDate: string;
  startTime?: string | null;
  status: string;
  sportId: string;
  leagueId: string | null;
  teams: MatchupBrowseTeam[];
}

export interface BrowseSearchResult {
  resultType: 'player' | 'team' | 'matchup';
  participantId: string | null;
  displayName: string;
  contextLabel: string;
  teamId: string | null;
  teamName: string | null;
  matchup: MatchupBrowseResult;
}

export interface EventParticipantBrowseResult {
  participantId: string;
  canonicalId: string | null;
  participantType: 'team' | 'player';
  displayName: string;
  role: string;
  teamId: string | null;
  teamName: string | null;
  imageUrl?: string | null;
}

export interface EventOfferBrowseResult {
  sportsbookId: string | null;
  sportsbookName: string | null;
  marketTypeId: string | null;
  marketDisplayName: string;
  participantId: string | null;
  participantName: string | null;
  line: number | null;
  overOdds: number | null;
  underOdds: number | null;
  snapshotAt: string;
  providerKey: string;
  providerMarketKey: string;
  providerParticipantId: string | null;
}

/** Freshness of `EventBrowseResult.offers` (WORK-2026110705). Mirrors @unit-talk/db EventOffersState. */
export interface EventOffersState {
  status: 'fresh' | 'stale' | 'empty';
  newestObservedAt: string | null;
  freshSince: string;
  truncated: boolean;
}

export interface EventBrowseResult {
  eventId: string;
  externalId: string | null;
  eventName: string;
  eventDate: string;
  startTime?: string | null;
  status: string;
  sportId: string;
  leagueId: string | null;
  participants: EventParticipantBrowseResult[];
  offers: EventOfferBrowseResult[];
  offersState?: EventOffersState;
}

export interface SubmitPickPayload {
  source: string;
  submittedBy?: string;
  market: string;
  selection: string;
  line?: number;
  odds?: number;
  stakeUnits?: number;
  confidence?: number;
  eventName?: string;
  metadata?: Record<string, unknown>;
  /** A parlay's legs, each what it would be as a single pick. */
  legs?: SubmitPickPayload[];
}

/**
 * The submission response.
 *
 * UTV2-1925: the four fields below `lifecycleState` were already being SENT by
 * `submitPickController` and were already arriving at runtime -- this type
 * simply stopped declaring them, so the receipt had no typed access to what the
 * server actually determined and fell back to asserting it from client form
 * state. They are optional rather than required because an older API build may
 * omit them, and "the server did not say" must stay distinguishable from "the
 * server said no". See `resolveDeliveryDisposition`.
 */
export interface SubmitPickResult {
  submissionId: string;
  pickId: string;
  lifecycleState: string;
  /** Whether the server created a delivery record. The one positive delivery fact. */
  outboxEnqueued?: boolean;
  promotionStatus?: string;
  promotionTarget?: string | null;
  shadowMode?: boolean;
  governanceBrake?: boolean;
  /** The server's delivery decision: `track-only`, `delivered` or `delivery-refused`. */
  deliveryPosture?: 'track-only' | 'delivered' | 'delivery-refused';
  /** Present only with `deliveryPosture: 'delivery-refused'`. */
  deliveryRefusedReason?: string;
  /** The governed member-facing target, present whenever a human delivery was attempted. */
  deliveryTarget?: string;
  /** The same pick was already saved, so nothing new was. */
  duplicate?: boolean;
  savedAt?: string;
  savedUnits?: number;
}

function normalizeCatalogData(data: unknown): CatalogData {
  const catalog = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const rawCappers = Array.isArray(catalog.cappers) ? catalog.cappers : [];
  const rawSportsbooks = Array.isArray(catalog.sportsbooks) ? catalog.sportsbooks : [];

  const cappers = rawCappers.flatMap((entry) => {
      if (typeof entry === 'string') {
        const normalizedId = entry.trim();
        return normalizedId ? [{ id: normalizedId, displayName: normalizedId }] : [];
      }

      if (!entry || typeof entry !== 'object') {
        return [];
      }

      const capper = entry as { id?: unknown; displayName?: unknown };
      const normalizedId = typeof capper.id === 'string' ? capper.id.trim() : '';
      const normalizedDisplayName =
        typeof capper.displayName === 'string' ? capper.displayName.trim() : '';

      if (!normalizedId && !normalizedDisplayName) {
        return [];
      }

      return [{
        id: normalizedId || normalizedDisplayName,
        displayName: normalizedDisplayName || normalizedId,
      }];
    });

  const sportsbooks = rawSportsbooks.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') {
      return [];
    }

    const sportsbook = entry as { id?: unknown; name?: unknown; displayName?: unknown };
    const normalizedId = typeof sportsbook.id === 'string' ? sportsbook.id.trim().toLowerCase() : '';
    const normalizedName =
      typeof sportsbook.name === 'string'
        ? sportsbook.name.trim()
        : typeof sportsbook.displayName === 'string'
          ? sportsbook.displayName.trim()
          : '';

    if (!normalizedId || !normalizedName || HIDDEN_SPORTSBOOK_IDS.has(normalizedId)) {
      return [];
    }

    return [{ id: normalizedId, name: normalizedName }];
  });

  const dedupedSportsbooks = Array.from(
    new Map(
      [...sportsbooks, DEFAULT_OPERATOR_SPORTSBOOK].map((sportsbook) => [sportsbook.id, sportsbook]),
    ).values(),
  ).sort((left, right) => left.name.localeCompare(right.name));

  return {
    sports: Array.isArray(catalog.sports) ? catalog.sports : [],
    sportsbooks: dedupedSportsbooks,
    ticketTypes: Array.isArray(catalog.ticketTypes) ? catalog.ticketTypes : [],
    cappers,
    ...(Array.isArray(catalog.officialPickSports)
      ? { officialPickSports: catalog.officialPickSports.filter((sport): sport is string => typeof sport === 'string') }
      : {}),
  };
}

async function readJsonResponse<T>(res: Response, fallbackMessage: string): Promise<T> {
  const json = await res.json();
  if (!res.ok) {
    throw new Error(json.error?.message ?? `${fallbackMessage}: ${res.status}`);
  }
  return json.data as T;
}

/** How long an answer asked for early may wait to be used. */
const EARLY_MS = 15_000;
const early = new Map<string, { response: Promise<Response | null>; askedAt: number }>();

/** Ask now for what the next screen needs. Used once, by the same read below; a failure is asked again there. */
function askEarly(key: string, url: string) {
  const asked = early.get(key);
  if (asked && Date.now() - asked.askedAt < EARLY_MS) return;
  early.set(key, { response: fetch(url).then((res) => (res.ok ? res : null), () => null), askedAt: Date.now() });
}

async function read(key: string, url: string): Promise<Response> {
  const asked = early.get(key);
  early.delete(key);
  const answer = asked && Date.now() - asked.askedAt < EARLY_MS ? await asked.response : null;
  return answer ?? fetch(url);
}

const catalogUrl = `${API}/api/reference-data/catalog`;
const availabilityUrl = (sportId: string) => `${API}/api/reference-data/availability?sport=${encodeURIComponent(sportId)}`;
const matchupsUrl = (sportId: string, date: string) =>
  `${API}/api/reference-data/matchups?${new URLSearchParams({ sport: sportId, date }).toString()}`;
function eventBrowseUrl(eventId: string, options?: { recentSince?: string }) {
  const query = options?.recentSince ? `?${new URLSearchParams({ recentSince: options.recentSince }).toString()}` : '';
  return `${API}/api/reference-data/events/${encodeURIComponent(eventId)}/browse${query}`;
}

/** The form opens on the last sport's games today: ask for all of it at once, while the sign-in is checked. */
export function askForOpeningScreen(sportId: string | null, date: string) {
  askEarly(catalogUrl, catalogUrl);
  if (!sportId) return;
  askEarly(matchupsUrl(sportId, date), matchupsUrl(sportId, date));
  askEarly(availabilityUrl(sportId), availabilityUrl(sportId));
}

/** A finger on a game: its prices are on the way before the tap ends. */
export function askForEvent(eventId: string, options?: { recentSince?: string }) {
  askEarly(`event:${eventId}`, eventBrowseUrl(eventId, options));
}

export async function getCatalog(): Promise<CatalogData> {
  const res = await read(catalogUrl, catalogUrl);
  return normalizeCatalogData(await readJsonResponse<unknown>(res, 'Reference data unavailable'));
}

export async function getLeagues(sportId: string): Promise<LeagueBrowseResult[]> {
  const res = await fetch(`${API}/api/reference-data/leagues?sport=${encodeURIComponent(sportId)}`);
  return readJsonResponse<LeagueBrowseResult[]>(res, 'Leagues unavailable');
}

export async function getReferenceDataAvailability(
  sportId: string,
): Promise<ReferenceDataAvailability> {
  const res = await read(availabilityUrl(sportId), availabilityUrl(sportId));
  return readJsonResponse<ReferenceDataAvailability>(res, 'Reference data availability unavailable');
}

export async function getMatchups(sportId: string, date: string): Promise<MatchupBrowseResult[]> {
  const res = await read(matchupsUrl(sportId, date), matchupsUrl(sportId, date));
  return readJsonResponse<MatchupBrowseResult[]>(res, 'Matchups unavailable');
}

export async function getEventBrowse(
  eventId: string,
  options?: { recentSince?: string },
): Promise<EventBrowseResult> {
  const res = await read(`event:${eventId}`, eventBrowseUrl(eventId, options));
  return readJsonResponse<EventBrowseResult>(res, 'Event browse unavailable');
}

export async function searchBrowse(sportId: string, date: string, query: string): Promise<BrowseSearchResult[]> {
  const params = new URLSearchParams({
    sport: sportId,
    date,
    q: query.trim(),
  });
  const res = await fetch(`${API}/api/reference-data/search?${params.toString()}`);
  return readJsonResponse<BrowseSearchResult[]>(res, 'Search unavailable');
}

/**
 * Choose the bearer a submission is sent with.
 *
 * The Auth.js session wins whenever one exists. It is server-signed and was
 * just used to admit the operator to `/submit`; the recovery token is an
 * operator-pasted string this client cannot verify. Preferring the stored token
 * meant that a single stale, expired, or forged recovery token turned every
 * submission from an otherwise authenticated capper into a 401 — the session
 * opened the page and the bad bearer then failed the request.
 *
 * The recovery token remains the fallback for the operator-recovery path, where
 * there is no session at all.
 */
export function resolveSubmitAuthorization(input: {
  sessionToken?: string | null;
  storedRecoveryToken?: string | null;
}): string | null {
  const sessionToken = input.sessionToken?.trim();
  if (sessionToken) return `Bearer ${sessionToken}`;
  const recoveryToken = input.storedRecoveryToken?.trim();
  if (recoveryToken) return `Bearer ${recoveryToken}`;
  return null;
}

/**
 * A refused submission, carrying the API's error `code` and optional `details` (for example
 * the catalog candidates of a 409 SMART_FORM_MANUAL_PLAYER_CONFIRMATION_REQUIRED). `message`
 * is the API's message, exactly as before.
 */
export class SubmitPickError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly details: unknown,
  ) {
    super(message);
    this.name = 'SubmitPickError';
  }
}

/**
 * The answer never arrived or can't be trusted: the connection dropped, or the server failed
 * partway. The pick may already be saved and posted, so the form must not call it a failure.
 * Sending the same slip again is safe: the API finds the saved pick and answers "Already in".
 */
export class SubmitUnconfirmedError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(
      'We didn\'t get an answer, so this may already be in. Wait a few seconds, then submit again without changing anything: ' +
        'it can\'t be saved twice, and the form will say "Already in" if it was.',
      options,
    );
    this.name = 'SubmitUnconfirmedError';
  }
}

export function submitFailureTitle(error: unknown): string {
  return error instanceof SubmitUnconfirmedError ? 'Not confirmed' : 'Submission failed';
}

/**
 * The toast text for a refused submission. The API names players and teams by id, which
 * means nothing to a capper; the one case a roster refresh produces (a player who moved
 * since the slip was built) is said in words with the names on the slip. Every other
 * refusal keeps the API's message.
 */
export function describeSubmitFailure(
  error: unknown,
  slip: { player?: string | null | undefined; team?: string | null | undefined } = {},
): string {
  if (!(error instanceof Error)) return 'Unknown error';
  if (
    error instanceof SubmitPickError &&
    error.code === 'SMART_FORM_RELATIONSHIP_INVALID' &&
    /is not assigned to team/.test(error.message)
  ) {
    const player = slip.player?.trim() || 'This player';
    const team = slip.team?.trim();
    return `${player} is no longer on ${team ? `the ${team}` : 'that team'} in the current roster. ` +
      'Choose the team again and search for the player, then submit.';
  }
  return error.message;
}

export async function submitPick(payload: SubmitPickPayload): Promise<SubmitPickResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  // The API validates the bearer and derives capperId from the claim.
  try {
    if (typeof window !== 'undefined') {
      const session = await getSession();
      let storedRecoveryToken: string | null = null;
      try {
        storedRecoveryToken = localStorage.getItem('ut_capper_token');
      } catch {
        // Storage can throw in private windows; the session bearer still applies.
      }
      const authorization = resolveSubmitAuthorization({
        sessionToken: session?.authToken ?? null,
        storedRecoveryToken,
      });
      if (authorization) headers['Authorization'] = authorization;
    }
  } catch {
    // Ignore session errors — request proceeds without auth header (API may 401)
  }
  const body = JSON.stringify(payload);
  let res: Response;
  let json;
  try {
    res = await fetch(`${API}/api/submissions`, { method: 'POST', headers, body });
    json = await res.json();
  } catch (cause) {
    throw new SubmitUnconfirmedError({ cause });
  }
  if (res.status >= 500) throw new SubmitUnconfirmedError({ cause: json?.error });
  if (!res.ok) {
    const error = json?.error;
    throw new SubmitPickError(
      error?.message ?? `Submit failed: ${res.status}`,
      res.status,
      typeof error?.code === 'string' ? error.code : null,
      error?.details,
    );
  }
  return json.data as SubmitPickResult;
}
