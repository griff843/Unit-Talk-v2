'use client';

import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { BrandLogo } from './BrandLogo';
import { useForm, useWatch, type FieldErrors, type UseFormReturn } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import type {
  BrowseSearchResult,
  EventBrowseResult,
  EventOfferBrowseResult,
  MatchupBrowseResult,
  ReferenceDataAvailability,
  SubmitPickPayload,
  SubmitPickResult,
} from '@/lib/api-client';
import {
  askForEvent,
  getCatalog,
  getEventBrowse,
  getMatchups,
  getReferenceDataAvailability,
  searchBrowse,
  describeSubmitFailure,
  submitFailureTitle,
  submitPick,
} from '@/lib/api-client';
import type { CapperDefinition, CatalogData, SportDefinition, SportsbookDefinition } from '@/lib/catalog';
import {
  buildParticipantSearchUrl,
  buildParticipantSearchEmptyMessage,
  isRecord,
  normalizeParticipantSearchResults,
  type ParticipantSearchType,
  type ParticipantSuggestion,
} from '@/lib/participant-search';
import {
  buildManualEnteredParticipants,
  buildSubmissionPayload,
  canOfferManualPlayer,
  describeSearchResultContext,
  describeOffersState,
  describeUnreadOffers,
  formatObservedAt,
  easternDateIso,
  describeInvalidFields,
  describeStartedGame,
  distributionModeFor,
  findPlayerSide,
  isSameSide,
  evaluateSubmissionGuards,
  getMarketTypesForSport,
  getStatTypesForSport,
  hasOnePersonSides,
  inferStatTypeFromMarketTypeId,
  mapOfferToFormMarketType,
  MANUAL_PLAYER_PROVENANCE,
  resolveOfferMarketTypeId,
  resolveSportsbookId,
  withManualPlayer,
  withPlayerSides,
  manualPlayerCandidateSide,
  readManualPlayerCandidates,
  type PlayerSearchResolution,
  type SmartFormIdentityMode,
} from '@/lib/form-utils';
import { BEST_BET_UNITS, BREAKDOWN_RISK_MAX, BREAKDOWN_WHY_MAX } from '@unit-talk/contracts/submission';
import {
  betFormSchema,
  clampUnits,
  UNITS_PRESETS,
  UNITS_STEP,
  type BetFormValues,
  type MarketTypeId,
} from '@/lib/form-schema';
import {
  getMarketTypeLabel,
  isMoneylineMarketType,
  isSpreadMarketType,
  isTotalMarketType,
  getMarketTypeFamily,
} from '@/lib/market-types';
import { Button } from '@/components/ui/button';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useToast } from '@/components/ui/use-toast';
import { cn } from '@/lib/utils';
import { formatTimeInEST } from '@/lib/betting-utils';
import { lineInputExample, matchupInputExample } from '@/lib/input-examples';
import { createSessionSubmissionGuard } from '@/lib/submission-guard';
import { isQaAuthBypassEnabled } from '@/lib/auth-config';
import { deriveMatchupTeamChoices, isMissingQaIdentity, type MatchupTeamChoice } from '@/lib/team-choice';
import {
  addLeg,
  buildParlayPayload,
  legRefusalMessages,
  moveLeg,
  parlayOdds,
  parlayProblem,
  removeLeg,
  revalidateSlip,
  summarizeSlip,
  isSameBet,
  type SlipLeg,
} from '@/lib/bet-slip';
import { Spinner } from '@/components/ui/spinner';
import { SignedNumberInput } from '@/components/SignedNumberInput';
import { getStoredCapperClaims, clearStoredToken } from '@/lib/auth-token';
import type {
  CanonicalParticipantIdentity,
  CanonicalParticipantResolution,
  ManualPlayerCandidate,
  SmartFormParticipantResolution,
} from '@unit-talk/contracts';
import {
  buildOfferQuote,
  describeOfferAge,
  editedQuoteFields,
  OFFER_STALE_MINUTES,
  recheckOffer,
} from '@/lib/offer-quote';
import { BetSlipPanel } from './BetSlipPanel';
import { mediaTeamParticipantId } from '@/lib/participant-media';
import { MarketTypeGrid } from './MarketTypeGrid';
import { teamColor } from '@/lib/team-colors';
import { smallImageUrl, showStoredImage } from '@/lib/participant-media';
import { LAST_SPORT_KEY, recall, remember } from '@/lib/remembered';
import { LatePickDialog } from './LatePickDialog';
import { Plate } from '@/components/Plate';
import { carry, changeScreen, isPhone, isTicketField, selectionIssues, usePhoneBack, type PhoneStep } from '@/lib/phone-steps';
import { ParlayReceipt, SuccessReceipt, type SubmittedParlay } from './SuccessReceipt';

export { buildParticipantSearchUrl, normalizeParticipantSearchResults };

const PARTICIPANT_QUERY_MIN = 2;
const BROWSE_SEARCH_MIN = 2;
const OFFER_STALE_NOTE_MINUTES = 120;
const LIVE_OFFER_RECENCY_HOURS = 6;
const DEFAULT_OPERATOR_SPORTSBOOK_ID = 'fanatics';
const PRIMARY_SPORTSBOOKS = ['fanatics', 'fanduel', 'draftkings', 'bet365', 'betmgm', 'pinnacle', 'bovada'] as const;
const CONVICTION_PRESETS = [6, 7, 8, 9, 10] as const;
const SPORTSBOOK_SESSION_KEY = 'ut_last_sportsbook';
/** Remembers on this device whether the capper last browsed games or typed them in. */
const ENTRY_MODE_KEY = 'ut_entry_mode';
const LAST_MARKET_KEY = 'ut_last_market';
const CAPPER_SESSION_KEY = 'ut_last_capper';
const TEAM_SPORTS = new Set(['NFL', 'NCAAF', 'NBA', 'WNBA', 'NCAAB', 'MLB', 'NHL', 'Soccer']);

type BrowseMode = 'live-offer' | 'manual';
type LiveEntryMode = 'browse' | 'search';
type OfferSelectionSide = 'over' | 'under' | 'side';
type ParticipantFieldName = 'playerName' | 'team' | 'awayParticipantName' | 'homeParticipantName';
type ParticipantSearchResolution = PlayerSearchResolution;

interface SelectedOfferState {
  offer: EventOfferBrowseResult;
  side: OfferSelectionSide;
}

interface ParticipantAutocompleteFieldProps {
  form: UseFormReturn<BetFormValues>;
  name: ParticipantFieldName;
  label: string;
  placeholder: string;
  searchType: ParticipantSearchType;
  eventId?: string | null;
  teamId?: string | null;
  sport: string;
  datasetAvailable?: boolean | null;
  /** The same team's other id. Search may name a player's team by either. */
  teamAlias?: string | null;
  allowedParticipantIds?: ReadonlySet<string> | null;
  onSuggestionSelected: (suggestion: ParticipantSuggestion) => void | Promise<void>;
  onManualChange: (value: string) => void;
  onResolutionStateChange?: (state: ParticipantSearchResolution) => void;
  disabledOverride?: boolean;
}

function roleSortOrder(role: string) {
  return role === 'home' ? 0 : role === 'away' ? 1 : 2;
}

function formatMatchup(matchup: MatchupBrowseResult) {
  const orderedTeams = [...matchup.teams].sort(
    (left, right) => roleSortOrder(left.role) - roleSortOrder(right.role),
  );
  if (orderedTeams.length >= 2) {
    return `${orderedTeams[1]?.displayName ?? 'Away'} @ ${orderedTeams[0]?.displayName ?? 'Home'}`;
  }
  return matchup.eventName;
}

function getRelativeDayPrefix(dateStr: string): string {
  const now = new Date();
  const today = easternDateIso(now);
  const todayParts = today.split('-').map((value) => Number.parseInt(value, 10));
  const tomorrow = easternDateIso(
    new Date(Date.UTC((todayParts[0] ?? 0), (todayParts[1] ?? 1) - 1, (todayParts[2] ?? 1) + 1, 12)),
  );
  if (dateStr === today) return 'Today · ';
  if (dateStr === tomorrow) return 'Tomorrow · ';
  return '';
}

function formatTimestampLabel(isoString: string) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoString)) {
    const prefix = getRelativeDayPrefix(isoString);
    const [year, month, day] = isoString.split('-').map((value) => Number.parseInt(value, 10));
    const dateOnly = new Date(year, (month ?? 1) - 1, day ?? 1);
    const formatted = dateOnly.toLocaleDateString([], {
      month: 'short',
      day: 'numeric',
    });
    return `${prefix}${formatted}`;
  }

  const timestamp = new Date(isoString);
  if (Number.isNaN(timestamp.getTime())) {
    return 'Unknown time';
  }
  const dateStr = easternDateIso(timestamp);
  const prefix = getRelativeDayPrefix(dateStr);
  return `${prefix}${formatTimeInEST(timestamp)} ET`;
}

function buildSearchResultTone(resultType: BrowseSearchResult['resultType']) {
  if (resultType === 'player') {
    return 'PLAYER';
  }
  if (resultType === 'team') {
    return 'TEAM';
  }
  return 'MATCHUP';
}

function getOfferAgeMinutes(snapshotAt: string) {
  const parsed = Date.parse(snapshotAt);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return Math.max(0, Math.floor((Date.now() - parsed) / 60000));
}

function isLiveGame(matchup: Pick<MatchupBrowseResult, 'startTime' | 'status'> | null | undefined) {
  if (!matchup?.startTime) {
    return false;
  }

  const startTime = Date.parse(matchup.startTime);
  if (Number.isNaN(startTime) || startTime >= Date.now()) {
    return false;
  }

  const status = matchup.status.trim().toLocaleLowerCase();
  return status !== 'final' && status !== 'cancelled';
}

function buildEventBrowseOptions(matchup: MatchupBrowseResult | null) {
  if (!isLiveGame(matchup)) {
    return undefined;
  }

  return {
    recentSince: new Date(Date.now() - LIVE_OFFER_RECENCY_HOURS * 60 * 60 * 1000).toISOString(),
  };
}

function getLatestOfferSnapshotAt(eventBrowse: EventBrowseResult | null) {
  if (!eventBrowse || eventBrowse.offers.length === 0) {
    return null;
  }

  return eventBrowse.offers
    .map((offer) => offer.snapshotAt)
    .filter((snapshotAt) => !Number.isNaN(Date.parse(snapshotAt)))
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0] ?? null;
}

function isOfferSnapshotStale(snapshotAt: string | null) {
  if (!snapshotAt) {
    return false;
  }

  const ageMinutes = getOfferAgeMinutes(snapshotAt);
  return ageMinutes !== null && ageMinutes > OFFER_STALE_NOTE_MINUTES;
}

function buildOfferStatus(eventBrowse: EventBrowseResult, filteredCount?: number) {
  if (eventBrowse.offers.length === 0) {
    // WORK-2026110705: stale (with its last-observed time) is not the same as no offers.
    const notice = describeOffersState(eventBrowse.offersState);
    if (notice) {
      return { tone: notice.tone, label: notice.label };
    }
    return { tone: 'none' as const, label: 'No live offers' };
  }

  // Offers exist globally but none match selected sportsbook
  if (filteredCount === 0) {
    return { tone: 'none' as const, label: 'No offers for this book' };
  }

  const ages = eventBrowse.offers
    .map((offer) => getOfferAgeMinutes(offer.snapshotAt))
    .filter((value): value is number => value !== null);
  if (ages.length === 0) {
    return { tone: 'live' as const, label: 'Live offers available' };
  }

  const youngestOfferMinutes = Math.min(...ages);
  if (youngestOfferMinutes > OFFER_STALE_MINUTES) {
    return {
      tone: 'stale' as const,
      label: `Stale offers (${youngestOfferMinutes}m old)`,
    };
  }

  return { tone: 'live' as const, label: 'Live offers available' };
}

function normalizeParticipantKey(value: string | null | undefined) {
  return value?.trim().toLocaleLowerCase() ?? null;
}

function teamMatchesMatchup(matchup: MatchupBrowseResult, teamId: string | null | undefined) {
  if (!teamId) {
    return false;
  }

  const normalizedTeamId = teamId.trim().toLocaleLowerCase();
  return matchup.teams.some((team) => {
    const canonicalTeamId = team.teamId?.trim().toLocaleLowerCase();
    const participantTeamId = team.participantId.trim().toLocaleLowerCase();
    return canonicalTeamId === normalizedTeamId || participantTeamId === normalizedTeamId;
  });
}

function offerMatchesSelectedSportsbook(
  offer: EventOfferBrowseResult,
  sportsbookValue: string | null | undefined,
) {
  const normalizedSportsbook = sportsbookValue?.trim().toLocaleLowerCase() ?? '';
  if (normalizedSportsbook.length === 0) {
    return true;
  }

  return normalizedSportsbook === (offer.sportsbookId ?? '').trim().toLocaleLowerCase() ||
    normalizedSportsbook === (offer.sportsbookName ?? '').trim().toLocaleLowerCase();
}

function buildOddsLabel(odds: number | null | undefined) {
  if (odds == null) {
    return 'Manual odds';
  }

  return odds > 0 ? `+${odds}` : `${odds}`;
}

function buildSportsbookDisplayName(offer: EventOfferBrowseResult) {
  return offer.sportsbookName?.trim() || offer.sportsbookId?.trim() || offer.providerKey;
}

function formatLineLabel(line: number | null | undefined) {
  if (line == null) {
    return null;
  }

  return line > 0 ? `+${line}` : `${line}`;
}

function parseOptionalNumber(value: string) {
  if (value.trim() === '') {
    return undefined;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function clampNumber(value: number, minimum: number, maximum: number) {
  return Math.min(maximum, Math.max(minimum, value));
}

function normalizeUnitsValue(value: string) {
  const parsed = parseOptionalNumber(value);
  if (parsed == null) {
    return undefined;
  }

  return clampUnits(parsed);
}

function normalizeConvictionValue(value: string) {
  const parsed = parseOptionalNumber(value);
  if (parsed == null) {
    return undefined;
  }

  return clampNumber(Math.round(parsed), 1, 10);
}

function readEntryMode(): BrowseMode {
  try {
    return localStorage.getItem(ENTRY_MODE_KEY) === 'manual' ? 'manual' : 'live-offer';
  } catch {
    return 'live-offer';
  }
}

function shiftDate(isoDate: string, days: number) {
  const date = new Date(`${isoDate}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Over and under as two buttons, one tap each. */
function DirectionField({ form }: { form: UseFormReturn<BetFormValues> }) {
  return (
    <FormField
      control={form.control}
      name="direction"
      render={({ field }) => (
        <FormItem>
          <FormLabel>Over / Under</FormLabel>
          <div role="group" aria-label="Over / Under" className="choice-row">
            {(['over', 'under'] as const).map((side, index) => (
              <button
                key={side}
                ref={index === 0 ? field.ref : undefined}
                type="button"
                className="choice"
                aria-pressed={field.value === side}
                onClick={() => field.onChange(side)}
              >
                {side === 'over' ? 'Over' : 'Under'}
              </button>
            ))}
          </div>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function matchupTeamKey(team: MatchupBrowseResult['teams'][number]) {
  return team.teamId ?? team.participantId;
}

function ParticipantAutocompleteField({
  form,
  name,
  label,
  placeholder,
  searchType,
  eventId,
  teamId,
  sport,
  datasetAvailable = null,
  teamAlias,
  allowedParticipantIds,
  onSuggestionSelected,
  onManualChange,
  onResolutionStateChange,
  disabledOverride = false,
}: ParticipantAutocompleteFieldProps) {
  const value = useWatch({ control: form.control, name }) ?? '';
  const [isFocused, setIsFocused] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<ParticipantSuggestion[]>([]);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const blurTimeoutRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (blurTimeoutRef.current !== null) window.clearTimeout(blurTimeoutRef.current);
  }, []);

  useEffect(() => {
    const query = value.trim();
    // Results belong to one exact query, sport, event and team scope.
    setSuggestions([]);
    setHasSearched(false);
    setSearchError(null);
    setIsLoading(false);
    if (!sport || query.length < PARTICIPANT_QUERY_MIN) {
      setSuggestions([]);
      setHasSearched(false);
      setSearchError(null);
      setIsLoading(false);
      onResolutionStateChange?.('idle');
      return;
    }

    const controller = new AbortController();
    const timeoutId = window.setTimeout(async () => {
      setIsLoading(true);
      setHasSearched(false);
      setSearchError(null);
      onResolutionStateChange?.('searching');

      try {
        const response = await fetch(buildParticipantSearchUrl(query, searchType, {
          sport,
          eventId,
          teamId,
        }), {
          signal: controller.signal,
        });
        let json: unknown = null;

        try {
          json = await response.json();
        } catch {
          json = null;
        }

        if (!response.ok) {
          const message = isRecord(json) && isRecord(json.error) && typeof json.error.message === 'string'
            ? json.error.message
            : 'Participant search unavailable';
          throw new Error(message);
        }

        if (controller.signal.aborted) return;
        const normalizedSuggestions = normalizeParticipantSearchResults(
          isRecord(json) ? json : { data: [] },
          searchType,
        );
        const scopedSuggestions = searchType === 'player' && teamId
          ? normalizedSuggestions.filter((suggestion) => suggestion.teamId === teamId || (teamAlias && suggestion.teamId === teamAlias))
          : normalizedSuggestions;
        const nextSuggestions = allowedParticipantIds
          ? scopedSuggestions.filter((suggestion) => allowedParticipantIds.has(suggestion.participantId))
          : scopedSuggestions;
        setSuggestions(nextSuggestions);
        setHasSearched(true);
        onResolutionStateChange?.(nextSuggestions.length > 0 ? 'results' : 'not-found');
      } catch (error) {
        if (controller.signal.aborted || (error as Error).name === 'AbortError') {
          return;
        }

        setSuggestions([]);
        setHasSearched(true);
        setSearchError(error instanceof Error ? error.message : 'Participant search unavailable');
        onResolutionStateChange?.('error');
      } finally {
        if (!controller.signal.aborted) setIsLoading(false);
      }
    }, 250);

    return () => {
      controller.abort();
      window.clearTimeout(timeoutId);
    };
  }, [allowedParticipantIds, eventId, name, onResolutionStateChange, searchType, sport, teamAlias, teamId, value, retryAttempt]);

  const shouldShowMenu =
    isFocused &&
    value.trim().length >= PARTICIPANT_QUERY_MIN &&
    (isLoading || hasSearched || searchError !== null);

  return (
    <FormField
      control={form.control}
      name={name}
      render={({ field }) => (
        <FormItem className="relative">
          <FormLabel>{label}</FormLabel>
          <FormControl>
                        <Input
                          {...field}
                          autoComplete="off"
                          disabled={!sport || disabledOverride}
                          placeholder={
                            !sport
                              ? 'Select a sport first'
                              : disabledOverride
                                ? 'Choose team first'
                                : placeholder
                          }
                          value={field.value ?? ''}
              onFocus={() => {
                if (blurTimeoutRef.current !== null) window.clearTimeout(blurTimeoutRef.current);
                blurTimeoutRef.current = null;
                setIsFocused(true);
              }}
              onBlur={() => {
                if (blurTimeoutRef.current !== null) window.clearTimeout(blurTimeoutRef.current);
                blurTimeoutRef.current = window.setTimeout(() => setIsFocused(false), 120);
              }}
              onChange={(event) => {
                onManualChange(event.target.value);
                field.onChange(event.target.value);
                setSuggestions([]);
                setHasSearched(false);
                setSearchError(null);
                onResolutionStateChange?.('idle');
              }}
            />
          </FormControl>
          {!sport ? (
            <p className="text-xs text-muted-foreground">
              Choose a sport before searching teams and players.
            </p>
          ) : null}
          {shouldShowMenu ? (
            <div className="absolute inset-x-0 top-full z-20 mt-2 rounded-md border border-border bg-background shadow-lg"
              onFocusCapture={() => {
                if (blurTimeoutRef.current !== null) window.clearTimeout(blurTimeoutRef.current);
                setIsFocused(true);
              }}
              onBlurCapture={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  blurTimeoutRef.current = window.setTimeout(() => setIsFocused(false), 120);
                }
              }}>
              {isLoading ? (
                <div className="px-3 py-2 text-sm text-muted-foreground">Searching participants...</div>
              ) : null}
              {!isLoading && searchError ? (
                <div role="alert" className="px-3 py-2 text-sm text-destructive">
                  <p>Search failed: {searchError}.</p>
                  <button type="button" className="mt-1 min-h-11 underline underline-offset-4" onMouseDown={(event) => event.preventDefault()} onClick={() => setRetryAttempt((attempt) => attempt + 1)}>Try again</button>
                </div>
              ) : null}
              {!isLoading && !searchError && hasSearched && suggestions.length === 0 ? (
                <div className="px-3 py-2 text-sm text-muted-foreground">
                  {buildParticipantSearchEmptyMessage(searchType, sport, value, datasetAvailable)}
                </div>
              ) : null}
              {!isLoading && !searchError && suggestions.length > 0 ? (
                <div className="py-1">
                  {suggestions.map((suggestion) => (
                    <button
                      key={`${suggestion.participantType}:${suggestion.participantId}`}
                      className="flex min-h-11 w-full items-center justify-between px-3 py-2 text-left text-sm transition-colors hover:bg-muted focus-visible:bg-muted"
                      type="button"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        if (searchType === 'player' && teamId && suggestion.teamId !== teamId && suggestion.teamId !== teamAlias) return;
                        form.setValue(name, suggestion.displayName, {
                          shouldDirty: true,
                          shouldTouch: true,
                          shouldValidate: true,
                        });
                        form.clearErrors(name);
                        onResolutionStateChange?.('resolved');
                        onSuggestionSelected(suggestion);
                        setIsFocused(false);
                      }}
                    >
                      <span>{suggestion.displayName}</span>
                      <span className="text-xs uppercase tracking-wide text-muted-foreground">
                        {suggestion.participantType}
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function buildOfferButtonLabel(offer: EventOfferBrowseResult, side: OfferSelectionSide) {
  if (side === 'side') {
    const odds = offer.overOdds;
    return odds == null
      ? 'Select'
      : `${offer.participantName ?? 'Select'} ${odds > 0 ? `+${odds}` : odds}`;
  }

  const odds = side === 'over' ? offer.overOdds : offer.underOdds;
  const label = side === 'over' ? 'Over' : 'Under';
  return odds == null ? label : `${label} ${odds > 0 ? `+${odds}` : odds}`;
}

function OfferAge({ snapshotAt }: { snapshotAt: string }) {
  const age = describeOfferAge(snapshotAt, Date.now());
  return (
    <span data-testid="offer-age" className={cn('block text-xs', age.stale ? 'text-amber-300' : 'text-muted-foreground')}>
      {age.label}
    </span>
  );
}

function OfferButton({
  offer,
  side,
  isSelected,
  onSelect,
}: {
  offer: EventOfferBrowseResult;
  side: OfferSelectionSide;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const odds = side === 'side'
    ? offer.overOdds
    : side === 'over'
      ? offer.overOdds
      : offer.underOdds;

  if (odds == null) {
    return null;
  }

  return (
    <Button
      type="button"
      variant={isSelected ? 'default' : 'outline'}
      className="justify-start"
      onClick={onSelect}
    >
      {buildOfferButtonLabel(offer, side)}
    </Button>
  );
}

const teamStyle = (sport: string | null | undefined, team: string | null | undefined) => {
  const color = teamColor(sport, team);
  return color ? { '--team': color } as CSSProperties : undefined;
};

function gameColors(matchup: MatchupBrowseResult, sport: string | null | undefined) {
  const color = (role: string) => teamColor(sport, matchup.teams.find((team) => team.role === role)?.displayName) ?? '#2c3038';
  return { '--away': color('away'), '--home': color('home') } as CSSProperties;
}

/** "Boston Celtics" as a small place over a big nickname. Colleges and fighters keep their name whole. */
function SideName({ name, sport }: { name: string; sport: string | null | undefined }) {
  const split = /^(NBA|NFL|NHL|MLB|WNBA)$/.test(sport ?? '')
    ? /^(.+?) (Trail Blazers|Red Sox|White Sox|Blue Jays|Maple Leafs|Red Wings|Blue Jackets|Golden Knights|\S+)$/.exec(name)
    : null;
  return split ? <><small>{split[1]} </small><span className="side-nick">{split[2]}</span></> : <>{name}</>;
}

/** A player's face, over an outline that stands in until it arrives or when there is none. */
function PlayerFace({ src }: { src: string | null | undefined }) {
  const small = smallImageUrl(src, 260, 190);
  return <span className="name-face" aria-hidden="true">
    {small && <img key={small} src={small} alt="" width={78} height={57} loading="lazy" decoding="async"
      onLoad={(event) => { event.currentTarget.parentElement?.setAttribute('data-loaded', ''); }}
      onError={(event) => { if (!showStoredImage(event.currentTarget, src)) event.currentTarget.style.visibility = 'hidden'; }} />}
  </span>;
}

/** A logo beside its name. Its place is kept, so nothing moves when it arrives or fails to. */
function TeamLogo({ src, size }: { src: string | null | undefined; size: number }) {
  // Twice the shown size, for sharp screens.
  const small = smallImageUrl(src, size * 2, size * 2);
  if (!small) return null;
  return <img key={small} src={small} alt="" aria-hidden="true" width={size} height={size} loading="lazy" decoding="async"
    className="name-logo" onError={(event) => {
      if (!showStoredImage(event.currentTarget, src)) event.currentTarget.style.visibility = 'hidden';
    }} />;
}

/** Away over home, each beside its colour. Read aloud as "Away @ Home". */
function GameName({ matchup, sport }: { matchup: MatchupBrowseResult; sport: string | null | undefined }) {
  const away = matchup.teams.find((team) => team.role === 'away');
  const home = matchup.teams.find((team) => team.role === 'home');
  if (!away || !home) return <span className="game-side">{formatMatchup(matchup)}</span>;
  return (
    <>
      <span className="game-side" data-long={/\S{11}|.{18}/.test(away.displayName) || undefined} style={teamStyle(sport, away.displayName)}><TeamLogo src={away.imageUrl} size={44} /><SideName name={away.displayName} sport={sport} /></span>
      <span className="sr-only"> @ </span>
      <span className="game-side" data-long={/\S{11}|.{18}/.test(home.displayName) || undefined} style={teamStyle(sport, home.displayName)}><TeamLogo src={home.imageUrl} size={44} /><SideName name={home.displayName} sport={sport} /></span>
    </>
  );
}

function SearchableCapperField({
  form,
  cappers,
}: {
  form: UseFormReturn<BetFormValues>;
  cappers: CapperDefinition[];
}) {
  const selectedCapperId = useWatch({ control: form.control, name: 'capper' }) ?? '';
  const [query, setQuery] = useState('');
  const [isFocused, setIsFocused] = useState(false);

  const selectedCapper = useMemo(
    () => cappers.find((capper) => capper.id === selectedCapperId) ?? null,
    [cappers, selectedCapperId],
  );
  const filteredCappers = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    if (normalizedQuery.length === 0) {
      return cappers;
    }

    return cappers.filter((capper) => {
      const displayName = capper.displayName.toLocaleLowerCase();
      const canonicalId = capper.id.toLocaleLowerCase();
      return displayName.includes(normalizedQuery) || canonicalId.includes(normalizedQuery);
    });
  }, [cappers, query]);

  useEffect(() => {
    if (!isFocused) {
      setQuery(selectedCapper?.displayName ?? '');
    }
  }, [isFocused, selectedCapper]);

  return (
    <FormField
      control={form.control}
      name="capper"
      render={({ field }) => (
        <FormItem className="relative">
          <FormLabel>Capper</FormLabel>
          <FormControl>
            <Input
              autoComplete="off"
              placeholder="Search capper"
              value={query}
              onFocus={() => setIsFocused(true)}
              onBlur={() => {
                window.setTimeout(() => {
                  setIsFocused(false);
                  setQuery(selectedCapper?.displayName ?? '');
                }, 120);
              }}
              onChange={(event) => {
                const nextQuery = event.target.value;
                setQuery(nextQuery);
                if (field.value) {
                  form.setValue('capper', '', {
                    shouldDirty: true,
                    shouldTouch: true,
                    shouldValidate: false,
                  });
                }
              }}
            />
          </FormControl>
          {isFocused ? (
            <div className="absolute inset-x-0 top-full z-20 mt-2 max-h-64 overflow-y-auto rounded-md border border-border bg-background shadow-lg">
              {filteredCappers.length > 0 ? (
                <div className="py-1">
                  {filteredCappers.map((capper) => (
                    <button
                      key={capper.id}
                      type="button"
                      className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm transition-colors hover:bg-muted"
                      onMouseDown={(event) => {
                        event.preventDefault();
                        field.onChange(capper.id);
                        setQuery(capper.displayName);
                        setIsFocused(false);
                        form.clearErrors('capper');
                        try { sessionStorage.setItem(CAPPER_SESSION_KEY, capper.id); } catch { /* ignore */ }
                      }}
                    >
                      <span>{capper.displayName}</span>
                      <span className="text-xs uppercase tracking-wide text-muted-foreground">
                        {capper.id}
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="px-3 py-2 text-sm text-muted-foreground">
                  No matching cappers found.
                </div>
              )}
            </div>
          ) : null}
          <p className="text-xs text-muted-foreground">
            Search by name or capper ID. The selected capper receives credit for this pick.
          </p>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function SportsbookPillField({
  form,
  sportsbooks,
}: {
  form: UseFormReturn<BetFormValues>;
  sportsbooks: SportsbookDefinition[];
}) {
  const selectedValue = useWatch({ control: form.control, name: 'sportsbook' }) ?? '';
  const [showOther, setShowOther] = useState(false);

  const primaryBooks = useMemo(
    () =>
      PRIMARY_SPORTSBOOKS.map((id) => sportsbooks.find((sb) => sb.id === id)).filter(
        (sb): sb is SportsbookDefinition => sb !== undefined,
      ),
    [sportsbooks],
  );
  const isPrimarySelected = (PRIMARY_SPORTSBOOKS as readonly string[]).includes(selectedValue);
  const isOtherSelected = selectedValue !== '' && !isPrimarySelected;

  return (
    <FormField
      control={form.control}
      name="sportsbook"
      render={({ field }) => (
        <FormItem className="sportsbook-field" data-testid="smart-form-book-select">
          <FormLabel>Sportsbook</FormLabel>
          <div className="flex flex-wrap gap-1.5">
            {primaryBooks.map((sb) => (
              <button
                key={sb.id}
                type="button"
                aria-pressed={field.value === sb.id}
                onClick={() => {
                  field.onChange(sb.id);
                  setShowOther(false);
                  try { sessionStorage.setItem(SPORTSBOOK_SESSION_KEY, sb.id); } catch { /* ignore */ }
                }}
                className={cn(
                  'rounded-md border px-2.5 py-1 text-xs font-semibold transition-colors',
                  field.value === sb.id
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border text-muted-foreground hover:border-primary/50 hover:text-foreground',
                )}
              >
                {sb.name}
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                const opening = !showOther;
                setShowOther(opening);
                // Clear the field when opening Other so the input starts blank
                if (opening && isPrimarySelected) {
                  field.onChange('');
                }
              }}
              className={cn(
                'rounded-md border px-2.5 py-1 text-xs font-semibold transition-colors',
                showOther || isOtherSelected
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-border text-muted-foreground hover:border-primary/50 hover:text-foreground',
              )}
            >
              Other
            </button>
          </div>
          {showOther || isOtherSelected ? (
            <FormControl>
              <Input
                autoComplete="off"
                placeholder="Type sportsbook name"
                {...field}
                value={field.value ?? ''}
                onChange={(event) => {
                  field.onChange(event.target.value);
                  try { sessionStorage.setItem(SPORTSBOOK_SESSION_KEY, event.target.value); } catch { /* ignore */ }
                }}
              />
            </FormControl>
          ) : null}
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

export function BetForm({
  authenticatedCapper,
}: {
  authenticatedCapper?: { capperId: string; displayName: string } | null;
}) {
  const { toast, dismiss } = useToast();
  // Capper identity from stored JWT (display only — API validates on each submission)
  const [capperClaims] = useState(() => {
    if (typeof window === 'undefined') return null;
    return getStoredCapperClaims();
  });
  const effectiveCapper = authenticatedCapper ?? capperClaims;
  const missingQaIdentity = isMissingQaIdentity(isQaAuthBypassEnabled(), effectiveCapper?.capperId);
  const [catalog, setCatalog] = useState<CatalogData | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [referenceAvailability, setReferenceAvailability] = useState<ReferenceDataAvailability | null>(null);
  const [referenceAvailabilityError, setReferenceAvailabilityError] = useState<string | null>(null);
  const [browseMode, setBrowseMode] = useState<BrowseMode>(readEntryMode);
  const [liveEntryMode, setLiveEntryMode] = useState<LiveEntryMode>('browse');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [successResult, setSuccessResult] = useState<SubmitPickResult | null>(null);
  const [submittedValues, setSubmittedValues] = useState<BetFormValues | null>(null);
  const [submittedPlayerProvenance, setSubmittedPlayerProvenance] = useState<typeof MANUAL_PLAYER_PROVENANCE | null>(null);
  const [matchups, setMatchups] = useState<MatchupBrowseResult[]>([]);
  const [matchupsError, setMatchupsError] = useState<string | null>(null);
  const [isLoadingMatchups, setIsLoadingMatchups] = useState(false);
  const [selectedMatchupId, setSelectedMatchupId] = useState<string | null>(null);
  const [eventBrowse, setEventBrowse] = useState<EventBrowseResult | null>(null);
  const [eventBrowseError, setEventBrowseError] = useState<string | null>(null);
  const [isLoadingEventBrowse, setIsLoadingEventBrowse] = useState(false);
  const [isRefreshingOffers, setIsRefreshingOffers] = useState(false);
  // What the last re-check found, and which re-check is current: a reply for a game the
  // capper has left is dropped.
  const [offerRecheckNotice, setOfferRecheckNotice] = useState<string | null>(null);
  const offerRecheckRef = useRef(0);
  const [setupOpen, setSetupOpen] = useState(false);
  const [ticketOpen, setTicketOpen] = useState(false);
  const [playerFilter, setPlayerFilter] = useState('');
  const pricesScrollRef = useRef(0);
  const tappedRef = useRef<Element | null>(null);
  const [, setOfferAgeTick] = useState(0);
  const [fallbackStart, setFallbackStart] = useState<string | null>(null);
  const submissionGuardRef = useRef<ReturnType<typeof createSessionSubmissionGuard> | null>(null);
  if (submissionGuardRef.current === null) {
    submissionGuardRef.current = createSessionSubmissionGuard();
  }
  const [selectedPlayerId, setSelectedPlayerId] = useState<string | null>(null);
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);
  const [awayParticipantId, setAwayParticipantId] = useState<string | null>(null);
  const [homeParticipantId, setHomeParticipantId] = useState<string | null>(null);
  const [identityMode, setIdentityMode] = useState<SmartFormIdentityMode>('canonical');
  const [awaySearchResolution, setAwaySearchResolution] = useState<ParticipantSearchResolution>('idle');
  const [homeSearchResolution, setHomeSearchResolution] = useState<ParticipantSearchResolution>('idle');
  // WORK-2026110802: the player field's own search state, and whether the operator chose to
  // enter a player the reference search did not match (identity unverified, not proved absent).
  const [playerSearchResolution, setPlayerSearchResolution] = useState<ParticipantSearchResolution>('idle');
  const [manualPlayerRequested, setManualPlayerRequested] = useState(false);
  // WORK-2026110802: catalog players the API says this manual name is similar to (its 409),
  // shown as "Is this one of these players?" until the operator picks one or rules them out.
  const [manualPlayerCandidates, setManualPlayerCandidates] = useState<ManualPlayerCandidate[] | null>(null);
  // The candidates the operator ruled out, sent once with the next submission and then cleared.
  const manualPlayerConfirmationRef = useRef<ManualPlayerCandidate[] | null>(null);
  const [submittedStartedNotice, setSubmittedStartedNotice] = useState<string | null>(null);
  const [submittedRejectedCandidateCount, setSubmittedRejectedCandidateCount] = useState(0);
  const [selectedOffer, setSelectedOffer] = useState<SelectedOfferState | null>(null);
  const selectedOfferRef = useRef(selectedOffer);
  selectedOfferRef.current = selectedOffer;
  const [selectedOfferParticipantId, setSelectedOfferParticipantId] = useState<string | null>(null);
  const [suspendMarketReset, setSuspendMarketReset] = useState(false);
  const [browseSearchQuery, setBrowseSearchQuery] = useState('');
  const [browseSearchResults, setBrowseSearchResults] = useState<BrowseSearchResult[]>([]);
  const [browseSearchError, setBrowseSearchError] = useState<string | null>(null);
  const [isSearchingBrowse, setIsSearchingBrowse] = useState(false);
  const [hasSearchedBrowse, setHasSearchedBrowse] = useState(false);
  // UTV2-1915 — the multi-leg bet slip. Legs are committed copies of the form's
  // values, not live references, so editing the form after adding a leg cannot
  // retroactively change what the operator already put on the slip.
  const [slipLegs, setSlipLegs] = useState<readonly SlipLeg[]>([]);
  /** Listed start of each leg's game, by leg id, so a parlay can tell when one has begun. */
  const [legStarts, setLegStarts] = useState<Record<string, string | null>>({});
  /** A pick on a started game waits here until the capper confirms it. */
  const [lateConfirm, setLateConfirm] = useState<{ notice: string; official: boolean; send: () => void } | null>(null);
  const [slipRefusal, setSlipRefusal] = useState<string | null>(null);
  const [sportsbookOdds, setSportsbookOdds] = useState<number | string | undefined>(undefined);
  const [submittedParlay, setSubmittedParlay] = useState<SubmittedParlay | null>(null);

  const marketSectionRef = useRef<HTMLElement>(null);

  const form = useForm<BetFormValues>({
    resolver: zodResolver(betFormSchema),
    defaultValues: {
      sport: '',
      eventName: '',
      awayParticipantName: '',
      homeParticipantName: '',
      playerName: '',
      statType: '',
      team: '',
      sportsbook: DEFAULT_OPERATOR_SPORTSBOOK_ID,
      capperConviction: undefined,
      units: 1.0,
      odds: undefined,
      goodDownToLine: undefined,
      goodDownToOdds: undefined,
      breakdownWhy: '',
      breakdownRisk: '',
      line: undefined,
      gameDate: easternDateIso(new Date()),
      trackOnly: undefined,
    },
  });

  const watchedValues = form.watch();
  const selectionScopeRef = useRef('');
  selectionScopeRef.current = JSON.stringify([watchedValues.sport, watchedValues.gameDate, watchedValues.marketType, selectedMatchupId, selectedTeamId]);
  const selectionRequestRef = useRef(0);
  const selectedMatchupRef = useRef(selectedMatchupId);
  selectedMatchupRef.current = selectedMatchupId;

  const hasLegsRef = useRef(false);
  hasLegsRef.current = slipLegs.length > 0;
  // A limit belongs to one pick. It never carries over to another game, market or side.
  const limitScope = JSON.stringify([
    watchedValues.sport, watchedValues.gameDate, watchedValues.marketType, watchedValues.eventName,
    watchedValues.team, watchedValues.playerName, watchedValues.statType, watchedValues.direction,
  ]);
  useEffect(() => {
    form.setValue('goodDownToLine', undefined);
    form.setValue('goodDownToOdds', undefined);
    form.clearErrors(['goodDownToLine', 'goodDownToOdds']);
    // So does a breakdown, unless it is the parlay's: that one stays while legs are chosen.
    if (!hasLegsRef.current) clearBreakdown();
  }, [limitScope, form]);

  function clearBreakdown() {
    form.setValue('breakdownWhy', '');
    form.setValue('breakdownRisk', '');
    form.clearErrors(['breakdownWhy', 'breakdownRisk']);
  }

  const legSummaries = useMemo(() => summarizeSlip(slipLegs), [slipLegs]);
  const slipProblem = parlayProblem(slipLegs, sportsbookOdds);
  // Refusals about legs already on the slip, keyed by leg id. Derived rather
  // than stored so a removal or a reorder cannot leave a message pointing at a
  // leg that is no longer in that position — or no longer there at all.
  const legRefusals = useMemo(
    () => legRefusalMessages(revalidateSlip(slipLegs)),
    [slipLegs],
  );

  function handleAddLeg() {
    const result = addLeg(slipLegs, { ...form.getValues(), breakdownWhy: undefined, breakdownRisk: undefined, trackOnly: form.getValues('trackOnly') ?? true }, buildLegPayload, () => crypto.randomUUID());
    if (!result.ok) {
      // `result.legs` is the unchanged list: a refusal never discards the legs
      // the operator has already committed.
      setSlipLegs(result.legs);
      setSlipRefusal(result.refusal.message);
      return;
    }
    // What was written was about this one pick, not about the parlay it now starts.
    if (slipLegs.length === 0) clearBreakdown();
    const added = result.legs[result.legs.length - 1];
    if (added) setLegStarts((current) => ({ ...current, [added.id]: gameStart }));
    setSlipLegs(result.legs);
    setSlipRefusal(null);
    setSportsbookOdds(undefined);
    // On a phone the next leg starts at the games. What the leg sends is already built.
    if (isPhone()) {
      carry();
      void changeScreen(() => {
        setTicketOpen(false);
        if (selectedMatchupId) clearSelectedMatchup();
      });
    }
  }

  function handleRemoveLeg(id: string) {
    setSlipLegs((current) => removeLeg(current, id));
    if (slipLegs.length === 1) clearBreakdown();
    setSlipRefusal(null);
    // The sportsbook's price was for the legs as they were.
    setSportsbookOdds(undefined);
  }

  function handleMoveLeg(id: string, direction: 'up' | 'down') {
    setSlipLegs((current) => moveLeg(current, id, direction));
  }

  const selectedSport = watchedValues.sport;
  const isTeamSport = TEAM_SPORTS.has(selectedSport);
  const gameStart = (identityMode === 'structured-fallback'
    ? fallbackStart
    : matchups.find((matchup) => matchup.eventId === selectedMatchupId)?.startTime) ?? null;
  const startedNotice = describeStartedGame(gameStart, Date.now());
  function describeStartedLegs(): string | null {
    const notices = slipLegs.flatMap((leg) => {
      const notice = describeStartedGame(legStarts[leg.id], Date.now());
      return notice ? [`${leg.values.eventName}: ${notice}`] : [];
    });
    return notices.length > 0 ? notices.join(' ') : null;
  }
  // Every sport on the ticket must be open for official picks. Unknown means the API decides.
  const ticketSports = slipLegs.length > 0 ? slipLegs.map((leg) => leg.values.sport) : selectedSport ? [selectedSport] : [];
  const closedSport = catalog?.officialPickSports
    ? ticketSports.find((sport) => !catalog.officialPickSports?.includes(sport.toUpperCase())) ?? null
    : null;
  // The choice is never carried to another sport: it is made for the pick in front of the capper.
  useEffect(() => {
    form.setValue('trackOnly', closedSport ? true : undefined as never);
  }, [closedSport, form, selectedSport]);
  const onePersonSides = hasOnePersonSides(selectedSport);
  // Fighters are searched only once the catalog has some. Until then the event is typed by hand.
  const searchesSides = isTeamSport || (onePersonSides && referenceAvailability?.playersAvailable === true);
  const sideNoun = isTeamSport ? 'team' : 'fighter';
  const sideTitle = isTeamSport ? 'Team' : 'Fighter';
  const sideType = onePersonSides ? 'player' : 'team';
  const sidesAvailable = (onePersonSides
    ? referenceAvailability?.playersAvailable
    : referenceAvailability?.teamsAvailable) ?? null;
  const selectedMarketType = watchedValues.marketType;
  const selectedSportsbookValue = watchedValues.sportsbook?.trim().toLocaleLowerCase() ?? '';
  const emptyCatalog: CatalogData = { sports: [], sportsbooks: [], ticketTypes: [], cappers: [] };
  const selectedCatalogSportsbook = useMemo(
    () => catalog?.sportsbooks.find((sportsbook) => (
      sportsbook.id === selectedSportsbookValue ||
      sportsbook.name.toLocaleLowerCase() === selectedSportsbookValue
    )) ?? null,
    [catalog, selectedSportsbookValue],
  );
  const selectedMatchup = useMemo(
    () => matchups.find((matchup) => matchup.eventId === selectedMatchupId) ?? null,
    [matchups, selectedMatchupId],
  );
  const availableMarketTypes = selectedSport
    ? getMarketTypesForSport(catalog ?? emptyCatalog, selectedSport)
    : [];
  const availableStatTypes = selectedSport
    ? getStatTypesForSport(catalog ?? emptyCatalog, selectedSport)
    : [];
  const allowedPlayerIds = useMemo(() => {
    if (!eventBrowse) {
      return null;
    }
    return new Set(
      eventBrowse.participants
        .filter((participant) => participant.participantType === 'player')
        .filter((participant) => !selectedTeamId || participant.teamId === selectedTeamId)
        .flatMap((participant) => participant.canonicalId ? [participant.participantId, participant.canonicalId] : [participant.participantId]),
    );
  }, [eventBrowse, selectedTeamId]);
  const allowedTeamIds = useMemo(() => {
    if (!eventBrowse) {
      return null;
    }
    return new Set(
      eventBrowse.participants
        .filter((participant) => participant.participantType === 'team')
        .map((participant) => participant.participantId),
    );
  }, [eventBrowse]);
  const structuredSideIds = useMemo(
    () => new Set([awayParticipantId, homeParticipantId].filter((id): id is string => Boolean(id))),
    [awayParticipantId, homeParticipantId],
  );
  const manualMatchupTeamChoices = deriveMatchupTeamChoices({
    manualIdentity: identityMode === 'manual',
    awayName: watchedValues.awayParticipantName,
    homeName: watchedValues.homeParticipantName,
    awayId: awayParticipantId,
    homeId: homeParticipantId,
  });
  const allowedMarketTeamIds = allowedTeamIds ?? (
    identityMode === 'structured-fallback' ? structuredSideIds : null
  );
  const canUseManualIdentity =
    identityMode === 'structured-fallback' &&
    awaySearchResolution === 'not-found' &&
    homeSearchResolution === 'not-found';
  const onlyOneSideFound =
    (awaySearchResolution === 'not-found' && homeSearchResolution === 'resolved') ||
    (awaySearchResolution === 'resolved' && homeSearchResolution === 'not-found');
  // WORK-2026110802: manual player beside canonical teams, offered only after a definitive
  // not-found. `manualPlayerActive` is what the payload is built from; it lapses on its own as
  // soon as a player is selected or the search state stops being a definitive not-found.
  const manualPlayerOffered = canOfferManualPlayer({
    identityMode,
    isPlayerProp: selectedMarketType === 'player-prop',
    selectedPlayerId,
    playerSearchResolution,
  });
  const manualPlayerActive = manualPlayerRequested && manualPlayerOffered;
  // The two structured sides a suggested candidate may belong to (WORK-2026110802).
  const manualPlayerCandidateSides = [
    { participantId: awayParticipantId, label: watchedValues.awayParticipantName?.trim() ?? '' },
    { participantId: homeParticipantId, label: watchedValues.homeParticipantName?.trim() ?? '' },
  ];
  useEffect(() => {
    setManualPlayerRequested(false);
    setManualPlayerCandidates(null);
  }, [identityMode, selectedSport, selectedMarketType, selectedTeamId]);
  const availableOfferFamilies = useMemo(() => {
    if (!eventBrowse) {
      return [] as MarketTypeId[];
    }

    return Array.from(
      new Set(
        eventBrowse.offers
          .map((offer) => mapOfferToFormMarketType(offer))
          .filter((marketType) => marketType !== null),
      ),
    );
  }, [eventBrowse]);
  const visibleMarketFamilies = useMemo(
    () => Array.from(new Set([...availableMarketTypes, ...availableOfferFamilies])),
    [availableMarketTypes, availableOfferFamilies],
  );
  const matchupTeams = useMemo(
    () => [...(selectedMatchup?.teams ?? [])].sort(
      (left, right) => roleSortOrder(left.role) - roleSortOrder(right.role),
    ),
    [selectedMatchup],
  );
  const groupedPlayers = useMemo(() => {
    if (!eventBrowse) {
      return [] as Array<{
        teamName: string;
        players: EventBrowseResult['participants'];
      }>;
    }

    const playerParticipants = eventBrowse.participants
      .filter((participant) => participant.participantType === 'player')
      .filter((participant) => !selectedTeamId || participant.teamId === selectedTeamId)
      .sort((left, right) => left.displayName.localeCompare(right.displayName));
    const groups = new Map<string, typeof playerParticipants>();

    for (const player of playerParticipants) {
      const teamName = player.teamName ?? findPlayerSide(player.teamId, matchupTeams)?.displayName ?? 'Team not listed';
      const existing = groups.get(teamName) ?? [];
      existing.push(player);
      groups.set(teamName, existing);
    }

    return Array.from(groups.entries())
      .map(([teamName, players]) => ({ teamName, players }))
      .sort((left, right) => left.teamName.localeCompare(right.teamName));
  }, [eventBrowse, matchupTeams, selectedTeamId]);
  const marketScopedOffers = useMemo(() => {
    if (!eventBrowse || !selectedMarketType) {
      return [] as EventOfferBrowseResult[];
    }

    return eventBrowse.offers.filter((offer) => {
      if (mapOfferToFormMarketType(offer) !== selectedMarketType) {
        return false;
      }
      if (
        selectedMarketType === 'player-prop' &&
        watchedValues.statType &&
        inferStatTypeFromMarketTypeId(offer.marketTypeId, offer.marketDisplayName) !== watchedValues.statType
      ) {
        return false;
      }
      if (
        selectedMarketType === 'player-prop' &&
        selectedOfferParticipantId &&
        offer.participantId !== selectedOfferParticipantId
      ) {
        return false;
      }
      if (selectedMarketType === 'player-prop' && selectedTeamId) {
        const player = eventBrowse.participants.find((participant) => participant.participantId === offer.participantId);
        const side = findPlayerSide(player?.teamId, matchupTeams);
        if (side && matchupTeamKey(side) !== selectedTeamId) return false;
      }
      return true;
    });
  }, [eventBrowse, matchupTeams, selectedMarketType, selectedOfferParticipantId, selectedTeamId, watchedValues.statType]);
  const filteredOffers = useMemo(() => {
    if (!selectedCatalogSportsbook) {
      return marketScopedOffers;
    }

    return marketScopedOffers.filter((offer) =>
      offerMatchesSelectedSportsbook(offer, selectedSportsbookValue),
    );
  }, [marketScopedOffers, selectedCatalogSportsbook, selectedSportsbookValue]);
  const alternateLiveSportsbooks = useMemo(() => {
    if (marketScopedOffers.length === 0 || filteredOffers.length > 0) {
      return [] as Array<{ id: string; name: string }>;
    }

    const seen = new Set<string>();
    const suggestions: Array<{ id: string; name: string }> = [];
    for (const offer of marketScopedOffers) {
      const id = offer.sportsbookId?.trim().toLocaleLowerCase();
      const name = buildSportsbookDisplayName(offer).trim();
      if (!id || !name || id === selectedSportsbookValue || seen.has(id)) {
        continue;
      }
      seen.add(id);
      suggestions.push({ id, name });
    }
    return suggestions.sort((left, right) => left.name.localeCompare(right.name));
  }, [filteredOffers.length, marketScopedOffers, selectedCatalogSportsbook, selectedSportsbookValue]);
  const selectedSportsbookMissingLiveCoverage =
    Boolean(selectedMarketType) &&
    marketScopedOffers.length > 0 &&
    filteredOffers.length === 0;
  // Still choosable, so a player the book has not priced can be typed in with their team kept.
  const unpricedPlayers = groupedPlayers.flatMap((group) => group.players)
    .filter((player) => !selectedOfferParticipantId && !filteredOffers.some((offer) => offer.participantId === player.participantId));
  const matchupAwayTeam = matchupTeams.find((team) => team.role === 'away');
  const matchupHomeTeam = matchupTeams.find((team) => team.role === 'home');
  // A player can be chosen before a price is, and only the price sets the team field.
  const slipPlayer = selectedMarketType === 'player-prop'
    ? eventBrowse?.participants.find((participant) => participant.participantType === 'player' &&
      (participant.participantId === selectedPlayerId || participant.canonicalId === selectedPlayerId))
    : undefined;
  const slipPlayerTeam = slipPlayer?.teamId
    ? findPlayerSide(slipPlayer.teamId, matchupTeams) ?? undefined
    : undefined;
  const moneylineOfferMap = useMemo(() => {
    const offers = new Map<string, EventOfferBrowseResult>();
    if (!eventBrowse || !isMoneylineMarketType(selectedMarketType)) {
      return offers;
    }

    for (const offer of filteredOffers) {
      const eventParticipant = eventBrowse.participants.find((participant) => (
        participant.participantType === sideType &&
        (
          participant.participantId === offer.participantId ||
          participant.canonicalId === offer.participantId ||
          normalizeParticipantKey(participant.displayName) === normalizeParticipantKey(offer.participantName) ||
          normalizeParticipantKey(participant.displayName) === normalizeParticipantKey(offer.providerParticipantId)
        )
      ));

      const possibleKeys = [
        offer.participantId,
        eventParticipant?.participantId,
        eventParticipant?.canonicalId,
      ].filter((value): value is string => Boolean(value));

      for (const key of possibleKeys) {
        offers.set(key, offer);
      }
    }

    return offers;
  }, [eventBrowse, filteredOffers, selectedMarketType, sideType]);
  const spreadOffers = useMemo(
    () => isSpreadMarketType(selectedMarketType)
      ? filteredOffers.filter((offer) => offer.overOdds != null)
      : [],
    [filteredOffers, selectedMarketType],
  );
  const totalOffers = useMemo(
    () => isTotalMarketType(selectedMarketType) ? filteredOffers : [],
    [filteredOffers, selectedMarketType],
  );
  const availablePlayerPropStatTypes = useMemo(() => {
    if (selectedMarketType !== 'player-prop') {
      return [] as string[];
    }
    if (!eventBrowse || availableStatTypes.length === 0) {
      return availableStatTypes;
    }

    const inferredStatTypes = Array.from(
      new Set(
        eventBrowse.offers
          .filter((offer) => mapOfferToFormMarketType(offer) === 'player-prop')
          .filter((offer) => !selectedOfferParticipantId || offer.participantId === selectedOfferParticipantId)
          .flatMap((offer) => {
            const statType = inferStatTypeFromMarketTypeId(offer.marketTypeId, offer.marketDisplayName);
            return statType ? [statType] : [];
          }),
      ),
    );

    if (inferredStatTypes.length === 0) {
      return availableStatTypes;
    }

    return [
      ...availableStatTypes.filter((statType) => inferredStatTypes.includes(statType)),
      ...inferredStatTypes.filter((statType) => !availableStatTypes.includes(statType)),
    ];
  }, [availableStatTypes, eventBrowse, selectedMarketType, selectedOfferParticipantId]);
  // Before a market is chosen, no offer matches one, which says nothing about the book.
  const offerStatus = eventBrowse
    ? buildOfferStatus(
      eventBrowse,
      selectedMarketType || !selectedCatalogSportsbook
        ? filteredOffers.length
        : eventBrowse.offers.filter((offer) => offerMatchesSelectedSportsbook(offer, selectedSportsbookValue)).length,
    )
    // "No live offers" is a finding about a game's prices, so it waits until they were read.
    : { tone: 'none' as const, label: describeUnreadOffers(Boolean(selectedMatchup), Boolean(eventBrowseError)) };
  const offersStateNotice = describeOffersState(eventBrowse?.offersState);
  const latestOfferSnapshotAt = getLatestOfferSnapshotAt(eventBrowse);
  const isLatestOfferSnapshotStale = isOfferSnapshotStale(latestOfferSnapshotAt);
  const selectedMarketLabel = selectedMarketType ? getMarketTypeLabel(selectedMarketType) : null;
  const hasInlineGuidedMarket =
    browseMode === 'live-offer' &&
    Boolean(selectedMatchup) &&
    (
      isMoneylineMarketType(selectedMarketType) ||
      selectedMarketType === 'player-prop' ||
      ((isSpreadMarketType(selectedMarketType) || isTotalMarketType(selectedMarketType)) && filteredOffers.length > 0)
    );
  const hasSelectedBrowseMatchup = browseMode === 'live-offer' && Boolean(selectedMatchup);
  const shouldShowManualFallback =
    browseMode === 'manual' ||
    !selectedMatchup ||
    !eventBrowse ||
    filteredOffers.length === 0;
  const shouldRenderPickDetailsSection =
    browseMode === 'manual' ||
    // Listed games come first. Building a matchup by hand is for when the game is not among them.
    (!selectedMatchup && (liveEntryMode === 'search' || (!isLoadingMatchups && matchups.length === 0))) ||
    // With the game's markets on screen, there is nothing to type until one is chosen.
    (Boolean(selectedMatchup) && shouldShowManualFallback && !hasInlineGuidedMarket && !(eventBrowse && !selectedMarketType));

  useEffect(() => {
    getCatalog()
      .then(setCatalog)
      .catch((err: unknown) => setCatalogError(err instanceof Error ? err.message : 'Reference data unavailable'));
  }, []);

  useEffect(() => {
    if (!selectedSport) {
      setReferenceAvailability(null);
      setReferenceAvailabilityError(null);
      return;
    }

    let active = true;
    setReferenceAvailability(null);
    setReferenceAvailabilityError(null);
    getReferenceDataAvailability(selectedSport)
      .then((availability) => {
        if (!active) return;
        setReferenceAvailability(availability);
        // A fight already being typed by hand is left alone; "Search fighters" switches it.
        if (
          hasOnePersonSides(selectedSport) &&
          availability.playersAvailable &&
          !form.getValues('eventName') &&
          !form.getValues('team')
        ) {
          setIdentityMode('structured-fallback');
        }
      })
      .catch(() => {
        if (active) {
          setReferenceAvailabilityError(
            `${selectedSport} team and player availability could not be checked. Please retry.`,
          );
        }
      });

    return () => {
      active = false;
    };
  }, [form, selectedSport]);

  // Capper identity is set from the JWT token on the server (UTV2-658).
  // No client-side capper init needed.

  useEffect(() => {
    if (!catalog || form.getValues('sportsbook')) {
      return;
    }

    const defaultSportsbook = catalog.sportsbooks.find((sportsbook) => sportsbook.id === DEFAULT_OPERATOR_SPORTSBOOK_ID);
    if (!defaultSportsbook) {
      return;
    }

    form.setValue('sportsbook', defaultSportsbook.id, { shouldValidate: true });
  }, [catalog, form]);

  useEffect(() => {
    setSelectedMatchupId(null);
    setEventBrowse(null);
    setEventBrowseError(null);
    setSelectedOffer(null);
    setSelectedOfferParticipantId(null);
    setSelectedPlayerId(null);
    setSelectedTeamId(null);
    setAwayParticipantId(null);
    setHomeParticipantId(null);
    setIdentityMode(
      selectedSport
        ? TEAM_SPORTS.has(selectedSport)
          ? 'structured-fallback'
          : 'manual'
        : 'canonical',
    );
    setAwaySearchResolution('idle');
    setHomeSearchResolution('idle');
    setBrowseSearchQuery('');
    setBrowseSearchResults([]);
    setBrowseSearchError(null);
    setHasSearchedBrowse(false);

    form.resetField('marketType');
    form.setValue('eventName', '');
    form.setValue('awayParticipantName', '');
    form.setValue('homeParticipantName', '');
    form.setValue('playerName', '');
    form.setValue('statType', '');
    form.setValue('team', '');
    form.resetField('direction');
    form.resetField('line');
    form.resetField('odds');
    const savedBook = (() => { try { return sessionStorage.getItem(SPORTSBOOK_SESSION_KEY); } catch { return null; } })();
    form.setValue('sportsbook', savedBook ?? DEFAULT_OPERATOR_SPORTSBOOK_ID);
  }, [selectedSport, form]);

  useEffect(() => {
    if (browseMode !== 'live-offer' || !selectedSport || !watchedValues.gameDate) {
      setMatchups([]);
      setMatchupsError(null);
      setIsLoadingMatchups(false);
      return;
    }

    let active = true;
    setIsLoadingMatchups(true);
    setMatchupsError(null);

    getMatchups(selectedSport, watchedValues.gameDate)
      .then((results) => {
        if (!active) return;
        setMatchups(results);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setMatchups([]);
        setMatchupsError(error instanceof Error ? error.message : 'Unable to load matchups');
      })
      .finally(() => {
        if (!active) return;
        setIsLoadingMatchups(false);
      });

    return () => {
      active = false;
    };
  }, [browseMode, selectedSport, watchedValues.gameDate]);

  useEffect(() => {
    const query = browseSearchQuery.trim();
    if (
      browseMode !== 'live-offer' ||
      !selectedSport ||
      !watchedValues.gameDate ||
      query.length < BROWSE_SEARCH_MIN
    ) {
      setBrowseSearchResults([]);
      setBrowseSearchError(null);
      setHasSearchedBrowse(false);
      setIsSearchingBrowse(false);
      return;
    }

    let active = true;
    const timeoutId = window.setTimeout(() => {
      setIsSearchingBrowse(true);
      setBrowseSearchError(null);

      searchBrowse(selectedSport, watchedValues.gameDate, query)
        .then((results) => {
          if (!active) {
            return;
          }

          setBrowseSearchResults(results);
          setHasSearchedBrowse(true);
        })
        .catch((error: unknown) => {
          if (!active) {
            return;
          }

          setBrowseSearchResults([]);
          setHasSearchedBrowse(true);
          setBrowseSearchError(error instanceof Error ? error.message : 'Search unavailable');
        })
        .finally(() => {
          if (!active) {
            return;
          }

          setIsSearchingBrowse(false);
        });
    }, 200);

    return () => {
      active = false;
      window.clearTimeout(timeoutId);
    };
  }, [browseMode, browseSearchQuery, selectedSport, watchedValues.gameDate]);

  // A form left open must not keep showing an old price as recent.
  // Nor must a game that starts while the form is open look like one that hasn't.
  useEffect(() => {
    const interval = window.setInterval(() => setOfferAgeTick((tick) => tick + 1), 30_000);
    return () => window.clearInterval(interval);
  }, []);

  // The form opens on the games of the sport used last, and a game on the market used last.
  useEffect(() => {
    const last = recall(LAST_SPORT_KEY);
    if (catalog?.sports.some((sport) => sport.id === last) && !form.getValues('sport')) form.setValue('sport', last as string);
  }, [catalog, form]);
  useEffect(() => {
    if (!eventBrowse || form.getValues('marketType')) return;
    const last = recall(LAST_MARKET_KEY);
    const priced = visibleMarketFamilies.filter((market) => availableOfferFamilies.includes(market));
    // A phone always opens on prices. A computer has room to ask first.
    const market = priced.find((candidate) => candidate === last) ?? (isPhone() ? priced[0] : undefined);
    if (market) form.setValue('marketType', market);
  // Only when a game's prices arrive: a market the capper clears stays cleared.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventBrowse]);

  // A matchup built from two teams carries no start time, so look for the listed game. This only
  // informs the capper: a failed or empty answer changes nothing.
  useEffect(() => {
    setFallbackStart(null);
    if (identityMode !== 'structured-fallback' || !selectedSport || !watchedValues.gameDate || !awayParticipantId || !homeParticipantId) {
      return;
    }
    let active = true;
    getMatchups(selectedSport, watchedValues.gameDate)
      .then((results) => {
        const game = results.find((matchup) =>
          teamMatchesMatchup(matchup, awayParticipantId) && teamMatchesMatchup(matchup, homeParticipantId));
        if (active) setFallbackStart(game?.startTime ?? null);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [awayParticipantId, homeParticipantId, identityMode, selectedSport, watchedValues.gameDate]);

  useEffect(() => {
    offerRecheckRef.current += 1;
    setIsRefreshingOffers(false);
    setOfferRecheckNotice(null);
    if (browseMode !== 'live-offer' || !selectedMatchupId) {
      setEventBrowse(null);
      setEventBrowseError(null);
      setIsLoadingEventBrowse(false);
      return;
    }

    let active = true;
    setIsLoadingEventBrowse(true);
    setEventBrowseError(null);

    // Auto-fallback to manual if offers take >10s
    const timeoutId = window.setTimeout(() => {
      if (!active) return;
      active = false;
      setIsLoadingEventBrowse(false);
      setBrowseMode('manual');
      toast({
        title: 'Live offers unavailable',
        description: 'Switched to manual entry — offers took too long.',
        variant: 'destructive',
      });
    }, 10000);

    getEventBrowse(selectedMatchupId, buildEventBrowseOptions(selectedMatchup))
      .then((result) => {
        if (!active) return;
        window.clearTimeout(timeoutId);
        setEventBrowse(result);
      })
      .catch((error: unknown) => {
        if (!active) return;
        window.clearTimeout(timeoutId);
        setEventBrowse(null);
        setEventBrowseError(error instanceof Error ? error.message : 'Unable to load live offers');
      })
      .finally(() => {
        if (!active) return;
        setIsLoadingEventBrowse(false);
      });

    return () => {
      active = false;
      window.clearTimeout(timeoutId);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browseMode, selectedMatchupId]);

  useEffect(() => {
    if (suspendMarketReset) {
      setSuspendMarketReset(false);
      return;
    }

    form.setValue('playerName', '');
    form.setValue('statType', '');
    form.setValue('team', '');
    form.setValue('direction', undefined);
    form.setValue('line', undefined);
    setSelectedOffer(null);
    setSelectedOfferParticipantId(null);
    setSelectedPlayerId(null);
    setSelectedTeamId(null);
  }, [form, selectedMarketType, suspendMarketReset]);

  useEffect(() => {
    if (
      selectedMarketType === 'player-prop' &&
      watchedValues.statType &&
      !availablePlayerPropStatTypes.includes(watchedValues.statType)
    ) {
      form.setValue('statType', '', {
        shouldDirty: true,
        shouldTouch: true,
        shouldValidate: true,
      });
    }
  }, [availablePlayerPropStatTypes, form, selectedMarketType, watchedValues.statType]);

  useEffect(() => {
    if (
      !selectedOffer ||
      !selectedCatalogSportsbook ||
      offerMatchesSelectedSportsbook(selectedOffer.offer, selectedSportsbookValue)
    ) {
      return;
    }

    setSelectedOffer(null);
    form.resetField('odds');
  }, [form, selectedCatalogSportsbook, selectedOffer, selectedSportsbookValue]);

  function upsertMatchup(matchup: MatchupBrowseResult) {
    setMatchups((current) => {
      const existing = current.find((row) => row.eventId === matchup.eventId);
      if (existing) {
        return current.map((row) => (row.eventId === matchup.eventId ? matchup : row));
      }

      return [...current, matchup];
    });
  }

  function applyMatchupSelection(matchup: MatchupBrowseResult) {
    const away = matchup.teams.find((team) => team.role === 'away') ?? null;
    const home = matchup.teams.find((team) => team.role === 'home') ?? null;
    upsertMatchup(matchup);
    setSelectedMatchupId(matchup.eventId);
    setSetupOpen(false);
    setPlayerFilter('');
    setEventBrowse((current) => (current?.eventId === matchup.eventId ? current : null));
    setSelectedOffer(null);
    setSelectedOfferParticipantId(null);
    setSelectedPlayerId(null);
    setSelectedTeamId(null);
    setAwayParticipantId(away ? matchupTeamKey(away) : null);
    setHomeParticipantId(home ? matchupTeamKey(home) : null);
    setIdentityMode('canonical');
    setAwaySearchResolution('resolved');
    setHomeSearchResolution('resolved');
    form.setValue('eventName', matchup.eventName, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });
    form.setValue('awayParticipantName', away?.displayName ?? '', { shouldDirty: true });
    form.setValue('homeParticipantName', home?.displayName ?? '', { shouldDirty: true });
    form.setValue('playerName', '', {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: false,
    });
    form.setValue('statType', '', {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: false,
    });
    form.setValue('team', '', {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: false,
    });
    form.resetField('direction');
    form.resetField('line');
    form.resetField('odds');
    form.clearErrors('eventName');

    // Scroll to market/pick-details section after a short render delay
    if (isPhone()) return;
    window.setTimeout(() => {
      marketSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 120);
  }

  function clearSelectedMatchup() {
    setSelectedMatchupId(null);
    setEventBrowse(null);
    setEventBrowseError(null);
    setSelectedOffer(null);
    setSelectedOfferParticipantId(null);
    setSelectedPlayerId(null);
    setSelectedTeamId(null);
    setAwayParticipantId(null);
    setHomeParticipantId(null);
    setIdentityMode(searchesSides ? 'structured-fallback' : 'manual');
    setAwaySearchResolution('idle');
    setHomeSearchResolution('idle');
    form.setValue('eventName', '', {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: false,
    });
    form.setValue('awayParticipantName', '', { shouldDirty: true });
    form.setValue('homeParticipantName', '', { shouldDirty: true });
    form.setValue('playerName', '', {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: false,
    });
    form.setValue('statType', '', {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: false,
    });
    form.setValue('team', '', {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: false,
    });
    form.resetField('direction');
    form.resetField('line');
    form.resetField('odds');
  }

  function applyBrowseSearchSelection(result: BrowseSearchResult) {
    setLiveEntryMode('search');
    applyMatchupSelection(result.matchup);
    setBrowseSearchQuery(result.displayName);

    if (result.resultType === 'player' && !onePersonSides) {
      if (selectedMarketType !== 'player-prop') {
        setSuspendMarketReset(true);
      }
      setSelectedOfferParticipantId(result.participantId);
      setSelectedPlayerId(result.participantId);
      setSelectedTeamId(result.teamId);
      form.setValue('marketType', 'player-prop', {
        shouldDirty: true,
        shouldTouch: true,
        shouldValidate: true,
      });
      form.setValue('playerName', result.displayName, {
        shouldDirty: true,
        shouldTouch: true,
        shouldValidate: true,
      });
      const teamName = result.teamName ?? findPlayerSide(result.teamId, result.matchup.teams)?.displayName;
      if (teamName) {
        form.setValue('team', teamName, {
          shouldDirty: true,
          shouldTouch: true,
          shouldValidate: true,
        });
      }
      return;
    }

    setSelectedOfferParticipantId(null);
    setSelectedPlayerId(null);
    form.setValue('playerName', '', {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });
    if (result.resultType === 'team' || result.resultType === 'player') {
      setSelectedTeamId(result.teamId ?? result.participantId);
      form.setValue('team', result.displayName, {
        shouldDirty: true,
        shouldTouch: true,
        shouldValidate: true,
      });
      return;
    }

    setSelectedTeamId(null);
    form.setValue('team', '', {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });
  }

  function findUniqueMatchupForTeam(teamId: string | null | undefined) {
    if (!teamId) {
      return null;
    }

    const matchingMatchups = matchups.filter((matchup) => teamMatchesMatchup(matchup, teamId));
    return matchingMatchups.length === 1 ? matchingMatchups[0] ?? null : null;
  }

  async function resolveBrowseResultForSelection(
    displayName: string,
    resultType: BrowseSearchResult['resultType'],
    participantId?: string | null,
  ) {
    if (!selectedSport || !watchedValues.gameDate) {
      return null;
    }

    const results = await searchBrowse(selectedSport, watchedValues.gameDate, displayName);
    const exactResults = results.filter((result) => {
      if (result.resultType !== resultType) {
        return false;
      }

      if (participantId) return result.participantId === participantId;

      return normalizeParticipantKey(result.displayName) === normalizeParticipantKey(displayName);
    });

    if (exactResults.length === 1) {
      return exactResults[0] ?? null;
    }

    const uniqueMatchupIds = Array.from(new Set(exactResults.map((result) => result.matchup.eventId)));
    return uniqueMatchupIds.length === 1 ? (exactResults[0] ?? null) : null;
  }

  async function handlePlayerSuggestionSelection(suggestion: ParticipantSuggestion) {
    if (selectedTeamId && !isSameSide(suggestion.teamId, selectedTeamId, selectedMatchup?.teams ?? [])) return;
    // A price names its player by the listing's id, which can differ from the one search returns.
    const listed = eventBrowse?.participants.find((participant) =>
      participant.participantId === suggestion.participantId || participant.canonicalId === suggestion.participantId);
    const request = ++selectionRequestRef.current;
    const scope = selectionScopeRef.current;
    setSelectedPlayerId(suggestion.participantId);
    setSelectedOfferParticipantId(listed?.participantId ?? suggestion.participantId);

    const browseResult = await resolveBrowseResultForSelection(
      suggestion.displayName,
      'player',
      suggestion.participantId,
    ).catch(() => null);

    if (request !== selectionRequestRef.current || scope !== selectionScopeRef.current || form.getValues('playerName') !== suggestion.displayName) return;
    if (!browseResult || (suggestion.teamId &&
      !isSameSide(browseResult.teamId, suggestion.teamId, browseResult.matchup.teams))) {
      return;
    }

    applyMatchupSelection(browseResult.matchup);
    setSelectedPlayerId(browseResult.participantId ?? suggestion.participantId);
    setSelectedOfferParticipantId(browseResult.participantId ?? suggestion.participantId);
    setSelectedTeamId(browseResult.teamId);
    form.setValue('playerName', browseResult.displayName, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });
    const teamName = browseResult.teamName ?? findPlayerSide(browseResult.teamId, browseResult.matchup.teams)?.displayName;
    if (teamName) {
      form.setValue('team', teamName, {
        shouldDirty: true,
        shouldTouch: true,
        shouldValidate: true,
      });
    }
  }

  async function handleTeamSuggestionSelection(suggestion: ParticipantSuggestion) {
    const request = ++selectionRequestRef.current;
    const selectionSport = selectedSport;
    const selectionDate = watchedValues.gameDate;
    const selectionMarket = selectedMarketType;
    const selectionEvent = selectedMatchupId;
    if (selectedTeamId !== suggestion.participantId) {
      setSelectedPlayerId(null);
      setSelectedOfferParticipantId(null);
      form.setValue('playerName', '', {
        shouldDirty: true,
        shouldTouch: true,
        shouldValidate: true,
      });
    }
    setSelectedTeamId(suggestion.participantId);

    if (identityMode === 'structured-fallback') {
      return;
    }

    const uniqueMatchupFromSlate = findUniqueMatchupForTeam(suggestion.participantId);
    if (uniqueMatchupFromSlate) {
      applyMatchupSelection(uniqueMatchupFromSlate);
      setSelectedTeamId(suggestion.participantId);
      return;
    }

    const browseResult = await resolveBrowseResultForSelection(
      suggestion.displayName,
      'team',
      suggestion.participantId,
    ).catch(() => null);

    const currentValues = form.getValues();
    if (
      request !== selectionRequestRef.current ||
      currentValues.sport !== selectionSport ||
      currentValues.gameDate !== selectionDate ||
      currentValues.marketType !== selectionMarket ||
      selectedMatchupRef.current !== selectionEvent ||
      currentValues.team !== suggestion.displayName
    ) return;
    if (!browseResult) {
      return;
    }

    applyMatchupSelection(browseResult.matchup);
    setSelectedTeamId(browseResult.teamId ?? suggestion.participantId);
  }

  function recheckOffers() {
    if (!selectedMatchupId || isRefreshingOffers) return;
    const recheck = (offerRecheckRef.current += 1);
    setIsRefreshingOffers(true);
    setOfferRecheckNotice(null);
    getEventBrowse(selectedMatchupId, buildEventBrowseOptions(selectedMatchup))
      .then((result) => {
        if (offerRecheckRef.current !== recheck) return;
        setEventBrowse(result);
        setEventBrowseError(null);
        reconcileSelectedOffer(result.offers);
      })
      .catch(() => {
        if (offerRecheckRef.current !== recheck) return;
        setEventBrowseError('Could not re-check offers. The prices below are from the last successful check.');
      })
      .finally(() => {
        if (offerRecheckRef.current === recheck) setIsRefreshingOffers(false);
      });
  }

  /** Keeps the ticket only while the source still quotes it; a price the capper typed is never erased. */
  function reconcileSelectedOffer(offers: EventOfferBrowseResult[]) {
    // Read through the ref: the capper may have picked another price while the check ran.
    const current = selectedOfferRef.current;
    if (!current) {
      setOfferRecheckNotice('Offers re-checked.');
      return;
    }
    const rechecked = recheckOffer(current.offer, current.side, offers);
    if (rechecked.kind === 'unchanged') {
      setSelectedOffer({ offer: rechecked.offer, side: current.side });
      setOfferRecheckNotice('Offers re-checked. Your price has not changed.');
      return;
    }
    const edited = editedQuoteFields(buildOfferQuote(current.offer, current.side), form.getValues()).length > 0;
    setSelectedOffer(null);
    const finding = rechecked.kind === 'moved' ? 'That price has changed.' : 'That price is no longer offered.';
    if (edited) {
      setOfferRecheckNotice(`${finding} The line and odds you typed are kept as a manual entry.`);
      return;
    }
    form.resetField('line');
    form.resetField('odds');
    // On a phone the capper may be on the ticket by now. The notice and the new prices are one screen back.
    void changeScreen(() => setTicketOpen(false), { back: true });
    setOfferRecheckNotice(`${finding} Tap a current price, or enter the line and odds yourself.`);
  }

  const step: PhoneStep = ticketOpen ? 'ticket' : selectedMatchup ? 'pick' : 'game';
  const goBack = usePhoneBack(successResult ? 0 : step === 'ticket' ? (selectedMatchup ? 2 : 1) : step === 'pick' ? 1 : 0, () => {
    if (ticketOpen) void changeScreen(() => setTicketOpen(false), { top: pricesScrollRef.current, back: true });
    else if (selectedMatchup) void changeScreen(clearSelectedMatchup, { back: true });
  });

  /** A price was tapped. On a phone that is the whole selection, so the ticket is next. */
  function takePrice(choose: () => void) {
    pricesScrollRef.current = window.scrollY;
    const row = tappedRef.current?.closest('.price-row, .team-price');
    if (row) carry([row, 'pick'], [tappedRef.current?.querySelector('.price-number, .text-right p:last-child, span:last-child'), 'price']);
    else carry();
    void changeScreen(() => { choose(); setTicketOpen(true); });
  }

  /** The phone's Next button, for a pick typed in by hand. */
  function openTicket() {
    const missing = selectionIssues(form.getValues());
    if (missing.length === 0) {
      // Found here rather than at the end. Official or Track Only is the ticket's question.
      const problem = findPickProblem({ ...form.getValues(), trackOnly: true });
      if (problem) toast({ ...problem, variant: 'destructive' });
      else takePrice(() => undefined);
      return;
    }
    for (const { name, message } of missing) form.setError(name, { type: 'required', message });
    // Not every one of these has a field to write under.
    toast({
      title: 'Not finished yet',
      description: describeInvalidFields(Object.fromEntries(missing.map(({ name, message }) => [name, { type: 'required', message }]))),
      variant: 'destructive',
    });
    showFirstError();
  }

  function offeredPlayer(offer: EventOfferBrowseResult) {
    return eventBrowse?.participants.find((participant) => (
      participant.participantType === 'player' &&
      (participant.participantId === offer.participantId || participant.canonicalId === offer.participantId)
    )) ?? null;
  }

  function applyLiveOfferSelection(offer: EventOfferBrowseResult, side: OfferSelectionSide) {
    const derivedMarketType = mapOfferToFormMarketType(offer);
    const nextOdds = side === 'under' ? offer.underOdds : offer.overOdds;
    if (nextOdds == null || !derivedMarketType) {
      return;
    }

    const inferredStatType = inferStatTypeFromMarketTypeId(offer.marketTypeId, offer.marketDisplayName);
    const resolvedTeamParticipantId =
      offer.participantId ??
      eventBrowse?.participants.find((participant) => (
        participant.participantType === sideType &&
        normalizeParticipantKey(participant.displayName) ===
          normalizeParticipantKey(offer.providerParticipantId)
      ))?.participantId ??
      offer.providerParticipantId;

    setOfferRecheckNotice(null);
    setSelectedOffer({ offer, side });
    if (selectedMarketType !== derivedMarketType) {
      setSuspendMarketReset(true);
    }
    form.setValue('marketType', derivedMarketType, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });
    form.setValue('eventName', selectedMatchup?.eventName ?? watchedValues.eventName, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });
    form.setValue('sportsbook', offer.sportsbookId ?? offer.sportsbookName ?? '', {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });
    form.setValue('odds', nextOdds, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });
    form.setValue('line', offer.line ?? undefined, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });

    if (derivedMarketType === 'player-prop') {
      const playerParticipant = offeredPlayer(offer);
      const playerTeam = findPlayerSide(playerParticipant?.teamId, matchupTeams);
      form.setValue('playerName', offer.participantName ?? '', {
        shouldDirty: true,
        shouldTouch: true,
        shouldValidate: true,
      });
      form.setValue('team', playerTeam?.displayName ?? playerParticipant?.teamName ?? '', {
        shouldDirty: true,
        shouldTouch: true,
        shouldValidate: true,
      });
      form.setValue('statType', inferredStatType ?? '', {
        shouldDirty: true,
        shouldTouch: true,
        shouldValidate: true,
      });
      form.setValue('direction', side === 'under' ? 'under' : 'over', {
        shouldDirty: true,
        shouldTouch: true,
        shouldValidate: true,
      });
      setSelectedPlayerId(playerParticipant?.canonicalId ?? offer.participantId);
      setSelectedTeamId(playerTeam ? matchupTeamKey(playerTeam) : playerParticipant?.teamId ?? null);
      setSelectedOfferParticipantId(offer.participantId);
      return;
    }

    if (isMoneylineMarketType(derivedMarketType) || isSpreadMarketType(derivedMarketType) || derivedMarketType === 'team-total') {
      form.setValue('team', offer.participantName ?? '', {
        shouldDirty: true,
        shouldTouch: true,
        shouldValidate: true,
      });
      form.setValue(
        'direction',
        derivedMarketType === 'team-total'
          ? side === 'under'
            ? 'under'
            : 'over'
          : undefined,
        {
          shouldDirty: true,
          shouldTouch: true,
          shouldValidate: true,
        },
      );
      setSelectedTeamId(resolvedTeamParticipantId);
      setSelectedPlayerId(null);
      return;
    }

    form.setValue('direction', side === 'under' ? 'under' : 'over', {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });
    setSelectedPlayerId(null);
    setSelectedTeamId(null);
  }

  function applyMoneylineTeamSelection(team: MatchupBrowseResult['teams'][number]) {
    form.setValue('team', team.displayName, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });
    setSelectedTeamId(team.teamId ?? team.participantId);
    form.clearErrors('team');

    const matchingOffer = moneylineOfferMap.get(team.teamId ?? '') ??
      moneylineOfferMap.get(team.participantId);

    if (matchingOffer) {
      applyLiveOfferSelection(matchingOffer, 'side');
      return;
    }

    setSelectedOffer(null);
    form.resetField('odds');
  }

  function applyPlayerPropTeamSelection(team: MatchupBrowseResult['teams'][number]) {
    const teamKey = matchupTeamKey(team);
    form.setValue('team', team.displayName, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });
    setSelectedTeamId(teamKey);
    form.clearErrors('team');

    const currentPlayerKey = selectedPlayerId?.trim().toLocaleLowerCase() ?? null;
    const selectedParticipant = eventBrowse?.participants.find((participant) => {
      if (participant.participantType !== 'player') {
        return false;
      }
      const participantKey = participant.participantId.trim().toLocaleLowerCase();
      const canonicalKey = participant.canonicalId?.trim().toLocaleLowerCase() ?? null;
      return participantKey === currentPlayerKey || canonicalKey === currentPlayerKey;
    });

    if (selectedParticipant && (!selectedParticipant.teamId || findPlayerSide(selectedParticipant.teamId, [team]))) {
      return;
    }

    setSelectedPlayerId(null);
    setSelectedOfferParticipantId(null);
    form.setValue('playerName', '', {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });
  }

  /** Back to every player's price, for a tap on the wrong one. */
  function clearPlayerChoice() {
    clearMatchupDependentSelection();
    form.clearErrors();
  }

  function clearMatchupDependentSelection() {
    setSelectedTeamId(null);
    setSelectedPlayerId(null);
    setSelectedOfferParticipantId(null);
    setSelectedOffer(null);
    form.setValue('team', '');
    form.setValue('playerName', '');
    form.setValue('statType', '');
    form.resetField('direction');
    form.resetField('line');
    form.resetField('odds');
  }

  function setDerivedMatchupName(awayName: string, homeName: string) {
    const nextEventName = awayName.trim() && homeName.trim()
      ? `${awayName.trim()} @ ${homeName.trim()}`
      : '';
    if (form.getValues('eventName') !== nextEventName) clearMatchupDependentSelection();
    form.setValue('eventName', nextEventName, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: Boolean(nextEventName),
    });
  }

  function handleStructuredSideChange(role: 'away' | 'home') {
    clearMatchupDependentSelection();
    if (role === 'away') {
      setAwayParticipantId(null);
    } else {
      setHomeParticipantId(null);
    }
    setDerivedMatchupName('', '');
  }

  function enterManualIdentityMode() {
    if (!canUseManualIdentity) return;
    setIdentityMode('manual');
    setAwayParticipantId(null);
    setHomeParticipantId(null);
    setSelectedTeamId(null);
    setSelectedPlayerId(null);
    setSelectedOfferParticipantId(null);
    setSelectedOffer(null);
    form.setValue('team', '');
    form.setValue('playerName', '');
    form.setValue('statType', '');
    form.resetField('direction');
    form.resetField('line');
    form.resetField('odds');
    setDerivedMatchupName(
      form.getValues('awayParticipantName') ?? '',
      form.getValues('homeParticipantName') ?? '',
    );
  }

  function retryStructuredIdentitySearch() {
    setIdentityMode('structured-fallback');
    setAwayParticipantId(null);
    setHomeParticipantId(null);
    setAwaySearchResolution('idle');
    setHomeSearchResolution('idle');
    form.setValue('awayParticipantName', '');
    form.setValue('homeParticipantName', '');
    setDerivedMatchupName('', '');
  }

  function handleManualSideChange(role: 'away' | 'home', value: string) {
    const awayName = role === 'away' ? value : (form.getValues('awayParticipantName') ?? '');
    const homeName = role === 'home' ? value : (form.getValues('homeParticipantName') ?? '');
    setDerivedMatchupName(awayName, homeName);
  }

  function applyStructuredSideSelection(
    role: 'away' | 'home',
    suggestion: ParticipantSuggestion,
  ) {
    const otherId = role === 'away' ? homeParticipantId : awayParticipantId;
    if (suggestion.participantId === otherId) {
      toast({
        title: 'Choose a different participant',
        description: `Choose different ${sideNoun}s for the away and home sides.`,
        variant: 'destructive',
      });
      if (role === 'away') {
        setAwayParticipantId(null);
        setAwaySearchResolution('idle');
        form.setValue('awayParticipantName', '', { shouldDirty: true, shouldValidate: true });
      } else {
        setHomeParticipantId(null);
        setHomeSearchResolution('idle');
        form.setValue('homeParticipantName', '', { shouldDirty: true, shouldValidate: true });
      }
      // Reject the matchup without discarding the capper's entered price.
      form.setValue('eventName', '', { shouldDirty: true, shouldTouch: true });
      return;
    }

    const previousId = role === 'away' ? awayParticipantId : homeParticipantId;
    if (previousId !== suggestion.participantId) clearMatchupDependentSelection();
    setIdentityMode('structured-fallback');
    if (role === 'away') {
      setAwayParticipantId(suggestion.participantId);
      setAwaySearchResolution('resolved');
    } else {
      setHomeParticipantId(suggestion.participantId);
      setHomeSearchResolution('resolved');
    }

    const awayName = role === 'away'
      ? suggestion.displayName
      : form.getValues('awayParticipantName') ?? '';
    const homeName = role === 'home'
      ? suggestion.displayName
      : form.getValues('homeParticipantName') ?? '';
    setDerivedMatchupName(
      role === 'away' || Boolean(awayParticipantId) ? awayName : '',
      role === 'home' || Boolean(homeParticipantId) ? homeName : '',
    );
  }

  function buildCanonicalIdentity(
    participantId: string | null,
    displayName: string | null | undefined,
    participantType: CanonicalParticipantIdentity['participantType'],
    teamId?: string | null,
  ): CanonicalParticipantIdentity | null {
    if (!participantId || !displayName?.trim()) return null;
    return {
      participantId,
      displayName: displayName.trim(),
      participantType,
      teamId: teamId ?? null,
    };
  }

  /**
   * The game's listing names this player but not a team playing in it. The pick is then sent without a
   * team: the API believes the listing, not the capper, and refuses any team beside this player.
   */
  function listedWithoutTeam(): boolean {
    if (identityMode !== 'canonical' || !isTeamSport || selectedMarketType !== 'player-prop') return false;
    const player = eventBrowse?.participants.find((participant) =>
      participant.participantType === 'player' &&
      (participant.participantId === selectedPlayerId || participant.canonicalId === selectedPlayerId));
    return Boolean(player) && !findPlayerSide(player?.teamId, matchupTeams);
  }

  function buildParticipantResolution(values: BetFormValues): SmartFormParticipantResolution {
    if (identityMode === 'manual') {
      return {
        resolution: 'manual',
        sportId: values.sport,
        eventId: null,
        manualOverride: true,
        reason: 'canonical-coverage-gap',
        enteredEventName: values.eventName,
        // Distinct names only: `values.team` normally repeats the away or home
        // side, and the API rejects manual provenance that lists one display
        // name under two roles.
        enteredParticipants: buildManualEnteredParticipants(values),
      };
    }

    const awayTeam = selectedMatchup?.teams.find((team) => team.role === 'away') ?? null;
    const homeTeam = selectedMatchup?.teams.find((team) => team.role === 'home') ?? null;
    const selectedTeamParticipant = eventBrowse?.participants.find((participant) =>
      participant.participantType === 'team' &&
      (participant.participantId === selectedTeamId || participant.canonicalId === selectedTeamId),
    ) ?? null;
    const selectedPlayerParticipant = eventBrowse?.participants.find((participant) =>
      participant.participantType === 'player' &&
      (participant.participantId === selectedPlayerId || participant.canonicalId === selectedPlayerId),
    ) ?? null;

    const canonicalResolution: CanonicalParticipantResolution = {
      resolution: 'canonical',
      sportId: values.sport,
      eventId: identityMode === 'canonical' ? (selectedMatchup?.eventId ?? null) : null,
      eventName: values.eventName,
      away: buildCanonicalIdentity(
        awayTeam ? matchupTeamKey(awayTeam) : awayParticipantId,
        awayTeam?.displayName ?? values.awayParticipantName,
        'team',
      ),
      home: buildCanonicalIdentity(
        homeTeam ? matchupTeamKey(homeTeam) : homeParticipantId,
        homeTeam?.displayName ?? values.homeParticipantName,
        'team',
      ),
      team: listedWithoutTeam() ? null : buildCanonicalIdentity(
        selectedTeamId,
        selectedTeamParticipant?.displayName ?? values.team,
        'team',
      ),
      player: buildCanonicalIdentity(
        selectedPlayerId,
        selectedPlayerParticipant?.displayName ?? values.playerName,
        'player',
        selectedPlayerParticipant ? selectedPlayerParticipant.teamId : selectedTeamId,
      ),
    };
    // WORK-2026110802: canonical teams stay; the player is a manual entry with unverified identity.
    if (onePersonSides) return withPlayerSides(canonicalResolution);
    return manualPlayerActive
      ? withManualPlayer(
          canonicalResolution,
          values.playerName ?? '',
          manualPlayerConfirmationRef.current?.map((candidate) => candidate.participantId) ?? null,
        )
      : canonicalResolution;
  }

  // WORK-2026110802: the operator picked one of the suggested catalog players -- the leg
  // switches to that canonical player and the manual entry is withdrawn. Nothing is submitted
  // until the operator saves again.
  function selectManualPlayerCandidate(candidate: ManualPlayerCandidate) {
    const side = manualPlayerCandidateSide(candidate, manualPlayerCandidateSides);
    // Fail closed: a player on neither matchup team cannot become this leg (the button is
    // disabled; this guards any other caller).
    if (!side) return;
    if (side.participantId !== selectedTeamId) {
      setSelectedTeamId(side.participantId);
      form.setValue('team', side.label, { shouldDirty: true, shouldTouch: true, shouldValidate: true });
    }
    setManualPlayerCandidates(null);
    setManualPlayerRequested(false);
    setSelectedPlayerId(candidate.participantId);
    setSelectedOfferParticipantId(candidate.participantId);
    form.setValue('playerName', candidate.displayName, {
      shouldDirty: true,
      shouldTouch: true,
      shouldValidate: true,
    });
  }

  // "None of these": resubmit once with the operator's confirmation; the API re-derives the
  // candidates and records the player as unverified only when they still match exactly.
  function confirmNoneOfManualPlayerCandidates() {
    manualPlayerConfirmationRef.current = manualPlayerCandidates ?? [];
    setManualPlayerCandidates(null);
    void form.handleSubmit((values) => sendPick(values), onInvalid)();
  }

  /** The form stopped the pick, so say so: the message under a field may be off screen. */
  function onInvalid(errors: FieldErrors<BetFormValues>) {
    toast({
      title: 'Pick not submitted',
      description: describeInvalidFields(errors),
      variant: 'destructive',
    });
    setTicketOpen(Object.keys(errors).every(isTicketField));
    showFirstError();
  }

  function showFirstError() {
    // The messages render after this returns.
    setTimeout(() => {
      const message = [...document.querySelectorAll<HTMLElement>('[data-field-error]')].find((element) => element.offsetParent);
      message?.scrollIntoView({ block: 'center' });
      message?.parentElement
        ?.querySelector<HTMLElement>('input:not([disabled]), textarea:not([disabled]), button:not([disabled])')
        ?.focus({ preventScroll: true });
    });
  }

  /** Why this pick can't be sent, found before sending rather than after the API refuses it. */
  function findPickProblem(values: BetFormValues): { title: string; description: string } | null {
    if (identityMode === 'structured-fallback' && (!awayParticipantId || !homeParticipantId)) {
      return {
        title: `Select both ${sideNoun}s`,
        description: `Choose both ${sideNoun}s from the search results. If neither ${sideNoun} is found, you can enter both manually.`,
      };
    }
    if (awayParticipantId && awayParticipantId === homeParticipantId) {
      return { title: 'Invalid matchup', description: 'Event sides must be different.' };
    }

    if (selectedMarketType === 'player-prop' && isTeamSport && !values.team?.trim() && !listedWithoutTeam()) {
      return { title: 'Choose the player’s team', description: `We couldn’t tell which team ${values.playerName?.trim() || 'this player'} is on. Tap the team, then send the pick.` };
    }

    // UTV2-1786: refuse the payload shapes the API's Smart Form contract
    // rejects, before submitting rather than after a 400. Each rule is stated
    // once, in `evaluateSubmissionGuards`, next to the server rule it mirrors.
    return evaluateSubmissionGuards({
      sportId: values.sport,
      identityMode,
      awayParticipantName: values.awayParticipantName,
      homeParticipantName: values.homeParticipantName,
      team: values.team,
      playerName: values.playerName,
      canonicalEventId: identityMode === 'canonical' ? (selectedMatchup?.eventId ?? null) : null,
      selectedSideId: selectedTeamId,
      selectedPlayerId,
      isPlayerProp: selectedMarketType === 'player-prop',
      manualPlayerRequested,
      playerSearchResolution,
      distributionMode: distributionModeFor(values.trackOnly),
    });
  }

  function buildPickPayload(values: BetFormValues, loadedCatalog: CatalogData): SubmitPickPayload {
    const submittedSportsbook = values.sportsbook ?? '';
    const normalizedSubmittedSportsbook = submittedSportsbook.trim().toLocaleLowerCase();
    const selectedOfferMatchesSubmittedBook = selectedOffer
      ? normalizedSubmittedSportsbook.length === 0 ||
        normalizedSubmittedSportsbook === (selectedOffer.offer.sportsbookId ?? '').toLocaleLowerCase() ||
        normalizedSubmittedSportsbook === (selectedOffer.offer.sportsbookName ?? '').toLocaleLowerCase()
      : false;
    const resolvedSportsbookId = selectedOfferMatchesSubmittedBook
      ? (selectedOffer?.offer.sportsbookId ?? resolveSportsbookId(loadedCatalog, values.sportsbook))
      : resolveSportsbookId(loadedCatalog, values.sportsbook);
    const resolvedEventId = identityMode === 'canonical' ? (selectedMatchup?.eventId ?? null) : null;

    const teamless = listedWithoutTeam();
    return buildSubmissionPayload(teamless ? { ...values, team: '' } : values, {
      submissionMode: selectedOffer ? 'live-offer' : 'manual',
      eventId: resolvedEventId,
      leagueId: eventBrowse?.leagueId ?? selectedMatchup?.leagueId ?? null,
      teamId: teamless ? null : selectedTeamId,
      playerId: selectedPlayerId,
      pickedSideIsPlayer: onePersonSides && identityMode !== 'manual',
      canonicalMarketTypeId: selectedOffer ? resolveOfferMarketTypeId(selectedOffer.offer) : null,
      sportsbookId: resolvedSportsbookId,
      manualOverrideFields:
        values.sportsbook && !resolvedSportsbookId
          ? ['sportsbook']
          : [],
      selectedOffer: selectedOffer ? buildOfferQuote(selectedOffer.offer, selectedOffer.side) : null,
      distributionMode: distributionModeFor(values.trackOnly),
      participantResolution: buildParticipantResolution(values),
      playerProvenance: manualPlayerActive ? MANUAL_PLAYER_PROVENANCE : null,
    });
  }

  /** What a parlay leg sends. It throws with the reason when the pick can't be a leg. */
  function buildLegPayload(values: BetFormValues): SubmitPickPayload {
    if (!catalog) throw new Error('The form is still loading. Try again in a moment.');
    const problem = findPickProblem(values);
    if (problem) throw new Error(`${problem.title}. ${problem.description}`);
    if (identityMode === 'manual' || manualPlayerActive) {
      throw new Error(
        'A game or player entered by hand is settled by hand, so it can only be sent as a single pick.',
      );
    }
    return buildPickPayload(values, catalog);
  }

  function refuseMissingQaIdentity(): boolean {
    if (missingQaIdentity) {
      toast({ title: 'Test capper required', description: 'This local QA preview has no test capper. Saving is disabled until an explicit test identity is available.', variant: 'destructive' });
    }
    return missingQaIdentity;
  }

  /** One submission at a time. Returns false when one is already on its way. */
  function beginSubmission(): boolean {
    if (submissionGuardRef.current?.acquire() !== 'acquired') {
      toast({
        title: 'Saving your pick',
        description: 'Please wait for the current submission to finish.',
      });
      return false;
    }
    setIsSubmitting(true);
    return true;
  }

  function endSubmission() {
    submissionGuardRef.current?.release();
    setIsSubmitting(false);
  }

  /** Sends the slip. The form gives only the units, Track Only and the capper. */
  async function submitParlay(lateConfirmed = false) {
    if (refuseMissingQaIdentity()) return;
    const odds = parlayOdds(slipLegs, sportsbookOdds);
    if (slipProblem || odds === null) {
      toast({ title: 'Parlay not submitted', description: slipProblem ?? '', variant: 'destructive' });
      return;
    }
    if (form.getValues('trackOnly') === undefined) {
      onInvalid({ trackOnly: { type: 'required', message: 'Choose Official pick or Track Only' } });
      form.setError('trackOnly', { type: 'required', message: 'Choose Official pick or Track Only' });
      return;
    }
    const lateNotice = describeStartedLegs();
    if (lateNotice && !lateConfirmed) {
      setLateConfirm({ notice: lateNotice, official: !form.getValues('trackOnly'), send: () => void submitParlay(true) });
      return;
    }
    if (!beginSubmission()) return;
    try {
      const { units, trackOnly, capper, breakdownWhy, breakdownRisk } = form.getValues();
      const terms = { units, trackOnly, breakdownWhy, breakdownRisk, sportsbookOdds, capper: effectiveCapper?.capperId ?? capper };
      const result = await submitPick(buildParlayPayload(slipLegs, terms));
      dismiss();
      // Awaited, so that a second tap can't send again before the receipt replaces the button.
      await changeScreen(() => {
        setSubmittedStartedNotice(lateNotice);
        setSubmittedParlay({ legs: legSummaries, odds, units, capper: terms.capper });
        setSuccessResult(result);
        setTicketOpen(false);
      });
    } catch (err) {
      toast({
        title: submitFailureTitle(err),
        description: describeSubmitFailure(err, {}),
        variant: 'destructive',
      });
    } finally {
      endSubmission();
    }
  }

  async function sendPick(values: BetFormValues, lateConfirmed = false) {
    if (refuseMissingQaIdentity() || !catalog) return;
    const problem = findPickProblem(values);
    if (problem) {
      toast({ ...problem, variant: 'destructive' });
      setTicketOpen(false);
      return;
    }
    // Read at the tap, not at the last render: the form may have been open when the game began.
    const lateNotice = describeStartedGame(gameStart, Date.now());
    if (lateNotice && !lateConfirmed) {
      setLateConfirm({ notice: lateNotice, official: !values.trackOnly, send: () => void sendPick(values, true) });
      return;
    }
    if (!beginSubmission()) return;
    try {
      // Disabled identity controls are omitted by react-hook-form. Preserve the
      // displayed capper claim; the API still authenticates and pins identity.
      const submissionValues = { ...values, capper: effectiveCapper?.capperId ?? values.capper };
      const payload = buildPickPayload(submissionValues, catalog);
      const result = await submitPick(payload);
      dismiss();
      const rejectedCandidates = manualPlayerActive ? (manualPlayerConfirmationRef.current?.length ?? 0) : 0;
      // Awaited, so that a second tap can't send again before the receipt replaces the button.
      await changeScreen(() => {
        setSubmittedValues(submissionValues);
        setSubmittedStartedNotice(lateNotice);
        setSubmittedPlayerProvenance(manualPlayerActive ? MANUAL_PLAYER_PROVENANCE : null);
        setSubmittedRejectedCandidateCount(rejectedCandidates);
        setSuccessResult(result);
        setTicketOpen(false);
      });
    } catch (err) {
      const candidates = manualPlayerActive ? readManualPlayerCandidates(err) : null;
      if (candidates) {
        // Not a failure: the API wants the operator to rule out similar catalog players first.
        // The question is beside the player's name, which a phone's ticket screen doesn't show.
        await changeScreen(() => { setManualPlayerCandidates(candidates); setTicketOpen(false); }, { back: true });
        setTimeout(() => document.querySelector('[data-testid="manual-player-candidates"]')?.scrollIntoView({ block: 'center' }));
      } else {
        toast({
          title: submitFailureTitle(err),
          description: describeSubmitFailure(err, { player: values.playerName, team: values.team }),
          variant: 'destructive',
        });
      }
    } finally {
      manualPlayerConfirmationRef.current = null;
      endSubmission();
    }
  }

  /** Another pick on the game just used: the game, date and book stay, the pick itself doesn't. */
  function startSameGame() {
    setSuccessResult(null);
    setSubmittedValues(null);
    setSelectedOffer(null);
    setSelectedOfferParticipantId(null);
    setSelectedPlayerId(null);
    setSelectedTeamId(null);
    setPlayerSearchResolution('idle');
    setSubmittedPlayerProvenance(null);
    const { sport, gameDate, sportsbook, eventName, awayParticipantName, homeParticipantName } = form.getValues();
    form.reset({
      sport, gameDate, sportsbook, eventName, awayParticipantName, homeParticipantName,
      playerName: '', statType: '', team: '', units: 1, breakdownWhy: '', breakdownRisk: '',
      capper: effectiveCapper?.capperId,
      trackOnly: closedSport ? true : undefined,
    });
  }

  if (successResult && submittedParlay) {
    return (
      <main className="receipt-shell min-h-screen flex items-center justify-center p-6">
        <ParlayReceipt
          result={successResult}
          parlay={submittedParlay}
          startedNotice={submittedStartedNotice}
          onSubmitAnother={() => {
            setSuccessResult(null);
            setSubmittedParlay(null);
            setSlipLegs([]);
            form.setValue('units', 1.0);
            clearBreakdown();
            form.setValue('trackOnly', undefined as never);
            setSportsbookOdds(undefined);
          }}
        />
      </main>
    );
  }

  if (successResult && submittedValues) {
    return (
      <main className="receipt-shell min-h-screen flex items-center justify-center p-6">
        <SuccessReceipt
          result={successResult}
          startedNotice={submittedStartedNotice}
          onSameGame={selectedMatchup ? startSameGame : undefined}
          submittedValues={submittedValues}
          sportsbookName={catalog?.sportsbooks.find((book) => book.id === submittedValues.sportsbook)?.name}
          playerProvenance={submittedPlayerProvenance}
          rejectedCandidateCount={submittedRejectedCandidateCount}
          onSubmitAnother={() => {
            setSuccessResult(null);
            setSubmittedValues(null);
            setSelectedMatchupId(null);
            setEventBrowse(null);
            setSelectedOffer(null);
            setSelectedOfferParticipantId(null);
            setSelectedPlayerId(null);
            setSelectedTeamId(null);
            setAwayParticipantId(null);
            setHomeParticipantId(null);
            setAwaySearchResolution('idle');
            setHomeSearchResolution('idle');
            setPlayerSearchResolution('idle');
            setManualPlayerRequested(false);
            setManualPlayerCandidates(null);
            setSubmittedRejectedCandidateCount(0);
            setSubmittedPlayerProvenance(null);
            setIdentityMode(searchesSides ? 'structured-fallback' : 'manual');
            setBrowseMode(readEntryMode());
            setLiveEntryMode('browse');
            setBrowseSearchQuery('');
            setBrowseSearchResults([]);
            setBrowseSearchError(null);
            setHasSearchedBrowse(false);
            const savedBook = (() => { try { return sessionStorage.getItem(SPORTSBOOK_SESSION_KEY); } catch { return null; } })();
            form.reset({
              sport: submittedValues.sport,
              eventName: '',
              awayParticipantName: '',
              homeParticipantName: '',
              playerName: '',
              statType: '',
              team: '',
              sportsbook: savedBook ?? DEFAULT_OPERATOR_SPORTSBOOK_ID,
              capperConviction: undefined,
              gameDate: submittedValues.gameDate,
              units: 1.0,
              odds: undefined,
              goodDownToLine: undefined,
              goodDownToOdds: undefined,
              breakdownWhy: '',
              breakdownRisk: '',
              line: undefined,
              direction: undefined,
              capper: effectiveCapper?.capperId,
              trackOnly: closedSport ? true : undefined,
            });
          }}
        />
      </main>
    );
  }

  if (catalogError) {
    return (
      <main className="workspace-state">
        <BrandLogo />
        <div className="workspace-state-card" role="alert">
          <h1>We couldn’t load your workspace.</h1>
          <p>{catalogError}</p>
          <p>Check your connection and try again.</p>
          <Button type="button" onClick={() => window.location.reload()}>Try again</Button>
        </div>
      </main>
    );
  }

  if (!catalog) {
    return (
      <main className="workspace-state" role="status" aria-live="polite">
        <BrandLogo />
        <div className="workspace-state-card">
          <h1>Loading your workspace…</h1>
          <p>Getting your sports, markets, and books ready.</p>
          <div className="loading-bars" aria-hidden="true"><span /><span /><span /></div>
        </div>
      </main>
    );
  }

  function renderPlayerChoice(player: EventBrowseResult['participants'][number]) {
    return (
      <Button
        key={player.participantId}
        type="button"
        variant={selectedOfferParticipantId === player.participantId ? 'default' : 'outline'}
        size="sm"
        onClick={() => {
          setSelectedOfferParticipantId(player.participantId);
          setSelectedPlayerId(player.canonicalId ?? player.participantId);
          form.setValue('playerName', player.displayName, {
            shouldDirty: true,
            shouldTouch: true,
            shouldValidate: true,
          });
        }}
      >
        {player.displayName}
      </Button>
    );
  }

  function renderLiveOfferSection() {
    if (browseMode !== 'live-offer' || !selectedSport) {
      return null;
    }

    const wanted = playerFilter.trim().toLocaleLowerCase();
    const namedOffers = wanted ? filteredOffers.filter((offer) => offer.participantName?.toLocaleLowerCase().includes(wanted)) : filteredOffers;
    const shownOffers = filteredOffers.length > 0;
    const showsFaces = eventBrowse?.participants.some((participant) => participant.participantType === 'player' && smallImageUrl(participant.imageUrl, 260, 190)) ?? false;

    return (
      <section className="offers-section space-y-4" data-chosen={selectedMatchup ? true : undefined} style={selectedMatchup ? gameColors(selectedMatchup, selectedSport) : undefined}>
        <div className="offers-heading">
          <div>
            <h2>{selectedMatchup ? <GameName matchup={selectedMatchup} sport={selectedSport} /> : 'Games'}</h2>
            {selectedMatchup && (
              <p className="text-sm text-muted-foreground">
                {formatTimestampLabel(selectedMatchup.startTime ?? selectedMatchup.eventDate)}
              </p>
            )}
          </div>
          <div
            data-testid="offer-status"
            data-tone={offerStatus.tone}
            className={cn(
              'rounded-full px-3 py-1 text-xs font-semibold',
              offerStatus.tone === 'live' && 'bg-emerald-500/15 text-emerald-300',
              offerStatus.tone === 'stale' && 'bg-amber-500/15 text-amber-300',
              offerStatus.tone === 'none' && 'bg-muted text-muted-foreground',
            )}
          >
            {offerStatus.label}
          </div>
        </div>

        {!selectedMatchup ? (
        <div className="entry-mode slate-mode">
          <button
            type="button"
            aria-pressed={liveEntryMode === 'browse'}
            onClick={() => setLiveEntryMode('browse')}
          >
            Browse slate
          </button>
          <button
            type="button"
            aria-pressed={liveEntryMode === 'search'}
            onClick={() => setLiveEntryMode('search')}
          >
            Search
          </button>
        </div>
        ) : null}

        {liveEntryMode === 'search' && !selectedMatchup ? (
          <div className="space-y-3 rounded-xl border border-border bg-card p-4">
            <div className="space-y-1">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Search
              </p>
              <p className="text-sm text-muted-foreground">
                Search players, teams, and matchups for {selectedSport} on {watchedValues.gameDate}.
              </p>
            </div>
            <Input
              value={browseSearchQuery}
              placeholder="Type a player, team, or matchup"
              onChange={(event) => {
                setBrowseSearchQuery(event.target.value);
                setBrowseSearchError(null);
              }}
            />
            {isSearchingBrowse ? (
              <p className="text-sm text-muted-foreground">Searching the live slate...</p>
            ) : null}
            {browseSearchError ? <p className="text-sm text-destructive">{browseSearchError}</p> : null}
            {!isSearchingBrowse && !browseSearchError && hasSearchedBrowse && browseSearchResults.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border px-4 py-4 text-sm text-muted-foreground">
                No result matched “{browseSearchQuery.trim()}” for this date. Try another name or build your matchup below.
              </div>
            ) : null}
            {browseSearchResults.length > 0 ? (
              <div className="grid gap-2">
                {browseSearchResults.map((result) => {
                  const isSelected = result.matchup.eventId === selectedMatchupId;
                  const isLive = isLiveGame(result.matchup);
                  const searchContext = describeSearchResultContext(result);

                  return (
                    <button
                      key={[
                        result.resultType,
                        result.participantId ?? 'matchup',
                        result.matchup.eventId,
                      ].join(':')}
                      type="button"
                      onClick={() => void changeScreen(() => applyBrowseSearchSelection(result))}
                      className={cn(
                        'rounded-xl border px-4 py-3 text-left transition-colors',
                        isSelected
                          ? 'border-primary bg-primary/10'
                          : 'border-border bg-card hover:border-primary/50',
                      )}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1">
                          <p className="font-medium text-foreground">{result.displayName}</p>
                          {searchContext ? <p className="text-xs text-muted-foreground">{searchContext}</p> : null}
                          <p className="text-xs text-muted-foreground">
                            {formatMatchup(result.matchup)} · {formatTimestampLabel(result.matchup.startTime ?? result.matchup.eventDate)}
                            {isLive ? (
                              <span className="ml-2 rounded bg-red-600 px-1.5 py-0.5 text-xs font-bold text-white">
                                LIVE
                              </span>
                            ) : null}
                          </p>
                        </div>
                        <span className="rounded-full bg-muted px-2.5 py-1 text-[11px] font-semibold tracking-wide text-muted-foreground">
                          {buildSearchResultTone(result.resultType)}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        {liveEntryMode === 'browse' && isLoadingMatchups ? (
          <p className="text-sm text-muted-foreground">Loading matchups...</p>
        ) : null}
        {liveEntryMode === 'browse' && matchupsError ? <p className="text-sm text-destructive">{matchupsError}</p> : null}
        {liveEntryMode === 'browse' && !isLoadingMatchups && !matchupsError && matchups.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-card px-4 py-5 text-sm text-muted-foreground">
            {searchesSides
              ? `No ${isTeamSport ? 'games' : 'fights'} are listed here for ${watchedValues.gameDate}. Build your matchup with the ${sideNoun} fields below.`
              : `No events are listed here for ${watchedValues.gameDate}. Enter your event and competitors below.`}
          </div>
        ) : null}
        {liveEntryMode === 'browse' && matchups.length > 0 && !selectedMatchup ? (
          <div className="grid gap-2">
            {[...matchups].sort((left, right) => Number(isLiveGame(left)) - Number(isLiveGame(right))).map((matchup) => {
              const isSelected = matchup.eventId === selectedMatchupId;
              const isLive = isLiveGame(matchup);
              return (
                <button
                  key={matchup.eventId}
                  type="button"
                  onPointerDown={() => askForEvent(matchup.eventId, buildEventBrowseOptions(matchup))}
                  onClick={(event) => {
                    carry([event.currentTarget, 'pick']);
                    void changeScreen(() => applyMatchupSelection(matchup));
                  }}
                  aria-current={isSelected || undefined}
                  className="game-row"
                  style={gameColors(matchup, selectedSport)}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <GameName matchup={matchup} sport={selectedSport} />
                    </div>
                    <p className="game-time">
                      {/* The list is one day's games, and the day is named above it. */}
                      {formatTimestampLabel(matchup.startTime ?? matchup.eventDate).replace(/^Today · /, '')}
                      {isLive ? <span className="live-tag">LIVE</span> : null}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        ) : null}

        {!selectedMatchup && !isLoadingMatchups ? (
          <button type="button" className="by-hand lg:hidden" onClick={() => { setBrowseMode('manual'); setSetupOpen(false); window.scrollTo({ top: 0 }); }}>
            Game not listed? Enter it by hand
          </button>
        ) : null}

        {selectedMatchup ? (
          <div className="chosen-game space-y-4">
            <div className="flex items-center justify-between gap-3">
              <Button type="button" variant="outline" className="hidden lg:inline-flex" onClick={clearSelectedMatchup}>
                Change game
              </Button>
              {isLoadingEventBrowse ? (
                <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
                  <Spinner className="h-3 w-3" />
                  Loading offers…
                </span>
              ) : null}
            </div>

            {eventBrowseError ? <p className="text-sm text-destructive">{eventBrowseError}</p> : null}

            {offersStateNotice && offersStateNotice.tone === 'stale' ? (
              <div
                role="status"
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm font-medium text-amber-200"
              >
                {offersStateNotice.label}
              </div>
            ) : null}

            {isLatestOfferSnapshotStale && latestOfferSnapshotAt ? (
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm font-medium text-amber-200">
                Odds as of {formatObservedAt(latestOfferSnapshotAt)}
              </div>
            ) : null}

            {eventBrowse ? (
              <div className="space-y-4">
                <div className="space-y-2">
                  <p className="sr-only">Market family</p>
                  {eventBrowse.offers.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-border bg-background/60 px-4 py-3 text-sm text-muted-foreground">
                      No live odds available — enter manually
                    </p>
                  ) : null}
                  <MarketTypeGrid
                    availableTypes={visibleMarketFamilies}
                    selected={selectedMarketType}
                    sportId={selectedSport ?? undefined}
                    onSelect={(type) => {
                      remember(LAST_MARKET_KEY, type);
                      form.setValue('marketType', type, { shouldDirty: true, shouldTouch: true, shouldValidate: true });
                    }}
                  />
                </div>

                {selectedMarketType === 'player-prop' ? (
                  <div className="space-y-3">
                    {shownOffers && (
                      <div className="quick-filters lg:hidden">
                        <div role="group" aria-label="Stat" className="stat-chips">
                          <Plate on={watchedValues.statType} />
                          {availablePlayerPropStatTypes.map((statType) => (
                            <button
                              key={statType}
                              type="button"
                              className="choice"
                              aria-pressed={watchedValues.statType === statType}
                              onClick={() => {
                                const next = watchedValues.statType === statType ? '' : statType;
                                // A price already taken belongs to the old stat.
                                if (selectedOffer) clearPlayerChoice();
                                form.setValue('statType', next);
                              }}
                            >
                              {statType}
                            </button>
                          ))}
                        </div>
                        <Input
                          type="search"
                          aria-label="Find a player"
                          placeholder="Find a player"
                          autoComplete="off"
                          value={playerFilter}
                          onChange={(event) => setPlayerFilter(event.target.value)}
                        />
                      </div>
                    )}
                    <div className={cn('prop-filters', shownOffers && 'phone-hidden')}>
                      <div className="space-y-2">
                        <p className="text-sm font-medium leading-none">Team</p>
                        <div className="grid grid-cols-2 gap-2">
                          {matchupTeams.map((team) => {
                            const teamKey = matchupTeamKey(team);
                            const isSelected = selectedTeamId === teamKey;
                            return (
                              <button
                                key={team.participantId}
                                type="button"
                                onClick={() => applyPlayerPropTeamSelection(team)}
                                aria-pressed={isSelected}
                                className="choice team-choice"
                                style={teamStyle(selectedSport, team.displayName)}
                              >
                                {team.displayName}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      <ParticipantAutocompleteField
                        form={form}
                        name="playerName"
                        label="Player"
                        placeholder="Type a player name"
                        searchType="player"
                        eventId={selectedMatchupId}
                        teamId={mediaTeamParticipantId(selectedTeamId, selectedMatchup?.teams ?? [])}
                        teamAlias={selectedTeamId}
                        sport={selectedSport}
                        allowedParticipantIds={allowedPlayerIds}
                        onSuggestionSelected={handlePlayerSuggestionSelection}
                        onManualChange={() => setSelectedPlayerId(null)}
                        disabledOverride={!selectedTeamId}
                      />
                      <FormField
                        control={form.control}
                        name="statType"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Stat Type</FormLabel>
                            <Select
                              disabled={availablePlayerPropStatTypes.length === 0}
                              onValueChange={field.onChange}
                              value={field.value ?? ''}
                            >
                              <FormControl>
                                <SelectTrigger>
                                  <SelectValue placeholder="Select stat" />
                                </SelectTrigger>
                              </FormControl>
                              <SelectContent>
                                {availablePlayerPropStatTypes.map((statType) => (
                                  <SelectItem key={statType} value={statType}>
                                    {statType}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>
                    {filteredOffers.length === 0 ? (<>
                    <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Player
                    </p>
                    {groupedPlayers.length > 0 ? (
                      <div className="space-y-3">
                        {groupedPlayers.map((group) => (
                          <div key={group.teamName} className="space-y-2">
                            <p className="text-xs text-muted-foreground">{group.teamName}</p>
                            <div className="flex flex-wrap gap-2">{group.players.map(renderPlayerChoice)}</div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="rounded-xl border border-dashed border-border bg-background/60 px-4 py-3 text-sm text-muted-foreground">
                        Live player listings are unavailable for this game right now. Search by team or player name to finish the prop ticket manually.
                      </div>
                    )}
                    </>) : null}
                  </div>
                ) : null}

                {isMoneylineMarketType(selectedMarketType) && matchupTeams.length > 0 ? (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-3">
                      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        {selectedMarketLabel ?? 'Team to Win'}
                      </p>
                      <span className="text-xs text-muted-foreground">
                        {selectedSportsbookValue ? 'Odds filtered by sportsbook' : 'Select a sportsbook to lock odds'}
                      </span>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {matchupTeams.map((team) => {
                        const offer = moneylineOfferMap.get(team.teamId ?? '') ?? moneylineOfferMap.get(team.participantId);
                        const isSelected = selectedTeamId === (team.teamId ?? team.participantId);
                        return (
                          <button
                            key={team.participantId}
                            type="button"
                            onClick={() => {
                              if (offer) takePrice(() => applyMoneylineTeamSelection(team));
                              else applyMoneylineTeamSelection(team);
                            }}
                            aria-pressed={isSelected}
                            style={teamStyle(selectedSport, team.displayName)}
                            className={cn(
                              'team-price rounded-xl border px-4 py-4 text-left',
                              isSelected
                                ? 'border-primary bg-primary/10'
                                : 'border-border bg-background hover:border-primary/50',
                            )}
                          >
                            <div className="flex items-start justify-between gap-3">
                              <TeamLogo src={team.imageUrl} size={40} />
                              <div className="row-text">
                                <p className="font-semibold text-foreground">{team.displayName}</p>
                                <p className="text-xs text-muted-foreground">
                                  {offer?.sportsbookName ?? (selectedSportsbookValue ? watchedValues.sportsbook : 'Manual fallback')}
                                </p>
                              </div>
                              <span className="price-number">
                                {buildOddsLabel(offer?.overOdds)}
                              </span>
                            </div>
                            {offer ? <OfferAge snapshotAt={offer.snapshotAt} /> : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {isSpreadMarketType(selectedMarketType) && spreadOffers.length > 0 ? (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-3">
                      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        {selectedMarketLabel ?? 'Spread'}
                      </p>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {spreadOffers.map((offer) => {
                        const teamKey = offer.participantId ?? offer.providerParticipantId ?? offer.participantName ?? offer.marketDisplayName;
                        const isSelected = selectedOffer?.offer === offer;
                        return (
                          <button
                            key={`${teamKey}:${offer.line ?? 'line'}`}
                            type="button"
                            onClick={() => takePrice(() => applyLiveOfferSelection(offer, 'side'))}
                            aria-pressed={isSelected}
                            style={teamStyle(selectedSport, offer.participantName)}
                            className={cn(
                              'team-price rounded-xl border px-4 py-4 text-left',
                              isSelected
                                ? 'border-primary bg-primary/10'
                                : 'border-border bg-background hover:border-primary/50',
                            )}
                          >
                            <div className="flex items-start justify-between gap-3">
                              <TeamLogo src={findPlayerSide(offer.participantId, matchupTeams)?.imageUrl} size={40} />
                              <div className="row-text">
                                <p className="font-semibold text-foreground">{offer.participantName ?? 'Team'}</p>
                                <p className="text-xs text-muted-foreground">
                                  {offer.sportsbookName ?? (selectedSportsbookValue ? watchedValues.sportsbook : 'Live offer')}
                                </p>
                              </div>
                              <div className="text-right">
                                <p className="text-sm font-semibold text-foreground">
                                  {formatLineLabel(offer.line) ?? 'Line pending'}
                                </p>
                                <p className="text-xs text-muted-foreground">{buildOddsLabel(offer.overOdds)}</p>
                              </div>
                            </div>
                            <OfferAge snapshotAt={offer.snapshotAt} />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {isTotalMarketType(selectedMarketType) && totalOffers.length > 0 ? (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-3">
                      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        {selectedMarketLabel ?? 'Total'}
                      </p>
                    </div>
                    <div className="space-y-2">
                      {totalOffers.map((offer) => (
                        <div
                          key={`${offer.marketTypeId ?? offer.providerMarketKey}:${offer.line ?? 'line'}`}
                          className="price-row rounded-xl border border-border bg-background"
                        >
                          <div className="flex items-center justify-between gap-3">
                            <div>
                              <p className="font-semibold text-foreground">{selectedMarketLabel ?? 'Game Total'}</p>
                              <p className="text-xs text-muted-foreground">
                                {offer.sportsbookName ?? (selectedSportsbookValue ? watchedValues.sportsbook : 'Live offer')}
                              </p>
                              <OfferAge snapshotAt={offer.snapshotAt} />
                            </div>
                            <span className="price-number">
                              {offer.line != null ? String(offer.line) : 'Line pending'}
                            </span>
                          </div>
                          <div className="price-sides">
                            <Button
                              type="button"
                              variant={selectedOffer?.offer === offer && selectedOffer.side === 'over' ? 'default' : 'outline'}
                              className="justify-between"
                              onClick={() => takePrice(() => applyLiveOfferSelection(offer, 'over'))}
                            >
                              <span>Over</span>
                              <span>{buildOddsLabel(offer.overOdds)}</span>
                            </Button>
                            <Button
                              type="button"
                              variant={selectedOffer?.offer === offer && selectedOffer.side === 'under' ? 'default' : 'outline'}
                              className="justify-between"
                              onClick={() => takePrice(() => applyLiveOfferSelection(offer, 'under'))}
                            >
                              <span>Under</span>
                              <span>{buildOddsLabel(offer.underOdds)}</span>
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {selectedMarketType === 'player-prop' && filteredOffers.length > 0 ? (
                  <div className="space-y-3">
                    <div className="prop-list-head flex items-center justify-between gap-3">
                      <p className="text-sm font-medium text-muted-foreground">Player prop offers</p>
                      {(selectedTeamId || selectedOfferParticipantId) && (
                        <Button type="button" variant="outline" size="sm" onClick={clearPlayerChoice}>All players</Button>
                      )}
                    </div>
                    <div key={watchedValues.statType} className="offer-rows space-y-2">
                      {namedOffers.length === 0 && <p role="status" className="text-sm text-muted-foreground">No player with a price matches “{playerFilter.trim()}”.</p>}
                      {namedOffers.map((offer) => {
                        const statLabel =
                          inferStatTypeFromMarketTypeId(offer.marketTypeId, offer.marketDisplayName) ??
                          watchedValues.statType ??
                          'Prop';
                        const lineLabel = offer.line != null ? String(offer.line) : 'Line pending';
                        const propPlayer = eventBrowse.participants.find((participant) => participant.participantType === 'player' && (participant.participantId === offer.participantId || participant.canonicalId === offer.participantId));
                        const participantLabel = offer.participantName ?? watchedValues.playerName ?? 'Player';
                        return (
                          <div
                            key={[
                              offer.sportsbookId ?? offer.providerKey,
                              offer.marketTypeId ?? offer.providerMarketKey,
                              offer.participantId ?? 'participant',
                              offer.line ?? 'line',
                            ].join(':')}
                            style={teamStyle(selectedSport, findPlayerSide(propPlayer?.teamId, matchupTeams)?.displayName ?? propPlayer?.teamName)}
                            className="price-row rounded-xl border border-border bg-background"
                            data-faces={showsFaces || undefined}
                          >
                            <div className="flex items-center justify-between gap-3">
                              {showsFaces && <PlayerFace src={propPlayer?.imageUrl} />}
                              <div className="row-text">
                                <p className="font-semibold text-foreground">{participantLabel}</p>
                                <p className="text-xs text-muted-foreground">
                                  {statLabel}
                                  <span className="row-book">{offer.sportsbookName
                                    ? ` · ${offer.sportsbookName}`
                                    : selectedSportsbookValue ? ` · ${watchedValues.sportsbook}` : ''}</span>
                                </p>
                                <OfferAge snapshotAt={offer.snapshotAt} />
                              </div>
                              <span className="price-number">
                                {lineLabel}
                              </span>
                            </div>
                            <div className="price-sides">
                              <Button
                                type="button"
                                variant={selectedOffer?.offer === offer && selectedOffer.side === 'over' ? 'default' : 'outline'}
                                className="justify-between"
                                onClick={() => takePrice(() => applyLiveOfferSelection(offer, 'over'))}
                              >
                                <span>Over</span>
                                <span>{buildOddsLabel(offer.overOdds)}</span>
                              </Button>
                              <Button
                                type="button"
                                variant={selectedOffer?.offer === offer && selectedOffer.side === 'under' ? 'default' : 'outline'}
                                className="justify-between"
                                onClick={() => takePrice(() => applyLiveOfferSelection(offer, 'under'))}
                              >
                                <span>Under</span>
                                <span>{buildOddsLabel(offer.underOdds)}</span>
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {selectedMarketType === 'player-prop' && filteredOffers.length > 0 && unpricedPlayers.length > 0 ? (
                  <details className="limit-field">
                    <summary>Players without a price ({unpricedPlayers.length})</summary>
                    <div className="flex flex-wrap gap-2">{unpricedPlayers.map(renderPlayerChoice)}</div>
                  </details>
                ) : null}

                {selectedMarketType ? (
                  <div className="space-y-3">
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        variant="outline"
                        disabled={isRefreshingOffers}
                        onClick={recheckOffers}
                      >
                        {isRefreshingOffers ? (
                          <span className="flex items-center gap-1.5">
                            <Spinner className="h-3 w-3" />
                            Checking…
                          </span>
                        ) : (
                          'Re-check offers'
                        )}
                      </Button>
                    </div>

                    {offerRecheckNotice ? (
                      <p role="status" className="text-sm text-muted-foreground">{offerRecheckNotice}</p>
                    ) : null}

                    {filteredOffers.length === 0 ? (
                      <div className="space-y-3 rounded-lg border border-dashed border-border px-4 py-4 text-sm text-muted-foreground">
                        <p>
                          {selectedSportsbookMissingLiveCoverage
                            ? `No live ${watchedValues.sportsbook} offers for this market right now.`
                            : 'No offers are listed for this market. Your matchup is selected; enter the line and odds below.'}
                        </p>
                        {selectedSportsbookMissingLiveCoverage && alternateLiveSportsbooks.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs text-muted-foreground">Available on:</span>
                            {alternateLiveSportsbooks.map((sportsbook) => (
                              <Button
                                key={sportsbook.id}
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  form.setValue('sportsbook', sportsbook.id, {
                                    shouldDirty: true,
                                    shouldTouch: true,
                                    shouldValidate: true,
                                  });
                                }}
                              >
                                {sportsbook.name}
                              </Button>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : isMoneylineMarketType(selectedMarketType) || isSpreadMarketType(selectedMarketType) || isTotalMarketType(selectedMarketType) || selectedMarketType === 'player-prop' ? null : (
                      <div className="max-h-[28rem] space-y-3 overflow-y-auto pr-1">
                        {filteredOffers.map((offer) => {
                          const isMoneyline = mapOfferToFormMarketType(offer) === 'moneyline';
                          const buttonSides: OfferSelectionSide[] = isMoneyline ? ['side'] : ['over', 'under'];

                          return (
                            <div
                              key={[
                                offer.sportsbookId ?? offer.providerKey,
                                offer.marketTypeId ?? offer.providerMarketKey,
                                offer.participantId ?? 'all',
                                offer.line ?? 'null',
                              ].join(':')}
                              className="rounded-lg border border-border bg-background/70 px-4 py-3"
                            >
                              <div className="flex items-start justify-between gap-3">
                                <div>
                                  <p className="font-medium text-foreground">
                                    {offer.marketDisplayName}
                                    {offer.participantName ? ` · ${offer.participantName}` : ''}
                                  </p>
                                  <p className="text-xs text-muted-foreground">
                                    {offer.sportsbookName ?? offer.providerKey}
                                    {offer.line != null ? ` · Line ${offer.line}` : ''}
                                  </p>
                                  <OfferAge snapshotAt={offer.snapshotAt} />
                                </div>
                              </div>
                              <div className="mt-3 flex flex-wrap gap-2">
                                {buttonSides.map((side) => (
                                  <OfferButton
                                    key={side}
                                    offer={offer}
                                    side={side}
                                    isSelected={selectedOffer?.offer === offer && selectedOffer.side === side}
                                    onSelect={() => takePrice(() => applyLiveOfferSelection(offer, side))}
                                  />
                                ))}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {selectedMarketType === 'player-prop' && filteredOffers.length === 0 ? (
                      <div className="space-y-4 rounded-xl border border-border bg-background px-4 py-4">
                        <div className="flex items-center justify-between gap-3">
                          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                            Player Prop Ticket
                          </p>
                          <span className="text-xs text-muted-foreground">Manual fallback</span>
                        </div>
                        <div className="grid gap-3 md:grid-cols-2">
                          <div className="rounded-xl border border-border bg-background/70 px-4 py-4">
                            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Player</p>
                            <p className="mt-1 font-semibold text-foreground">
                              {watchedValues.playerName || 'Choose player above'}
                            </p>
                            <p className="mt-1 text-xs text-muted-foreground">
                              {watchedValues.team || 'Team will lock from selection'}
                            </p>
                          </div>
                          <div className="rounded-xl border border-border bg-background/70 px-4 py-4">
                            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Stat Type</p>
                            <p className="mt-1 font-semibold text-foreground">
                              {watchedValues.statType || 'Choose stat above'}
                            </p>
                            <p className="mt-1 text-xs text-muted-foreground">
                              Matchup stays locked to the selected game
                            </p>
                          </div>
                        </div>
                        <div className="grid gap-2 sm:grid-cols-2">
                          <Button
                            type="button"
                            variant={watchedValues.direction === 'over' ? 'default' : 'outline'}
                            className="justify-between"
                            onClick={() => form.setValue('direction', 'over', {
                              shouldDirty: true,
                              shouldTouch: true,
                              shouldValidate: true,
                            })}
                          >
                            <span>Over</span>
                            <span>Select</span>
                          </Button>
                          <Button
                            type="button"
                            variant={watchedValues.direction === 'under' ? 'default' : 'outline'}
                            className="justify-between"
                            onClick={() => form.setValue('direction', 'under', {
                              shouldDirty: true,
                              shouldTouch: true,
                              shouldValidate: true,
                            })}
                          >
                            <span>Under</span>
                            <span>Select</span>
                          </Button>
                        </div>
                        <div className="grid gap-3 md:grid-cols-2">
                          <FormField
                            control={form.control}
                            name="line"
                            render={({ field }) => (
                              <FormItem>
                                <FormLabel>Line</FormLabel>
                                <FormControl>
                                  <SignedNumberInput
                                    ruler={{ kind: 'line', name: 'line' }}
                                    step="0.5"
                                    placeholder={lineInputExample(selectedSport, 'player-prop', watchedValues.statType)}
                                    name={field.name}
                                    ref={field.ref}
                                    onBlur={field.onBlur}
                                    value={field.value ?? ''}
                                    onValueChange={field.onChange}
                                  />
                                </FormControl>
                                <FormMessage />
                              </FormItem>
                            )}
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Choose a market family to browse live offers.
                  </p>
                )}
              </div>
            ) : null}
          </div>
        ) : null}
      </section>
    );
  }

  function renderBetDetailsSection() {
    if (!selectedMarketType) {
      return null;
    }

    const manualTeamField = (label: string) => (
      <FormField
        control={form.control}
        name="team"
        render={({ field }) => (
          <FormItem>
            <FormLabel>{label}</FormLabel>
            <FormControl><Input placeholder="Enter team name" {...field} /></FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    );

    const matchupTeamField = (label: string) => (
      <FormField
        control={form.control}
        name="team"
        render={({ field }) => {
          const selectTeam = (choice: MatchupTeamChoice) => {
            form.setValue('team', choice.label, { shouldDirty: true, shouldTouch: true, shouldValidate: true });
            setSelectedTeamId(choice.participantId);
            setSelectedPlayerId(null);
            setSelectedOfferParticipantId(null);
            setSelectedOffer(null);
            form.setValue('playerName', '');
            // Choosing the other side never infers a price or reverses the entered spread.
          };
          const selectedKey = manualMatchupTeamChoices.find((choice) =>
            choice.label === field.value && choice.participantId === selectedTeamId,
          )?.key ?? '';
          return (
            <FormItem>
              <FormLabel>{label}</FormLabel>
              <div role="group" aria-label={label} className="grid grid-cols-2 gap-2" data-testid="manual-matchup-team-choices">
                {manualMatchupTeamChoices.map((choice, index) => (
                  <Button key={choice.key} ref={index === 0 ? field.ref : undefined} type="button" variant={selectedKey === choice.key ? 'default' : 'outline'} aria-pressed={selectedKey === choice.key} aria-label={choice.label} style={teamStyle(selectedSport, choice.label)} className="team-choice h-auto min-h-11 whitespace-normal break-words px-3 py-3" onClick={() => selectTeam(choice)}>
                    {choice.label}
                  </Button>
                ))}
              </div>
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer py-2">Use {sideNoun} dropdown</summary>
                <FormControl>
                  <select aria-label={`${label} dropdown`} name={field.name} value={selectedKey} onBlur={field.onBlur} className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground" onChange={(event) => {
                    const choice = manualMatchupTeamChoices.find((option) => option.key === event.target.value);
                    if (choice) selectTeam(choice);
                  }}>
                    <option value="" disabled>Choose {sideNoun}</option>
                    {manualMatchupTeamChoices.map((choice) => <option key={choice.key} value={choice.key}>{choice.label}</option>)}
                  </select>
                </FormControl>
              </details>
              <FormMessage />
            </FormItem>
          );
        }}
      />
    );

    if (selectedMarketType === 'player-prop') {
      return (
        <div className="space-y-4">
          {identityMode === 'manual' ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField
                control={form.control}
                name="team"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Team</FormLabel>
                    <FormControl><Input placeholder="Enter team name" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="playerName"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Player</FormLabel>
                    <FormControl><Input placeholder="Enter player name" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          ) : (
            <>
              {manualMatchupTeamChoices.length === 2 ? matchupTeamField('Team') : (
              <ParticipantAutocompleteField
                form={form}
                name="team"
                label="Team"
                placeholder="Type a team name"
                searchType="team"
                eventId={selectedMatchupId}
                sport={selectedSport}
                datasetAvailable={referenceAvailability?.teamsAvailable ?? null}
                allowedParticipantIds={allowedMarketTeamIds}
                onSuggestionSelected={handleTeamSuggestionSelection}
                onManualChange={() => {
                  setSelectedTeamId(null);
                  setSelectedPlayerId(null);
                  setSelectedOfferParticipantId(null);
                  setSelectedOffer(null);
                  form.setValue('playerName', '', {
                    shouldDirty: true,
                    shouldTouch: true,
                    shouldValidate: true,
                  });
                }}
                disabledOverride={identityMode === 'structured-fallback' && structuredSideIds.size < 2}
              />
              )}
              <ParticipantAutocompleteField
                form={form}
                name="playerName"
                label="Player"
                placeholder="Type a player name"
                searchType="player"
                eventId={selectedMatchupId}
                teamId={mediaTeamParticipantId(selectedTeamId, selectedMatchup?.teams ?? [])}
                sport={selectedSport}
                datasetAvailable={referenceAvailability?.playersAvailable ?? null}
                allowedParticipantIds={allowedPlayerIds}
                onSuggestionSelected={handlePlayerSuggestionSelection}
                onManualChange={() => {
                  setSelectedPlayerId(null);
                  // A manual entry is a choice about one typed name; editing the name withdraws it.
                  setManualPlayerRequested(false);
                  setManualPlayerCandidates(null);
                }}
                onResolutionStateChange={setPlayerSearchResolution}
                disabledOverride={!selectedTeamId}
              />
              {identityMode === 'structured-fallback' && (manualPlayerOffered || manualPlayerRequested) ? (
                <div
                  className="rounded-lg border border-dashed border-border px-3 py-2.5 text-xs leading-relaxed text-muted-foreground space-y-2"
                  data-testid="manual-player-fallback"
                  data-manual-player-active={manualPlayerActive ? 'true' : 'false'}
                >
                  {manualPlayerActive && manualPlayerCandidates ? (
                    <div data-testid="manual-player-candidates" className="space-y-2">
                      <p className="font-semibold text-foreground">
                        {manualPlayerCandidates.length > 0
                          ? 'Is this one of these players?'
                          : 'The suggested players changed and none is similar now.'}
                      </p>
                      {manualPlayerCandidates.map((candidate) => {
                        const inMatchup = manualPlayerCandidateSide(candidate, manualPlayerCandidateSides) !== null;
                        return (
                          <Button
                            key={candidate.participantId}
                            type="button"
                            variant="outline"
                            size="sm"
                            className="mr-2"
                            data-testid="manual-player-candidate"
                            data-participant-id={candidate.participantId}
                            data-in-matchup={inMatchup ? 'true' : 'false'}
                            disabled={!inMatchup}
                            title={inMatchup ? undefined : 'On another team, not in this matchup: cannot be picked for this leg'}
                            onClick={() => selectManualPlayerCandidate(candidate)}
                          >
                            {candidate.displayName}
                            {candidate.teamName ? ` (${candidate.teamName})` : inMatchup ? '' : ' (another team, not in this matchup)'}
                          </Button>
                        );
                      })}
                      <div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          data-testid="manual-player-none-of-these"
                          disabled={isSubmitting}
                          onClick={confirmNoneOfManualPlayerCandidates}
                        >
                          {manualPlayerCandidates.length > 0
                            ? 'None of these: record as unverified player'
                            : 'Record as unverified player'}
                        </Button>
                      </div>
                      <p>An unverified player is saved without provider verification and with no CLV, as Track Only.</p>
                    </div>
                  ) : manualPlayerActive ? (
                    <>
                      <p>
                        <span className="font-semibold text-foreground">Manual entry:</span>{' '}
                        {watchedValues.playerName?.trim()} is saved as an unverified, manually entered player,
                        without provider verification and with no CLV, as Track Only.
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setManualPlayerRequested(false);
                          setManualPlayerCandidates(null);
                        }}
                      >
                        Cancel manual entry
                      </Button>
                    </>
                  ) : manualPlayerOffered ? (
                    <>
                      <p>The reference player search found no match for this name. That does not prove the player is missing from the reference data.</p>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="manual-player-enter"
                        onClick={() => {
                          setManualPlayerRequested(true);
                          form.setValue('trackOnly', true, { shouldDirty: true });
                        }}
                      >
                        Player not found: enter manually
                      </Button>
                      <p>Saved as a manual entry with an unverified identity, without provider verification. Track Only.</p>
                    </>
                  ) : (
                    <p>Waiting for the player search to finish before manual entry is available.</p>
                  )}
                </div>
              ) : null}
            </>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField
              control={form.control}
              name="eventName"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Matchup</FormLabel>
                  <FormControl>
                    {selectedMatchup || identityMode === 'structured-fallback' ? (
                      <textarea {...field} readOnly rows={4} data-testid="readable-matchup" className="readonly-matchup flex w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-sm leading-relaxed text-foreground" />
                    ) : (
                      <Input placeholder={matchupInputExample(selectedSport)} {...field} />
                    )}
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="statType"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Stat Type</FormLabel>
                  <Select
                    disabled={availablePlayerPropStatTypes.length === 0}
                    onValueChange={field.onChange}
                    value={field.value ?? ''}
                  >
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue placeholder="Select stat" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      {availablePlayerPropStatTypes.map((statType) => (
                        <SelectItem key={statType} value={statType}>
                          {statType}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <DirectionField form={form} />
            <FormField
              control={form.control}
              name="line"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Line</FormLabel>
                  <FormControl>
                    <SignedNumberInput
                      ruler={{ kind: 'line', name: 'line' }}
                      step="0.5"
                      placeholder={lineInputExample(selectedSport, 'player-prop', watchedValues.statType)}
                      name={field.name}
                      ref={field.ref}
                      onBlur={field.onBlur}
                      value={field.value ?? ''}
                      onValueChange={field.onChange}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>
        </div>
      );
    }

    if (isMoneylineMarketType(selectedMarketType)) {
      return (
        <div className="space-y-4">
          {selectedMatchup ? (
            <div className="space-y-3">
              <div className="rounded-xl border border-dashed border-border bg-background/60 px-4 py-3 text-sm text-muted-foreground">
                Matchup locked from Browse Setup: {formatMatchup(selectedMatchup)}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {matchupTeams.map((team) => {
                  const isSelected = selectedTeamId === (team.teamId ?? team.participantId);
                  const offer = moneylineOfferMap.get(team.teamId ?? '') ?? moneylineOfferMap.get(team.participantId);
                  return (
                    <button
                      key={team.participantId}
                      type="button"
                      onClick={() => applyMoneylineTeamSelection(team)}
                            aria-pressed={isSelected}
                            style={teamStyle(selectedSport, team.displayName)}
                      className={cn(
                        'team-price rounded-xl border px-4 py-4 text-left',
                        isSelected
                          ? 'border-primary bg-primary/10'
                          : 'border-border bg-background hover:border-primary/50',
                      )}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <p className="font-semibold text-foreground">{team.displayName}</p>
                          <p className="text-xs text-muted-foreground">
                            {offer?.sportsbookName ?? (selectedSportsbookValue ? watchedValues.sportsbook : 'Manual odds')}
                          </p>
                        </div>
                        <span className="price-number">
                          {buildOddsLabel(offer?.overOdds)}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <>
              <FormField
                control={form.control}
                name="eventName"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Matchup</FormLabel>
                    <FormControl>
                      <Input
                        placeholder={`Generated from away and home ${sideNoun}s`}
                        readOnly={identityMode === 'structured-fallback'}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              {searchesSides && manualMatchupTeamChoices.length === 2 ? matchupTeamField(`${sideTitle} to Win`) : searchesSides && identityMode !== 'manual' ? (
                <ParticipantAutocompleteField
                  form={form}
                  name="team"
                  label={`${sideTitle} to Win`}
                  placeholder={`Type a ${sideNoun} name`}
                  searchType={sideType}
                  eventId={selectedMatchupId}
                  sport={selectedSport}
                  datasetAvailable={sidesAvailable}
                  allowedParticipantIds={allowedMarketTeamIds}
                  onSuggestionSelected={handleTeamSuggestionSelection}
                  onManualChange={() => setSelectedTeamId(null)}
                  disabledOverride={identityMode === 'structured-fallback' && structuredSideIds.size < 2}
                />
              ) : (
                <FormField
                  control={form.control}
                  name="team"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{isTeamSport ? 'Team to Win' : onePersonSides ? 'Fighter to Win' : 'Competitor'}</FormLabel>
                      <FormControl>
                        <Input placeholder={`Enter ${onePersonSides ? 'fighter' : 'competitor'} name`} {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              )}
            </>
          )}
        </div>
      );
    }

    if (isSpreadMarketType(selectedMarketType)) {
      return (
        <div className="space-y-4">
          {selectedMatchup ? (
            <>
              <div className="space-y-3">
                <div className="rounded-xl border border-dashed border-border bg-background/60 px-4 py-3 text-sm text-muted-foreground">
                  Matchup locked from Browse Setup: {formatMatchup(selectedMatchup)}
                </div>
                {matchupTeams.length > 0 ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {matchupTeams.map((team) => {
                      const teamKey = team.teamId ?? team.participantId;
                      const isSelected = selectedTeamId === teamKey;
                      const selectedLineLabel =
                        isSelected && typeof watchedValues.line === 'number'
                          ? formatLineLabel(watchedValues.line) ?? `${watchedValues.line}`
                          : null;
                      return (
                        <button
                          key={team.participantId}
                          type="button"
                          onClick={() => {
                            form.setValue('team', team.displayName, {
                              shouldDirty: true,
                              shouldTouch: true,
                              shouldValidate: true,
                            });
                            setSelectedTeamId(teamKey);
                          }}
                          className={cn(
                            'team-price rounded-xl border px-4 py-4 text-left',
                            isSelected
                              ? 'border-primary bg-primary/10'
                              : 'border-border bg-background hover:border-primary/50',
                          )}
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <p className="font-semibold text-foreground">{team.displayName}</p>
                              <p className="text-xs text-muted-foreground">
                                {selectedSportsbookValue ? watchedValues.sportsbook : `Manual ${(selectedMarketLabel ?? 'spread').toLowerCase()} entry`}
                              </p>
                            </div>
                            <span
                              className={cn(
                                'rounded-full border px-2.5 py-1 text-xs font-semibold',
                                isSelected
                                  ? 'border-primary/40 bg-primary/10 text-primary'
                                  : 'border-border text-muted-foreground',
                              )}
                            >
                              {selectedLineLabel ?? 'Enter line'}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <ParticipantAutocompleteField
                    form={form}
                    name="team"
                    label="Team"
                    placeholder="Type a team name"
                    searchType="team"
                    eventId={selectedMatchupId}
                    sport={selectedSport}
                    allowedParticipantIds={allowedMarketTeamIds}
                    onSuggestionSelected={handleTeamSuggestionSelection}
                    onManualChange={() => setSelectedTeamId(null)}
                  />
                )}
              </div>
              <div className="rounded-xl border border-border bg-background/60 px-4 py-4">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold text-foreground">
                      {selectedTeamId
                        ? `${matchupTeams.find((team) => (team.teamId ?? team.participantId) === selectedTeamId)?.displayName ?? 'Selected team'} ${(selectedMarketLabel ?? 'Spread').toLowerCase()}`
                        : `${selectedMarketLabel ?? 'Spread'} ticket`}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Pick a side above, then enter the line to finish the ticket.
                    </p>
                  </div>
                  <span className="rounded-full border border-border px-2.5 py-1 text-xs font-semibold text-muted-foreground">
                    {selectedSportsbookValue ? watchedValues.sportsbook : 'Manual'}
                  </span>
                </div>
                <div className="mt-4">
                  <FormField
                    control={form.control}
                    name="line"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>{selectedMarketLabel ?? 'Spread'}</FormLabel>
                        <FormControl>
                          <SignedNumberInput
                            ruler={{ kind: 'spread', name: 'line' }}
                            step="0.5"
                            placeholder="e.g. -3.5"
                            name={field.name}
                            ref={field.ref}
                            onBlur={field.onBlur}
                            value={
                              typeof field.value === 'number' && field.value > 0
                                ? `+${field.value}`
                                : (field.value ?? '')
                            }
                            onValueChange={field.onChange}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>
              </div>
            </>
          ) : (
            <>
              <FormField
                control={form.control}
                name="eventName"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Matchup</FormLabel>
                    <FormControl>
                      <Input
                        placeholder="Generated from away and home teams"
                        readOnly={identityMode === 'structured-fallback'}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="grid grid-cols-2 gap-3">
                {manualMatchupTeamChoices.length === 2 ? matchupTeamField('Team') : identityMode === 'manual' ? manualTeamField('Team') : (
                  <ParticipantAutocompleteField
                    form={form}
                    name="team"
                    label="Team"
                    placeholder="Type a team name"
                    searchType="team"
                    eventId={selectedMatchupId}
                    sport={selectedSport}
                    allowedParticipantIds={allowedMarketTeamIds}
                    onSuggestionSelected={handleTeamSuggestionSelection}
                    onManualChange={() => setSelectedTeamId(null)}
                    disabledOverride={structuredSideIds.size < 2}
                  />
                )}
                <FormField
                  control={form.control}
                  name="line"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{selectedMarketLabel ?? 'Spread'}</FormLabel>
                      <FormControl>
                        <SignedNumberInput
                          ruler={{ kind: 'spread', name: 'line' }}
                          step="0.5"
                          placeholder="e.g. -3.5"
                          name={field.name}
                          ref={field.ref}
                          onBlur={field.onBlur}
                          value={field.value ?? ''}
                          onValueChange={field.onChange}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
            </>
          )}
        </div>
      );
    }

    if (isTotalMarketType(selectedMarketType)) {
      return (
        <div className="space-y-4">
          {selectedMatchup ? (
            <>
              <div className="space-y-3">
                <div className="rounded-xl border border-dashed border-border bg-background/60 px-4 py-3 text-sm text-muted-foreground">
                  Matchup locked from Browse Setup: {formatMatchup(selectedMatchup)}
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {(['over', 'under'] as const).map((direction) => {
                    const isSelected = watchedValues.direction === direction;
                    const selectedLineLabel =
                      isSelected && typeof watchedValues.line === 'number'
                        ? formatLineLabel(watchedValues.line) ?? `${watchedValues.line}`
                        : null;
                    return (
                      <button
                        key={direction}
                        type="button"
                        onClick={() => {
                          form.setValue('direction', direction, {
                            shouldDirty: true,
                            shouldTouch: true,
                            shouldValidate: true,
                          });
                        }}
                        className={cn(
                          'team-price rounded-xl border px-4 py-4 text-left',
                          isSelected
                            ? 'border-primary bg-primary/10'
                            : 'border-border bg-background hover:border-primary/50',
                        )}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <p className="font-semibold text-foreground">
                              {direction === 'over' ? 'Over' : 'Under'}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {selectedSportsbookValue ? watchedValues.sportsbook : `Manual ${(selectedMarketLabel ?? 'total').toLowerCase()} entry`}
                            </p>
                          </div>
                          <span
                            className={cn(
                              'rounded-full border px-2.5 py-1 text-xs font-semibold',
                              isSelected
                                ? 'border-primary/40 bg-primary/10 text-primary'
                                : 'border-border text-muted-foreground',
                            )}
                          >
                            {selectedLineLabel ?? 'Enter total'}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="rounded-xl border border-border bg-background/60 px-4 py-4">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold text-foreground">
                      {watchedValues.direction
                        ? `${watchedValues.direction === 'over' ? 'Over' : 'Under'} total`
                        : `${selectedMarketLabel ?? 'Game total'} ticket`}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Pick a side above, then enter the line to finish the ticket.
                    </p>
                  </div>
                  <span className="rounded-full border border-border px-2.5 py-1 text-xs font-semibold text-muted-foreground">
                    {selectedSportsbookValue ? watchedValues.sportsbook : 'Manual'}
                  </span>
                </div>
                <div className="mt-4">
                  <FormField
                    control={form.control}
                    name="line"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>{selectedMarketLabel ?? 'Total'}</FormLabel>
                        <FormControl>
                          <SignedNumberInput
                            ruler={{ kind: 'line', name: 'line' }}
                            step="0.5"
                            placeholder={lineInputExample(selectedSport, 'total')}
                            name={field.name}
                            ref={field.ref}
                            onBlur={field.onBlur}
                            value={field.value ?? ''}
                            onValueChange={field.onChange}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>
              </div>
            </>
          ) : (
            <>
              <FormField
                control={form.control}
                name="eventName"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Matchup</FormLabel>
                    <FormControl>
                      <Input
                        placeholder="Generated from away and home teams"
                        readOnly={identityMode === 'structured-fallback'}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="grid grid-cols-2 gap-3">
                <DirectionField form={form} />
                <FormField
                  control={form.control}
                  name="line"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{selectedMarketLabel ?? 'Total'}</FormLabel>
                      <FormControl>
                        <SignedNumberInput
                          ruler={{ kind: 'line', name: 'line' }}
                          step="0.5"
                          placeholder={lineInputExample(selectedSport, 'total')}
                          name={field.name}
                          ref={field.ref}
                          onBlur={field.onBlur}
                          value={field.value ?? ''}
                          onValueChange={field.onChange}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
            </>
          )}
        </div>
      );
    }

    if (selectedMarketType === 'team-total') {
      return (
        <div className="space-y-4">
          {selectedMatchup ? (
            <>
              <div className="space-y-3">
                <div className="rounded-xl border border-dashed border-border bg-background/60 px-4 py-3 text-sm text-muted-foreground">
                  Matchup locked from Browse Setup: {formatMatchup(selectedMatchup)}
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {matchupTeams.map((team) => {
                    const teamKey = team.teamId ?? team.participantId;
                    const isSelected = selectedTeamId === teamKey;
                    return (
                      <button
                        key={team.participantId}
                        type="button"
                        onClick={() => {
                          form.setValue('team', team.displayName, {
                            shouldDirty: true,
                            shouldTouch: true,
                            shouldValidate: true,
                          });
                          setSelectedTeamId(teamKey);
                        }}
                        className={cn(
                          'team-price rounded-xl border px-4 py-4 text-left',
                          isSelected
                            ? 'border-primary bg-primary/10'
                            : 'border-border bg-background hover:border-primary/50',
                        )}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <p className="font-semibold text-foreground">{team.displayName}</p>
                            <p className="text-xs text-muted-foreground">
                              {selectedSportsbookValue ? watchedValues.sportsbook : 'Manual team total entry'}
                            </p>
                          </div>
                          <span
                            className={cn(
                              'rounded-full border px-2.5 py-1 text-xs font-semibold',
                              isSelected
                                ? 'border-primary/40 bg-primary/10 text-primary'
                                : 'border-border text-muted-foreground',
                            )}
                          >
                            {isSelected ? 'Selected' : 'Pick team'}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {(['over', 'under'] as const).map((direction) => {
                  const isSelected = watchedValues.direction === direction;
                  const selectedLineLabel =
                    isSelected && typeof watchedValues.line === 'number'
                      ? formatLineLabel(watchedValues.line) ?? `${watchedValues.line}`
                      : null;
                  return (
                    <button
                      key={direction}
                      type="button"
                      onClick={() => {
                        form.setValue('direction', direction, {
                          shouldDirty: true,
                          shouldTouch: true,
                          shouldValidate: true,
                        });
                      }}
                      className={cn(
                        'team-price rounded-xl border px-4 py-4 text-left',
                        isSelected
                          ? 'border-primary bg-primary/10'
                          : 'border-border bg-background hover:border-primary/50',
                      )}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <p className="font-semibold text-foreground">
                            {direction === 'over' ? 'Over' : 'Under'}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {selectedSportsbookValue ? watchedValues.sportsbook : 'Manual team total entry'}
                          </p>
                        </div>
                        <span
                          className={cn(
                            'rounded-full border px-2.5 py-1 text-xs font-semibold',
                            isSelected
                              ? 'border-primary/40 bg-primary/10 text-primary'
                              : 'border-border text-muted-foreground',
                          )}
                        >
                          {selectedLineLabel ?? 'Enter total'}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
              <div className="rounded-xl border border-border bg-background/60 px-4 py-4">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold text-foreground">
                      {selectedTeamId
                        ? `${matchupTeams.find((team) => (team.teamId ?? team.participantId) === selectedTeamId)?.displayName ?? 'Selected team'} total`
                        : 'Team total ticket'}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Choose the team and side above, then enter the team total line to finish the ticket.
                    </p>
                  </div>
                  <span className="rounded-full border border-border px-2.5 py-1 text-xs font-semibold text-muted-foreground">
                    {selectedSportsbookValue ? watchedValues.sportsbook : 'Manual'}
                  </span>
                </div>
                <div className="mt-4">
                  <FormField
                    control={form.control}
                    name="line"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Team Total</FormLabel>
                        <FormControl>
                          <SignedNumberInput
                            ruler={{ kind: 'line', name: 'line' }}
                            step="0.5"
                            placeholder={lineInputExample(selectedSport, 'team-total')}
                            name={field.name}
                            ref={field.ref}
                            onBlur={field.onBlur}
                            value={field.value ?? ''}
                            onValueChange={field.onChange}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>
              </div>
            </>
          ) : (
            <>
              <FormField
                control={form.control}
                name="eventName"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Matchup</FormLabel>
                    <FormControl>
                      <Input
                        placeholder="Generated from away and home teams"
                        readOnly={identityMode === 'structured-fallback'}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="grid grid-cols-2 gap-3">
                {identityMode === 'manual' ? manualTeamField('Team') : (
                  <ParticipantAutocompleteField
                    form={form}
                    name="team"
                    label="Team"
                    placeholder="Type a team name"
                    searchType="team"
                    eventId={selectedMatchupId}
                    sport={selectedSport}
                    allowedParticipantIds={allowedMarketTeamIds}
                    onSuggestionSelected={handleTeamSuggestionSelection}
                    onManualChange={() => setSelectedTeamId(null)}
                    disabledOverride={structuredSideIds.size < 2}
                  />
                )}
                <DirectionField form={form} />
              </div>
              <FormField
                control={form.control}
                name="line"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Team Total</FormLabel>
                    <FormControl>
                      <SignedNumberInput
                        ruler={{ kind: 'line', name: 'line' }}
                        step="0.5"
                        placeholder={lineInputExample(selectedSport, 'team-total')}
                        name={field.name}
                        ref={field.ref}
                        onBlur={field.onBlur}
                        value={field.value ?? ''}
                        onValueChange={field.onChange}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </>
          )}
        </div>
      );
    }

    return null;
  }

  const selectionReady = selectionIssues(watchedValues).length === 0;
  // The form keeps the leg that was just added, so only a different selection is a new leg.
  const newLeg = slipLegs.length > 0 && selectionReady &&
    !slipLegs.some((leg) => isSameBet(leg, watchedValues) && (legStarts[leg.id] ?? null) === gameStart);
  const reviewingParlay = slipLegs.length > 1 && !newLeg;
  const shownOffers = filteredOffers.length > 0;
  return (
    <main id="main-content" data-step={step} data-entry={browseMode} data-parlay={reviewingParlay || undefined} data-new-leg={newLeg || undefined} className="smart-form-shell min-h-screen px-4 pb-40 sm:px-6 lg:px-8 lg:pb-12">
      {/* The room takes the colour of the team, or of both teams until there is one. */}
      {selectedSport && (selectedMatchup || watchedValues.team) && (
        <div
          key={`${selectedMatchupId}:${teamColor(selectedSport, watchedValues.team) ?? ''}`}
          aria-hidden="true"
          className="team-glow"
          style={{ ...(selectedMatchup ? gameColors(selectedMatchup, selectedSport) : {}), ...teamStyle(selectedSport, watchedValues.team) }}
        />
      )}
      <header className="smart-form-brand mx-auto flex max-w-7xl items-center justify-between gap-4">
        <BrandLogo />
        <h1 className="workspace-title">New pick</h1>
      </header>
      {step !== 'game' && (
        <nav className="step-bar lg:hidden" aria-label="Pick steps">
          <button type="button" onClick={goBack}>
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M12.5 4 6.5 10l6 6" /></svg>
            {step === 'pick' ? 'Change game' : reviewingParlay ? 'Add a leg' : 'Change pick'}
          </button>
          <p role="status">{step === 'pick' ? 'Choose a price' : reviewingParlay ? 'Your parlay' : newLeg ? `Leg ${slipLegs.length + 1}` : 'Your ticket'}</p>
          {step === 'pick' && browseMode === 'live-offer' && (
            <button type="button" aria-expanded={setupOpen} aria-label={`Sportsbook: ${selectedCatalogSportsbook?.name ?? (watchedValues.sportsbook || 'any')}. Change`} onClick={() => setSetupOpen((open) => !open)}>
              {selectedCatalogSportsbook?.name ?? (watchedValues.sportsbook || 'Any book')}
            </button>
          )}
        </nav>
      )}
      {missingQaIdentity && (
        <div role="note" data-testid="missing-qa-identity" className="qa-preview-note mx-auto max-w-7xl rounded-xl border border-border px-4 py-3 text-sm">
          <p className="font-semibold">Preview workspace</p>
          <p className="mt-1 text-muted-foreground">You can explore the form. Saving is disabled until an explicit test identity is available. This preview does not verify real sign-in.</p>
        </div>
      )}
      <div className="workspace-layout mx-auto flex w-full max-w-7xl flex-col gap-8 lg:flex-row">
        <div className="entry-column w-full space-y-6">
          <Form {...form}>
            <form
              className="space-y-6"
              onSubmit={form.handleSubmit((values) => sendPick(values), onInvalid)}
              // A short tick under the finger when a choice lands. Phones without it ignore this.
              onClickCapture={(event) => {
                tappedRef.current = (event.target as Element).closest('button');
                if ((event.target as Element).closest('[aria-pressed], .price-sides, .game-row')) navigator.vibrate?.(8);
              }}
            >
              <section id="pick-setup" className="setup-section space-y-4 rounded-2xl border border-border bg-card p-5 shadow-sm">
                <h2 className="sr-only">Game setup</h2>
                  <FormField
                    control={form.control}
                    name="sport"
                    render={({ field }) => (
                      <FormItem className="sport-field">
                        <FormLabel>Sport</FormLabel>
                        <FormControl>
                          <div data-testid="smart-form-sport-select" className="sport-grid">
                            {catalog.sports.map((sport: SportDefinition) => {
                              const isSelected = field.value === sport.id;
                              return (
                                <button
                                  key={sport.id}
                                  type="button"
                                  className={cn(
                                    'rounded-xl border px-3 py-3 text-left text-sm font-medium transition-colors',
                                    isSelected
                                      ? 'border-primary bg-primary text-primary-foreground shadow-sm'
                                      : 'border-border bg-background text-foreground hover:border-foreground/30 hover:bg-muted',
                                  )}
                                  aria-pressed={isSelected}
                                  onClick={() => { field.onChange(sport.id); remember(LAST_SPORT_KEY, sport.id); }}
                                >
                                  {sport.name}
                                </button>
                              );
                            })}
                          </div>
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                <button
                  type="button"
                  className="setup-summary lg:hidden"
                  aria-expanded={setupOpen}
                  onClick={() => setSetupOpen((open) => !open)}
                >
                  <span>{[watchedValues.gameDate === easternDateIso(new Date()) ? 'Today' : watchedValues.gameDate, selectedCatalogSportsbook?.name ?? watchedValues.sportsbook, browseMode === 'manual' && 'By hand'].filter(Boolean).join(' · ')}</span>
                  <span>{setupOpen ? 'Done' : 'Change'}</span>
                </button>
                <div className={cn('setup-body', !setupOpen && 'setup-collapsed')}>
                <div className="entry-mode" role="group" aria-label="How to enter the game">
                  {([['live-offer', 'Browse offers'], ['manual', 'Manual entry']] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={browseMode === mode}
                      onClick={() => {
                        setBrowseMode(mode);
                        remember(ENTRY_MODE_KEY, mode);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="setup-fields grid">
                  <FormField
                    control={form.control}
                    name="gameDate"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Date</FormLabel>
                        <div className="date-row">
                          {([['Today', 0], ['Tomorrow', 1]] as const).map(([label, days]) => {
                            const date = shiftDate(easternDateIso(new Date()), days);
                            return (
                              <button key={label} type="button" className="choice" aria-pressed={field.value === date} onClick={() => field.onChange(date)}>
                                {label}
                              </button>
                            );
                          })}
                          <FormControl>
                            <Input type="date" {...field} value={field.value ?? easternDateIso(new Date())} />
                          </FormControl>
                        </div>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <SportsbookPillField form={form} sportsbooks={catalog.sportsbooks} />
                </div>
                </div>
              </section>

              {renderLiveOfferSection()}

              {selectedSport && shouldRenderPickDetailsSection ? (
                <section id="pick-selection" ref={marketSectionRef} className="selection-section space-y-5 rounded-2xl border border-border bg-card p-5 shadow-sm">
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <h2 className="text-lg font-semibold text-foreground">
                      {selectedMatchup ? 'Market and selection' : searchesSides ? 'Matchup and selection' : 'Event and selection'}
                    </h2>
                    <span className="text-xs text-muted-foreground">
                      {shouldShowManualFallback ? 'Manual entry' : 'Selected offer'}
                    </span>
                  </div>
                </div>

                {selectedMatchup && shouldShowManualFallback ? (
                  <div className="rounded-xl border border-dashed border-border bg-background/60 px-4 py-3 text-sm text-muted-foreground">
                    Your selected matchup is kept. Enter the line and odds from your sportsbook to complete the pick.
                  </div>
                ) : null}

                {!selectedMatchup ? (
                  <div data-testid="canonical-matchup-builder" className="space-y-4 rounded-xl border border-border bg-background/60 p-4">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                      <div>
                        <p className="text-sm font-semibold text-foreground">
                          {!searchesSides
                            ? 'Event details'
                            : identityMode === 'manual'
                              ? `Manual ${sideNoun} entry`
                              : `Build matchup from ${sideNoun}s`}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {!searchesSides
                            ? `Enter the ${selectedSport} event and competitors exactly as shown at your sportsbook.`
                            : identityMode === 'manual'
                            ? `Unresolved ${sideNoun} identities — saved as manual entries without canonical IDs. Check both names before submitting.`
                            : `Search and select each ${sideNoun}.`}
                        </p>
                      </div>
                      {searchesSides && identityMode === 'manual' ? (
                        <Button type="button" variant="outline" onClick={retryStructuredIdentitySearch}>
                          Retry {sideNoun} search
                        </Button>
                      ) : null}
                      {searchesSides && canUseManualIdentity ? (
                        <Button
                          data-testid="coverage-gap-manual-entry"
                          type="button"
                          variant="outline"
                          onClick={enterManualIdentityMode}
                        >
                          No {sideNoun}s found? Enter both manually
                        </Button>
                      ) : null}
                    </div>

                    {isTeamSport && referenceAvailabilityError ? (
                      <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                        {referenceAvailabilityError} Search requests will still be attempted.
                      </div>
                    ) : null}
                    {isTeamSport && referenceAvailability?.teamsAvailable === false ? (
                      <div data-testid="canonical-team-data-unavailable" className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-sm text-foreground">
                        The {selectedSport} team list is not available here yet. You can enter both teams manually below.
                      </div>
                    ) : null}

                    {onePersonSides && identityMode === 'structured-fallback' && onlyOneSideFound ? (
                      <div role="status" data-testid="one-fighter-missing" className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-sm text-foreground">
                        Only one of these fighters is in our list, so this fight cannot be saved yet. Check the spelling of the other name.
                      </div>
                    ) : null}
                    {searchesSides && identityMode === 'structured-fallback' ? (
                      <div className="grid gap-4 sm:grid-cols-2">
                        <ParticipantAutocompleteField
                          form={form}
                          name="awayParticipantName"
                          label={`Away ${sideTitle}`}
                          placeholder={`Search ${selectedSport} ${sideNoun}s`}
                          searchType={sideType}
                          sport={selectedSport ?? ''}
                          datasetAvailable={sidesAvailable}
                          onSuggestionSelected={(suggestion) => applyStructuredSideSelection('away', suggestion)}
                          onManualChange={() => handleStructuredSideChange('away')}
                          onResolutionStateChange={setAwaySearchResolution}
                        />
                        <ParticipantAutocompleteField
                          form={form}
                          name="homeParticipantName"
                          label={`Home ${sideTitle}`}
                          placeholder={`Search ${selectedSport} ${sideNoun}s`}
                          searchType={sideType}
                          sport={selectedSport ?? ''}
                          datasetAvailable={sidesAvailable}
                          onSuggestionSelected={(suggestion) => applyStructuredSideSelection('home', suggestion)}
                          onManualChange={() => handleStructuredSideChange('home')}
                          onResolutionStateChange={setHomeSearchResolution}
                        />
                        {watchedValues.eventName ? (
                          <div className="sm:col-span-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2">
                            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Derived matchup</p>
                            <p className="font-medium text-foreground">{watchedValues.eventName}</p>
                          </div>
                        ) : null}
                      </div>
                    ) : searchesSides ? (
                      <div className="grid gap-4 sm:grid-cols-2">
                        <FormField
                          control={form.control}
                          name="awayParticipantName"
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel>Away {sideTitle}</FormLabel>
                              <FormControl>
                                <Input
                                  placeholder={`Enter away ${sideNoun} name`}
                                  {...field}
                                  onChange={(event) => {
                                    field.onChange(event.target.value);
                                    handleManualSideChange('away', event.target.value);
                                  }}
                                />
                              </FormControl>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                        <FormField
                          control={form.control}
                          name="homeParticipantName"
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel>Home {sideTitle}</FormLabel>
                              <FormControl>
                                <Input
                                  placeholder={`Enter home ${sideNoun} name`}
                                  {...field}
                                  onChange={(event) => {
                                    field.onChange(event.target.value);
                                    handleManualSideChange('home', event.target.value);
                                  }}
                                />
                              </FormControl>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                        {watchedValues.eventName ? (
                          <div className="sm:col-span-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2">
                            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Derived matchup</p>
                            <p className="font-medium text-foreground">{watchedValues.eventName}</p>
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <div className="rounded-lg border border-dashed border-border px-3 py-2 text-sm text-muted-foreground">
                        Choose the market below, then enter the event and competitor in the market-specific fields. No home/away role is inferred.
                      </div>
                    )}
                  </div>
                ) : null}

                {!hasSelectedBrowseMatchup ? (
                  <div data-testid="smart-form-market-select" className="space-y-3">
                    <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Market
                    </p>
                    <MarketTypeGrid
                      availableTypes={selectedMatchup && availableOfferFamilies.length > 0 ? availableOfferFamilies : availableMarketTypes}
                      selected={selectedMarketType}
                      sportId={selectedSport ?? undefined}
                      onSelect={(type) => form.setValue('marketType', type, {
                        shouldDirty: true,
                        shouldTouch: true,
                        shouldValidate: true,
                      })}
                    />
                  </div>
                ) : null}

                {renderBetDetailsSection()}
                </section>
              ) : null}

              {browseMode === 'manual' && step === 'game' && selectedSport && (
                <button type="button" className="by-hand lg:hidden" onClick={() => { setBrowseMode('live-offer'); window.scrollTo({ top: 0 }); }}>
                  Back to the listed games
                </button>
              )}

              {startedNotice && (
                <p role="status" data-testid="started-notice" className="started-notice">
                  <strong>Already started.</strong> {startedNotice} Check that you can still get this price.
                </p>
              )}

              {selectedSport && <section id="pick-review" className="review-section space-y-4 rounded-2xl border border-border bg-card p-5 shadow-sm">
                <h2 className="sr-only">Price, stake and conviction</h2>
                <div className="leg-terms grid gap-4 md:grid-cols-2">
                  <FormField
                    control={form.control}
                    name="odds"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Odds</FormLabel>
                        <FormControl>
                          <SignedNumberInput
                            ruler={{ kind: 'odds', name: 'odds' }}
                            integerOnly
                            placeholder="e.g. -110"
                            name={field.name}
                            ref={field.ref}
                            onBlur={field.onBlur}
                            value={
                              typeof field.value === 'number' && field.value > 0
                                ? `+${field.value}`
                                : (field.value ?? '')
                            }
                            onValueChange={field.onChange}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  {selectedMarketType ? (
                    <details className="limit-field md:col-span-2" open={Boolean(form.formState.errors.goodDownToLine || form.formState.errors.goodDownToOdds) || undefined}>
                      <summary>Good down to (optional)</summary>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {getMarketTypeFamily(selectedMarketType) === 'moneyline'
                          ? 'The worst odds you would still take.'
                          : 'The worst number you would still take. If you fill in only one box, the other comes from your pick.'}
                      </p>
                      <div className="grid gap-4 sm:grid-cols-2">
                        {getMarketTypeFamily(selectedMarketType) !== 'moneyline' ? (
                          <FormField
                            control={form.control}
                            name="goodDownToLine"
                            render={({ field }) => (
                              <FormItem>
                                <FormLabel>Worst number</FormLabel>
                                <FormControl>
                                  <SignedNumberInput
                                    ruler={{ kind: getMarketTypeFamily(selectedMarketType) === 'spread' ? 'spread' : 'line', name: 'worst number', from: Number(watchedValues.line) || undefined }}
                                    placeholder={lineInputExample(selectedSport, getMarketTypeFamily(selectedMarketType), watchedValues.statType)}
                                    name={field.name}
                                    ref={field.ref}
                                    onBlur={field.onBlur}
                                    value={field.value ?? ''}
                                    onValueChange={field.onChange}
                                  />
                                </FormControl>
                                <FormMessage />
                              </FormItem>
                            )}
                          />
                        ) : null}
                        <FormField
                          control={form.control}
                          name="goodDownToOdds"
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel>Worst price</FormLabel>
                              <FormControl>
                                <SignedNumberInput
                                  ruler={{ kind: 'odds', name: 'worst price', from: Number(watchedValues.odds) || undefined }}
                                  integerOnly
                                  placeholder="e.g. -120"
                                  name={field.name}
                                  ref={field.ref}
                                  onBlur={field.onBlur}
                                  value={typeof field.value === 'number' && field.value > 0 ? `+${field.value}` : (field.value ?? '')}
                                  onValueChange={field.onChange}
                                />
                              </FormControl>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                      </div>
                    </details>
                  ) : null}
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  <FormField
                    control={form.control}
                    name="units"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Units</FormLabel>
                        <div className="units-field">
                          <div className="units-step">
                            <button
                              type="button"
                              aria-label="Decrease units"
                              onClick={() => field.onChange(clampUnits(((field.value as number | undefined) ?? 1) - UNITS_STEP))}
                              className="choice"
                            >
                              −
                            </button>
                            <span className="units-value" aria-live="polite">
                              <span key={String(field.value)}>{field.value ?? 1}u</span>
                            </span>
                            <button
                              type="button"
                              aria-label="Increase units"
                              onClick={() => field.onChange(clampUnits(((field.value as number | undefined) ?? 1) + UNITS_STEP))}
                              className="choice"
                            >
                              +
                            </button>
                          </div>
                          <div className="choice-row">
                            <Plate on={field.value} />
                            {UNITS_PRESETS.map((v) => (
                              <button
                                key={v}
                                type="button"
                                onClick={() => field.onChange(v)}
                                className="choice"
                                aria-pressed={field.value === v}
                              >
                                {v}u
                              </button>
                            ))}
                          </div>
                        </div>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={form.control}
                    name="capperConviction"
                    render={({ field }) => (
                      <FormItem className="leg-terms">
                        <FormLabel>Conviction</FormLabel>
                        <div role="group" aria-label="Conviction" className="choice-row conviction">
                          {CONVICTION_PRESETS.map((v) => (
                            <button
                              key={v}
                              type="button"
                              onClick={() => field.onChange(v)}
                              className="choice"
                              aria-pressed={field.value === v}
                            >
                              {v}
                            </button>
                          ))}
                        </div>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={form.control}
                    name="trackOnly"
                    render={({ field }) => (
                      <FormItem className="md:col-span-2">
                        <fieldset className="mode-field">
                          <legend>Official or Track Only</legend>
                          <div className="mode-options">
                            {([
                              { value: false, name: 'Official pick', detail: 'Posts to members' },
                              { value: true, name: 'Track Only', detail: 'Your record only, never posted' },
                            ] as const).map((option) => {
                              const closed = option.value === false && closedSport !== null;
                              return (
                                <label key={option.name} data-mode={option.value ? 'track-only' : 'official'} data-closed={closed || undefined}>
                                  <input
                                    type="radio"
                                    name={field.name}
                                    value={option.value ? 'track-only' : 'delivery-eligible'}
                                    checked={field.value === option.value}
                                    disabled={closed}
                                    onChange={() => { field.onChange(option.value); form.clearErrors('trackOnly'); }}
                                    onBlur={field.onBlur}
                                    ref={option.value ? field.ref : undefined}
                                  />
                                  <span><strong>{option.name}</strong><small>{closed ? `Not open for ${closedSport} yet` : option.detail}</small></span>
                                </label>
                              );
                            })}
                          </div>
                        </fieldset>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <details
                    className="limit-field breakdown-field md:col-span-2"
                    open={Boolean(form.formState.errors.breakdownWhy || form.formState.errors.breakdownRisk) || undefined}
                  >
                    <summary>Breakdown (optional)</summary>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {watchedValues.trackOnly ? 'Saved with your pick. Track Only is never posted.'
                        : `Members read this under the pick card.${watchedValues.units >= BEST_BET_UNITS ? ` At ${BEST_BET_UNITS}u and up it is posted as a Best Bet.` : ''}`}
                    </p>
                    <FormField
                      control={form.control}
                      name="breakdownWhy"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Why we like it</FormLabel>
                          <FormControl>
                            <textarea {...field} value={field.value ?? ''} rows={4} maxLength={BREAKDOWN_WHY_MAX} placeholder="Two or three sentences in your own words" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="breakdownRisk"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>What would change your mind (optional)</FormLabel>
                          <FormControl>
                            <textarea {...field} value={field.value ?? ''} rows={2} maxLength={BREAKDOWN_RISK_MAX} placeholder="e.g. He is ruled out, or the line passes 29.5" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </details>

                  {effectiveCapper && (
                    <div className="flex items-center justify-between rounded-lg border border-border bg-card px-4 py-3">
                      <div>
                        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Capper</p>
                        <p className="text-sm font-medium text-foreground">{effectiveCapper.displayName}</p>
                        {effectiveCapper.capperId !== effectiveCapper.displayName && <p className="text-xs text-muted-foreground">{effectiveCapper.capperId}</p>}
                      </div>
                      <button
                        type="button"
                        className="text-xs text-muted-foreground hover:text-foreground transition-colors"
                        onClick={() => {
                          clearStoredToken();
                          window.location.href = '/api/auth/signout';
                        }}
                      >
                        Sign out
                      </button>
                    </div>
                  )}
                </div>

                <div className="add-leg">
                  <Button
                    type="button"
                    variant="outline"
                    data-testid="add-leg-button"
                    onClick={handleAddLeg}
                  >
                    Add leg to slip
                  </Button>
                  <p className="text-xs text-muted-foreground">Building a parlay? Add each leg, then send once.</p>
                </div>
              </section>}
            </form>
          </Form>
        </div>

        <aside className="slip-column w-full lg:max-w-sm" aria-label="Pick review">
          <BetSlipPanel
            artwork={identityMode === 'manual' ? undefined : {
              sport: selectedSport,
              playerParticipantId: selectedMarketType === 'player-prop'
                ? slipPlayer?.participantId ?? selectedPlayerId
                : null,
              teamParticipantId: selectedTeamId
                ? mediaTeamParticipantId(selectedTeamId, matchupTeams)
                : selectedMarketType === 'player-prop'
                  ? slipPlayerTeam?.participantId ?? null
                  : matchupAwayTeam?.participantId ?? awayParticipantId,
              secondaryTeamParticipantId: !selectedTeamId && selectedMarketType !== 'player-prop'
                ? matchupHomeTeam?.participantId ?? homeParticipantId : null,
              playerImage: slipPlayer?.imageUrl,
              teamImage: (selectedTeamId ? findPlayerSide(selectedTeamId, matchupTeams)
                : selectedMarketType === 'player-prop' ? slipPlayerTeam : matchupAwayTeam)?.imageUrl,
              secondaryTeamImage: matchupHomeTeam?.imageUrl,
              playerName: watchedValues.playerName,
              teamName: selectedTeamId
                ? matchupTeams.find(team => team.participantId === selectedTeamId || team.teamId === selectedTeamId)?.displayName ?? watchedValues.team
                : selectedMarketType === 'player-prop'
                  ? slipPlayerTeam?.displayName ?? slipPlayer?.teamName ?? watchedValues.team
                  : matchupAwayTeam?.displayName ?? watchedValues.awayParticipantName,
              secondaryTeamName: matchupHomeTeam?.displayName ?? watchedValues.homeParticipantName,
            }}
            step={step}
            browsing={browseMode === 'live-offer' && ((step === 'game' && !shouldRenderPickDetailsSection) || (step === 'pick' && !selectionReady && (shownOffers || !selectedMarketType)))}
            selectionReady={selectionReady}
            newLeg={newLeg}
            onNext={openTicket}
            onReview={() => takePrice(() => undefined)}
            onAddLeg={handleAddLeg}
            submissionBlocked={missingQaIdentity}
            started={(slipLegs.length > 0 ? describeStartedLegs() : startedNotice) !== null}
            sportsbookName={selectedCatalogSportsbook?.name}
            values={watchedValues}
            isSubmitting={isSubmitting}
            onSubmit={() => void (slipLegs.length > 0 ? submitParlay() : form.handleSubmit((values) => sendPick(values), onInvalid)())}
            legs={legSummaries}
            onRemoveLeg={handleRemoveLeg}
            onMoveLeg={handleMoveLeg}
            slipRefusal={slipRefusal}
            legRefusals={legRefusals}
            parlay={slipLegs.length === 0 ? null : {
              odds: parlayOdds(slipLegs, sportsbookOdds),
              units: watchedValues.units,
              problem: slipProblem,
              sportsbookOdds,
              onSportsbookOddsChange: setSportsbookOdds,
            }}
            manualPlayerName={manualPlayerActive ? watchedValues.playerName?.trim() || null : null}
          />
        </aside>
      </div>

      <footer className="workspace-footer mx-auto max-w-7xl"><span>UNIT TALK</span></footer>
      {lateConfirm && (
        <LatePickDialog
          notice={lateConfirm.notice}
          official={lateConfirm.official}
          onCancel={() => setLateConfirm(null)}
          onConfirm={() => {
            setLateConfirm(null);
            lateConfirm.send();
          }}
        />
      )}
      <Separator className="sr-only" />
    </main>
  );
}
