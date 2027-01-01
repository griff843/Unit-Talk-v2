'use client';

import { useEffect, useState, type CSSProperties } from 'react';
import { cn } from '@/lib/utils';
import { Separator } from '@/components/ui/separator';
import { Button } from '@/components/ui/button';
import { SignedNumberInput } from '@/components/SignedNumberInput';
import { Spinner } from '@/components/ui/spinner';
import { breakdownProblem } from '@/lib/breakdown';
import { betFormSchema, type BetFormValues } from '@/lib/form-schema';
import { buildSelectionString, calcPayout } from '@/lib/form-utils';
import { formatGoodDownTo, resolveGoodDownTo } from '@/lib/good-down-to';
import { getMarketTypeFamily, type MarketTypeId } from '@/lib/market-types';
import type { LegSummary } from '@/lib/bet-slip';
import type { ParticipantArtworkProps } from './ParticipantArtwork';
import { PickCard, pickWords } from './PickCard';
import { teamColor } from '@/lib/team-colors';
import { selectionIssues, type PhoneStep } from '@/lib/phone-steps';

export interface ParlayPanelProps {
  odds: number | null;
  units: number;
  /** Why the slip can't be sent as it is. */
  problem: string | null;
  sportsbookOdds: number | string | undefined;
  onSportsbookOddsChange: (value: number | string | undefined) => void;
}

interface BetSlipPanelProps {
  artwork?: ParticipantArtworkProps;
  submissionBlocked?: boolean;
  /** The chosen game's listed start has passed. */
  started?: boolean;
  sportsbookName?: string | undefined;
  values: Partial<BetFormValues>;
  isSubmitting: boolean;
  onSubmit: () => void;
  /**
   * Legs already committed to the slip, in slip order. Empty means this is the
   * single-pick path and every behaviour below is inert — a slip with no legs
   * renders and submits exactly as it did before UTV2-1915.
   */
  legs?: readonly LegSummary[];
  onRemoveLeg?: (id: string) => void;
  onMoveLeg?: (id: string, direction: 'up' | 'down') => void;
  /**
   * Why the last "add leg" attempt was refused, if it was. This region carries
   * draft- and slip-scoped refusals only — a message about one committed leg
   * belongs at that leg's row, in `legRefusals`.
   */
  slipRefusal?: string | null;
  /**
   * Leg id -> the refusal about that leg (UTV2-1916). Keyed by identity rather
   * than by position, so reordering the slip carries each message with its own
   * leg instead of leaving it pointing at whatever row moved into that slot.
   */
  legRefusals?: Readonly<Record<string, string>>;
  /** Present once the slip holds a leg. The button then sends the slip, not the form. */
  parlay?: ParlayPanelProps | null;
  /**
   * WORK-2026110802: set when the player is a manual entry the reference data
   * search did not match (identity unverified, not proved absent). The slip then
   * says so, and never presents the player as verified.
   */
  manualPlayerName?: string | null;
  /** The phone screen the capper is on. A computer shows everything at once. */
  step?: PhoneStep;
  /** Games or prices are on screen to tap, so the phone needs no button. */
  browsing?: boolean;
  selectionReady?: boolean;
  /** With legs in the slip, the form holds another one that is not added yet. */
  newLeg?: boolean;
  onNext?: () => void;
  onReview?: () => void;
  onAddLeg?: () => void;
}

function LineItem({ label, value }: { label: string; value?: string | number | null }) {
  if (value == null || value === '') return null;
  return (
    <div data-slip-label={label} className="flex items-start justify-between gap-2 text-sm">
      <span className="text-muted-foreground shrink-0">{label}</span>
      <span className="text-foreground text-right font-medium break-words min-w-0">{value}</span>
    </div>
  );
}

function formatOdds(odds: number) {
  return odds > 0 ? `+${odds}` : String(odds);
}

/** The committed legs, each at its own price. The parlay's price is shown once, below them. */
function SlipLegList({
  legs,
  onRemoveLeg,
  onMoveLeg,
  legRefusals = {},
}: {
  legs: readonly LegSummary[];
  onRemoveLeg?: (id: string) => void;
  onMoveLeg?: (id: string, direction: 'up' | 'down') => void;
  legRefusals?: Readonly<Record<string, string>>;
}) {
  return (
    <div className="space-y-2" data-testid="slip-legs">
      <p className="text-xs font-medium uppercase tracking-widest text-muted-foreground">
        {legs.length === 1 ? '1 leg' : `${legs.length} legs`}
      </p>
      <ol className="space-y-2">
        {legs.map((leg, index) => {
          const legRefusal = legRefusals[leg.id] ?? null;
          const refusalId = `slip-leg-refusal-${leg.id}`;
          return (
          <li
            key={leg.id}
            data-testid="slip-leg"
            data-leg-id={leg.id}
            // Programmatic association, not proximity: a screen reader reaches
            // the refusal from the leg it is about even though the two are
            // separate elements.
            aria-describedby={legRefusal ? refusalId : undefined}
            className={cn(
              'rounded-xl border p-3 text-sm',
              legRefusal ? 'border-destructive/60 bg-destructive/5' : 'border-border/70',
            )}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="font-medium text-foreground break-words">{leg.selection}</p>
                <p className="text-xs text-muted-foreground break-words">
                  {leg.sport} · {leg.marketLabel} · {leg.eventName}
                </p>
                <p className="text-xs text-muted-foreground">
                  {formatOdds(leg.odds)}{leg.sportsbook ? ` · ${leg.sportsbook}` : ''}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`Move leg ${index + 1} up`}
                  disabled={index === 0}
                  onClick={() => onMoveLeg?.(leg.id, 'up')}
                >
                  ↑
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`Move leg ${index + 1} down`}
                  disabled={index === legs.length - 1}
                  onClick={() => onMoveLeg?.(leg.id, 'down')}
                >
                  ↓
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`Remove leg ${index + 1}`}
                  onClick={() => onRemoveLeg?.(leg.id)}
                >
                  ✕
                </Button>
              </div>
            </div>
            {legRefusal && (
              <p
                id={refusalId}
                data-testid="slip-leg-refusal"
                data-leg-id={leg.id}
                role="alert"
                className="mt-2 text-xs leading-relaxed text-destructive"
              >
                {legRefusal}
              </p>
            )}
          </li>
          );
        })}
      </ol>
    </div>
  );
}

function ParlayTerms({ odds, units, problem, sportsbookOdds, onSportsbookOddsChange }: ParlayPanelProps) {
  const profit = odds === null ? null : calcPayout(units, odds);
  return (
    <div className="space-y-2.5" data-testid="parlay-terms">
      <LineItem label="Parlay odds" value={odds === null ? null : formatOdds(odds)} />
      <LineItem label="Units" value={`${units}u for the whole parlay`} />
      <LineItem label="Est. Profit" value={profit === null ? null : `+${profit.toFixed(2)}u`} />
      <label className="block space-y-1 text-xs text-muted-foreground">
        <span>Sportsbook’s combined odds (optional unless two legs are on one game)</span>
        <SignedNumberInput
          integerOnly
          placeholder="e.g. +264"
          value={sportsbookOdds ?? ''}
          onValueChange={onSportsbookOddsChange}
        />
      </label>
      {problem && (
        <p
          className="rounded-xl border border-dashed border-border px-3 py-2 text-xs leading-relaxed text-muted-foreground"
          data-testid="parlay-problem"
        >
          {problem}
        </p>
      )}
      <p className="text-xs leading-relaxed text-muted-foreground">
        Only the legs listed here are sent. Set the units and Track Only in the form.
      </p>
    </div>
  );
}

export function BetSlipPanel({
  artwork,
  values,
  isSubmitting,
  onSubmit,
  submissionBlocked = false,
  started = false,
  sportsbookName,
  legs = [],
  onRemoveLeg,
  onMoveLeg,
  slipRefusal = null,
  legRefusals = {},
  parlay = null,
  manualPlayerName = null,
  step = 'ticket',
  browsing = false,
  selectionReady = false,
  newLeg = false,
  onNext,
  onReview,
  onAddLeg,
}: BetSlipPanelProps) {
  const payout = !parlay && values.units && values.odds
    ? calcPayout(values.units, values.odds)
    : null;

  // Once the slip holds a leg, the panel describes the slip and not the leg being typed.
  const hasMinimum = !parlay && !!(values.sport && values.marketType);
  const validation = betFormSchema.safeParse(values);
  const labels: Record<string, string> = {
    sport: 'Sport', marketType: 'Market', eventName: 'Matchup or event',
    goodDownToLine: 'Good down to number', goodDownToOdds: 'Good down to price',
    odds: 'Odds', units: 'Units', capperConviction: 'Conviction',
    team: 'Team', playerName: 'Player', statType: 'Stat', line: 'Line',
    direction: 'Over or under', gameDate: 'Date', capper: 'Capper',
    trackOnly: 'Official or Track Only', breakdownWhy: 'Breakdown', breakdownRisk: 'What would change your mind',
  };
  const goodDownTo = validation.success ? resolveGoodDownTo(validation.data) : null;
  const remaining = validation.success ? [] : [...new Set(validation.error.issues.map(
    issue => labels[String(issue.path[0])] ?? 'Selection',
  ))];

  // On a phone the slip is a sheet behind the bar. It opens by itself when it has something to say.
  const [sheetOpen, setSheetOpen] = useState(false);
  useEffect(() => {
    if (slipRefusal) setSheetOpen(true);
  }, [slipRefusal]);
  useEffect(() => {
    if (!sheetOpen) return;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') setSheetOpen(false); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [sheetOpen]);

  const mode = values.trackOnly === undefined ? 'unset' : values.trackOnly ? 'track-only' : 'official';
  const noun = parlay ? 'Parlay' : 'Pick';
  const nextField = parlay ? (mode === 'unset' ? labels.trackOnly : breakdownProblem(values) ? labels.breakdownWhy : null) : remaining[0] ?? null;
  // The button says what pressing it does, so a pick is never sent as the wrong kind.
  const needsLeg = Boolean(parlay) && legs.length < 2;
  const submitLabel = needsLeg ? 'Add another leg' : nextField ? `Add: ${nextField}`
    : mode === 'official' ? `Post Official ${noun}` : `Save as Track Only`;
  function send() {
    setSheetOpen(false);
    // One leg can't be sent, so the button leads back to choosing the next game.
    if (needsLeg) window.scrollTo({ top: 0 });
    else onSubmit();
  }
  // On a phone the button follows the screen: on to the ticket, add the leg, or send.
  const selectionMissing = selectionIssues(values as BetFormValues)[0]?.name;
  const phoneAction = parlay && newLeg && step === 'ticket' ? { label: `Add leg ${legs.length + 1}`, run: onAddLeg }
    : step === 'ticket' ? null
    : selectionReady && (!parlay || newLeg) ? { label: 'Next', run: onNext }
    : parlay && !needsLeg ? { label: 'Review parlay', run: () => { setSheetOpen(false); onReview?.(); } }
    : parlay || !selectionMissing ? null
    : { label: `Add: ${labels[selectionMissing] ?? 'Selection'}`, run: onNext };
  const words = pickWords(values);
  const family = values.marketType ? getMarketTypeFamily(values.marketType as MarketTypeId) : null;
  // The form keeps the leg that was just added, so the card must not offer it as another one.
  const added = Boolean(parlay && values.sport && values.marketType) && legs.some((leg) => leg.eventName === values.eventName && leg.selection === buildSelectionString(values as BetFormValues));
  // The card asks for the one thing it needs next, where the answer will appear.
  const prompt = !values.sport ? 'Choose a sport'
    : !values.eventName ? 'Choose a game'
    : !family ? 'Choose a market'
    : !words.who ? (family === 'player-prop' ? 'Choose a player' : 'Choose a team')
    : family === 'moneyline' || family === 'spread' || values.direction ? null
    : family === 'player-prop' || family === 'total' || family === 'team-total' ? 'Over or under?' : null;
  const barColor = teamColor(values.sport, values.team || artwork?.teamName);
  // What is still missing, out of the seven things every pick needs.
  const progress = parlay ? 1 : values.sport ? Math.max(1 / 7, 1 - Math.min(remaining.length, 6) / 7) : 0;

  return (
    <div className="slip-stack">
      {/* On a phone the card stays at the top of the screen, on a computer at the top of the slip. */}
      <div className="live-card">
        <PickCard
          values={values}
          mode={mode}
          artwork={artwork}
          sportsbookName={sportsbookName ?? values.sportsbook}
          units={parlay ? undefined : values.units}
          wins={payout}
          kicker={!parlay ? undefined : added ? 'In your slip' : `Leg ${legs.length + 1}, not added yet`}
          prompt={prompt}
          started={started}
        />
      </div>
      {sheetOpen && <button type="button" className="slip-scrim lg:hidden" aria-label="Close slip" onClick={() => setSheetOpen(false)} />}
      <div id="slip-sheet" className="slip-sheet h-fit" data-open={sheetOpen}>
        <div className="bet-slip-panel rounded-2xl p-5 space-y-4">
          {/* Header */}
          <div className="slip-heading">
            <h2>Your slip</h2>
            {values.capper && (
              <p className="text-sm font-semibold text-foreground">{values.capper}</p>
            )}
          </div>

          {legs.length > 0 && (
            <>
              <SlipLegList
                legs={legs}
                onRemoveLeg={onRemoveLeg}
                onMoveLeg={onMoveLeg}
                legRefusals={legRefusals}
              />
              <Separator className="bg-border/50" />
            </>
          )}

          {slipRefusal && (
            <p
              className="rounded-xl border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs leading-relaxed text-foreground"
              data-testid="slip-refusal"
              role="alert"
            >
              {slipRefusal}
            </p>
          )}

          {parlay && <ParlayTerms {...parlay} />}

          {hasMinimum && (manualPlayerName || goodDownTo) && (
            <div className="space-y-2.5">
              {manualPlayerName && <LineItem label="Player" value={`${manualPlayerName} (manually entered, unverified)`} />}
              {goodDownTo && validation.success && <LineItem label="Good down to" value={formatGoodDownTo(goodDownTo, validation.data.marketType)} />}
            </div>
          )}

          {!parlay && remaining.length > 0 && (
            <div className="rounded-xl border border-dashed border-border p-4" data-testid="incomplete-slip">
              <p className="text-sm font-semibold text-foreground">{hasMinimum ? 'A few details to go' : 'Your edge starts here'}</p>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                {values.sport ? `Add or check: ${remaining.join(', ')}.` : 'Choose a sport and build your selection. Your pick will take shape here.'}
              </p>
            </div>
          )}

          {!parlay && manualPlayerName && (
            <p
              className="rounded-lg border border-dashed border-border px-3 py-2.5 text-xs leading-relaxed text-muted-foreground"
              data-testid="slip-manual-player"
            >
              Unverified player: the reference player search found no match for {manualPlayerName}, which
              does not prove the player is missing from the reference data. It is saved as manually entered,
              with an unverified identity, no provider verification and no CLV, and only as Track Only.
            </p>
          )}

          {/* UTV2-1925: this is pre-submission, so it describes the REQUEST. The
              outcome is the server's to determine and is stated on the receipt. */}
          <p className="slip-mode" data-mode={mode}>{mode === 'unset' ? 'Choose Official pick or Track Only.' : mode === 'track-only' ? 'Track Only: saved to your record, never posted.' : 'Official pick: posts to members if you have permission. The receipt confirms it.'}</p>

          <Button
            data-testid="smart-form-submit-button"
            type="submit"
            onClick={send}
            disabled={isSubmitting || !(parlay || values.sport) || submissionBlocked}
            data-mode={nextField || needsLeg ? 'unset' : mode}
            className="submit-button hidden lg:flex w-full"
          >
            {isSubmitting ? (
              <>
                <Spinner className="mr-2 h-4 w-4" />
                Submitting…
              </>
            ) : (
              submitLabel
            )}
          </Button>
        </div>
      </div>

      {/* Phone: the pick so far, and the button that sends it, always in reach. */}
      {(!browsing || parlay) && <div className="mobile-slip-bar lg:hidden" data-slip={Boolean(parlay || manualPlayerName) || undefined} style={barColor ? { '--team': barColor } as CSSProperties : undefined}>
        <span className="slip-progress" aria-hidden="true" style={{ transform: `scaleX(${progress})` }} />
        {(parlay || manualPlayerName) && <button
          type="button"
          className="slip-peek"
          aria-expanded={sheetOpen}
          aria-controls="slip-sheet"
          onClick={() => setSheetOpen((open) => !open)}
        >
          <span>{parlay ? `${legs.length} ${legs.length === 1 ? 'leg' : 'legs'}` : 'Slip'}</span>
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 11.5 9 6.5l5 5" /></svg>
        </button>}
        <Button
          data-testid="smart-form-submit-button"
          type="submit"
          onClick={phoneAction?.run ?? send}
          disabled={isSubmitting || !(parlay || values.sport) || (submissionBlocked && !phoneAction)}
          data-mode={phoneAction ? 'next' : nextField || needsLeg ? 'unset' : mode}
          className="submit-button w-full"
        >
          {isSubmitting ? <><Spinner className="mr-2 h-4 w-4" />Sending…</> : phoneAction?.label ?? submitLabel}
        </Button>
      </div>}
    </div>
  );
}
