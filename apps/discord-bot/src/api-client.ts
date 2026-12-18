/**
 * Typed API client for apps/api.
 *
 * All command handlers receive an ApiClient - they do not construct raw
 * fetch() calls inline. This ensures the base URL, timeout, and error
 * handling are consistent and testable across all commands.
 *
 * Boundary rules (enforced here, not just in docs):
 *   - DB access is prohibited - no Supabase imports, no direct DB calls
 *   - All mutations go through POST /api/submissions or other ratified routes
 *   - Override authority (applyPromotionOverride) is prohibited from the bot
 */
export interface ApiClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  getPicksByStatus?(statuses: string[], limit?: number): Promise<PicksQueryResponse>;
  getRecentSettlements?(limit?: number): Promise<SettlementsRecentResponse>;
  getRecentAlerts?(
    limit?: number,
    minTier?: 'notable' | 'alert-worthy',
  ): Promise<AlertsRecentResponse>;
  getAlertStatus?(): Promise<AlertStatusResponse>;
  syncMemberTier?(params: {
    discord_id: string;
    tier: string;
    action: 'activate' | 'deactivate';
    source: 'discord-role';
  }): Promise<void>;
}

export type FetchImpl = typeof fetch;

export interface MemberTierSyncFailure {
  event: 'member_tier_sync.failed';
  status: number | null;
  discordId: string;
  tier: string;
  action: 'activate' | 'deactivate';
  /** Bounded, stable code: `http_<status>`, `network_error` or `unexpected_error`. */
  code: string;
}

function memberTierSyncFailureCode(err: unknown): string {
  if (err instanceof ApiClientError && typeof err.status === 'number') {
    return `http_${err.status}`;
  }
  return err instanceof Error ? 'network_error' : 'unexpected_error';
}

/**
 * The structured shape of a failed member-tier sync. It carries the HTTP
 * status and a bounded code only: never the API key, and never the response
 * body or the error message (`ApiClientError.message` embeds the body).
 */
export function buildMemberTierSyncFailure(
  params: { discord_id: string; tier: string; action: 'activate' | 'deactivate' },
  err: unknown,
): MemberTierSyncFailure {
  return {
    event: 'member_tier_sync.failed',
    status: err instanceof ApiClientError && typeof err.status === 'number' ? err.status : null,
    discordId: params.discord_id,
    tier: params.tier,
    action: params.action,
    code: memberTierSyncFailureCode(err),
  };
}

export interface AlertsRecentResponse {
  detections: Array<{
    id: string;
    eventId: string;
    marketKey: string;
    bookmakerKey: string;
    marketType: 'spread' | 'total' | 'moneyline' | 'player_prop';
    direction: 'up' | 'down';
    tier: 'notable' | 'alert-worthy';
    oldLine: number;
    newLine: number;
    lineChange: number;
    lineChangeAbs: number;
    velocity: number | null;
    timeElapsedMinutes: number;
    currentSnapshotAt: string;
    notified: boolean;
    cooldownExpiresAt: string | null;
  }>;
  total: number;
}

export interface AlertStatusResponse {
  enabled: boolean;
  dryRun: boolean;
  systemPicksEnabled: boolean;
  effectiveMode: 'disabled' | 'dry-run' | 'live';
  minTier: string;
  lookbackMinutes: number;
  activeSports: string[];
  systemPickEligibleMarketTypes: string[];
  systemPickBlockedMarketTypes: string[];
  last1h: {
    notable: number;
    alertWorthy: number;
    notified: number;
  };
  lastDetectedAt: string | null;
}

export interface PicksQueryResponse {
  picks: QueriedPick[];
  count: number;
}

export interface QueriedPick {
  id: string;
  market: string;
  selection: string;
  odds: number | null;
  stake_units: number | null;
  status: string;
  source: string;
  created_at: string;
  promotion_status: string;
  promotion_target: string | null;
  metadata: Record<string, unknown> | null;
}

export interface SettlementsRecentResponse {
  settlements: RecentSettlement[];
  count: number;
}

export interface RecentSettlement {
  id: string;
  pick_id: string;
  status: string;
  result: string | null;
  settled_at: string;
  created_at: string;
  payload: Record<string, unknown> | null;
  /** Set when this result replaced an earlier one. */
  corrected?: boolean;
  previous_result?: string | null;
}

export class ApiClientError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

/**
 * Creates an ApiClient bound to the given base URL.
 * Accepts an optional service API key and fetchImpl for testing.
 */
export function createApiClient(baseUrl: string, apiKey?: string, fetchImpl: FetchImpl = fetch): ApiClient {
  const normalizedBase = baseUrl.replace(/\/$/u, '');

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const url = `${normalizedBase}${path}`;
    const authHeader = apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {};
    const merged: RequestInit = {
      ...init,
      headers: { ...authHeader, ...(init?.headers as Record<string, string> | undefined) },
    };
    const resp = await fetchImpl(url, merged);

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      const detail = text ? ` — ${text}` : "";
      throw new ApiClientError(
        `API request failed: ${init?.method ?? "GET"} ${path} => ${resp.status}${detail}`,
        resp.status,
        text || undefined,
      );
    }

    return resp.json() as Promise<T>;
  }

  return {
    get<T>(path: string): Promise<T> {
      return request<T>(path);
    },
    post<T>(path: string, body: unknown): Promise<T> {
      return request<T>(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    },
    getRecentAlerts(
      limit = 5,
      minTier: 'notable' | 'alert-worthy' = 'notable',
    ): Promise<AlertsRecentResponse> {
      const params = new URLSearchParams({
        limit: String(limit),
        minTier,
      });
      return request<AlertsRecentResponse>(`/api/alerts/recent?${params.toString()}`);
    },
    getAlertStatus(): Promise<AlertStatusResponse> {
      return request<AlertStatusResponse>('/api/alerts/status');
    },
    getPicksByStatus(
      statuses: string[],
      limit = 50,
    ): Promise<PicksQueryResponse> {
      const params = new URLSearchParams({
        status: statuses.join(','),
        limit: String(limit),
      });
      return request<PicksQueryResponse>(`/api/picks?${params.toString()}`);
    },
    getRecentSettlements(limit = 50): Promise<SettlementsRecentResponse> {
      const params = new URLSearchParams({
        limit: String(limit),
      });
      return request<SettlementsRecentResponse>(`/api/settlements/recent?${params.toString()}`);
    },
    async syncMemberTier(params: {
      discord_id: string;
      tier: string;
      action: 'activate' | 'deactivate';
      source: 'discord-role';
    }): Promise<void> {
      try {
        await request<unknown>('/api/member-tiers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
        });
      } catch (err) {
        // WORK-2026101104: a refused or failed sync must be visible. Emit one
        // structured error line (status and bounded code only) and return, so one failed role sync cannot crash the bot or block the
        // other role syncs in the same guildMemberUpdate.
        console.error(
          JSON.stringify(
            buildMemberTierSyncFailure(params, err),
          ),
        );
      }
    },
  };
}
