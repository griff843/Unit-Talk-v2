'use client';

import { useEffect } from 'react';
import { Button } from '@/components/ui/button';
import type { SubmitPickResult } from '@/lib/api-client';
import type { LegSummary } from '@/lib/bet-slip';
import type { BetFormValues } from '@/lib/form-schema';
import { resolveDeliveryDisposition } from '@/lib/delivery-disposition';
import { buildSelectionString, calcPayout, formatObservedAt, MANUAL_PLAYER_PROVENANCE } from '@/lib/form-utils';
import { formatGoodDownTo, resolveGoodDownTo } from '@/lib/good-down-to';
import { getMarketTypeLabel } from '@/lib/market-types';
import { PickCard } from './PickCard';

interface SuccessReceiptProps {
  result: SubmitPickResult;
  submittedValues: BetFormValues;
  sportsbookName?: string | undefined;
  onSubmitAnother: () => void;
  /**
   * WORK-2026110802: the player provenance this submission was sent with. A
   * manual player is shown as manually entered, never as canonical or verified.
   */
  playerProvenance?: typeof MANUAL_PLAYER_PROVENANCE | null;
  /**
   * How many suggested catalog players the operator confirmed this player is none of (the 409
   * confirmation step); 0 when none were suggested. Only a count: the receipt never names a
   * catalog player beside an unverified one.
   */
  rejectedCandidateCount?: number;
  /** Set when the game had already started when the pick was sent. */
  startedNotice?: string | null;
  /** Starts another pick on the same game. Absent when no listed game was used. */
  onSameGame?: (() => void) | undefined;
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between text-sm gap-4">
      <span className="text-muted-foreground shrink-0">{label}</span>
      <span className="text-foreground font-medium text-right break-all">{value}</span>
    </div>
  );
}

function formatOdds(odds: number): string {
  return odds > 0 ? `+${odds}` : String(odds);
}

/** What both receipts share: the server's outcome, the pick's id and the way back to the form. */
function Receipt({ result, onSubmitAnother, onSameGame, startedNotice, card, note, children }: {
  result: SubmitPickResult;
  onSubmitAnother: () => void;
  onSameGame?: (() => void) | undefined;
  startedNotice?: string | null;
  card?: React.ReactNode;
  /** Anything the capper has to know about this pick, never hidden. */
  note?: React.ReactNode;
  children: React.ReactNode;
}) {
  // UTV2-1925: read from `result` -- what the SERVER determined -- never from
  // `v.trackOnly`, which is a client form value that defaults to true and knows
  // nothing about what happened. The old line stated "no member delivery" to a
  // capper whose submission was entering the approval-for-delivery path.
  const disposition = resolveDeliveryDisposition(result);
  // The form was scrolled to its end; the outcome is at the top of the receipt.
  useEffect(() => { window.scrollTo({ top: 0, behavior: 'instant' }); }, []);
  return (
    <div className="bet-slip-panel rounded-2xl p-6 sm:p-8 max-w-md w-full mx-auto space-y-6">
      {card && <div className="receipt-card">{card}</div>}
      <div className="receipt-outcome" data-outcome={disposition.kind} role="status">
        {!card && (result.deliveryPosture === 'track-only' || result.deliveryPosture === 'delivered') && (
          <p className="receipt-mode" data-mode={result.deliveryPosture === 'track-only' ? 'track-only' : 'official'}>
            {result.deliveryPosture === 'track-only' ? 'Track Only' : 'Official pick'}
          </p>
        )}
        <h2>{disposition.headline}</h2>
        <p data-testid="delivery-disposition" data-disposition={disposition.kind}>{disposition.detail}</p>
        {result.duplicate && result.savedAt && (
          <p>First saved {formatObservedAt(result.savedAt)}{result.savedUnits === undefined ? '' : ` at ${result.savedUnits}u`}.</p>
        )}
      </div>

      {startedNotice && <p className="started-notice">{startedNotice}</p>}

      <div className="receipt-actions">
        <Button onClick={onSubmitAnother} variant="secondary">Submit Another Pick</Button>
        {onSameGame && <Button onClick={onSameGame} variant="outline">Another on this game</Button>}
      </div>

      {note}

      {/* The card already says what the pick is, so the full record waits behind one tap. */}
      <details className="receipt-details" open={!card || undefined}>
        <summary>Full record</summary>
        {children}
        <div className="space-y-2.5">
          <Row label="Pick ID" value={result.pickId} />
          <Row label="Status" value={result.lifecycleState} />
        </div>
      </details>
    </div>
  );
}

export interface SubmittedParlay {
  legs: readonly LegSummary[];
  odds: number;
  units: number;
  capper?: string | undefined;
}

export function ParlayReceipt({ result, parlay, onSubmitAnother, startedNotice = null }: {
  result: SubmitPickResult;
  parlay: SubmittedParlay;
  startedNotice?: string | null;
  onSubmitAnother: () => void;
}) {
  return (
    <Receipt result={result} onSubmitAnother={onSubmitAnother} startedNotice={startedNotice}>
      <div className="space-y-2.5" data-testid="parlay-receipt">
        {parlay.capper && <Row label="Capper" value={parlay.capper} />}
        {parlay.legs.map((leg, index) => (
          <Row key={leg.id} label={`Leg ${index + 1}`} value={`${leg.selection} (${formatOdds(leg.odds)})`} />
        ))}
        <Row label="Parlay odds" value={formatOdds(parlay.odds)} />
        <Row label="Units" value={`${parlay.units}u`} />
      </div>
    </Receipt>
  );
}

export function SuccessReceipt({
  result,
  submittedValues,
  sportsbookName,
  onSubmitAnother,
  playerProvenance = null,
  rejectedCandidateCount = 0,
  startedNotice = null,
  onSameGame,
}: SuccessReceiptProps) {
  const v = submittedValues;
  const selection = buildSelectionString(v);
  const marketLabel = getMarketTypeLabel(v.marketType);
  const oddsDisplay = formatOdds(v.odds);
  const goodDownTo = resolveGoodDownTo(v);
  // A repeat keeps the stake it was first saved with, whatever was typed this time.
  const stake = result.duplicate ? result.savedUnits ?? v.units : v.units;
  const unitsDisplay = `${stake}u`;
  // The card says Official or Track Only from the server's answer, never from what was asked for.
  const mode = result.deliveryPosture === 'track-only' ? 'track-only' : result.deliveryPosture === 'delivered' ? 'official' : 'unset';

  return (
    <Receipt result={result} onSubmitAnother={onSubmitAnother} onSameGame={onSameGame} startedNotice={startedNotice}
      card={<PickCard values={v} mode={mode} kicker={mode === 'unset' ? 'Your pick' : undefined} sportsbookName={sportsbookName ?? v.sportsbook} units={stake} wins={calcPayout(stake, v.odds)} />}
      note={<>
        {goodDownTo && <Row label="Good down to" value={formatGoodDownTo(goodDownTo, v.marketType)} />}
        {playerProvenance === MANUAL_PLAYER_PROVENANCE && v.playerName && (
        <div data-testid="receipt-manual-player" data-player-provenance={playerProvenance} className="space-y-1">
          <Row label="Player" value={`${v.playerName} (manually entered, unverified)`} />
          <p className="text-xs text-muted-foreground text-right">
            Unverified identity: no reference player matched the name search (not proof of absence); no provider verification, no CLV.
          </p>
          {rejectedCandidateCount > 0 && (
            <p className="text-xs text-muted-foreground text-right" data-testid="receipt-manual-player-confirmed">
              You confirmed this is none of the {rejectedCandidateCount} suggested catalog player
              {rejectedCandidateCount === 1 ? '' : 's'}.
            </p>
          )}
        </div>
        )}
      </>}>
      <div className="space-y-2.5">
        {v.capper && <Row label="Capper" value={v.capper} />}
        <Row label="Sport" value={v.sport.toUpperCase()} />
        <Row label="Market" value={marketLabel} />
        {selection && <Row label="Selection" value={selection} />}
        {v.eventName && <Row label="Matchup" value={v.eventName} />}
        {v.sportsbook && <Row label="Sportsbook" value={sportsbookName ?? v.sportsbook} />}
        <Row label="Odds" value={oddsDisplay} />
        <Row label="Units" value={unitsDisplay} />
        {!result.duplicate && <Row label="Conviction" value={`${v.capperConviction}/10`} />}
        <Row label="Date" value={v.gameDate} />
      </div>
    </Receipt>
  );
}
