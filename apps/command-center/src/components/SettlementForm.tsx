'use client';

import { useState, useTransition } from 'react';
import { settlePick } from '@/app/actions/settle';
import type { OperatorGradingContextInput } from '@/lib/operator-grading-context';
import {
  describeRecapOutcome,
  type HumanCapperRecapResult,
} from '@/lib/human-capper-recap';
import { Button } from '@/components/ui/Button';
import {
  checkSettlementScore,
  canSubmitSettlementScoreCheck,
  settlementEventTeams,
  supportsSettlementScoreMarket,
  type SettlementScoreCheck,
} from '@/lib/settlement-score-check';

type ResultType = 'win' | 'loss' | 'push' | 'void';
type ConfidenceType = 'confirmed' | 'estimated' | 'pending';

const RESULTS: {
  value: ResultType;
  label: string;
  variant: 'success' | 'danger' | 'secondary' | 'warning';
  idleClass: string;
}[] = [
  { value: 'win', label: 'Win', variant: 'success', idleClass: 'border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10' },
  { value: 'loss', label: 'Loss', variant: 'danger', idleClass: 'border-rose-500/40 text-rose-300 hover:bg-rose-500/10' },
  { value: 'push', label: 'Push', variant: 'secondary', idleClass: 'border-gray-600 text-gray-300 hover:bg-white/[0.06]' },
  { value: 'void', label: 'Void', variant: 'warning', idleClass: 'border-amber-500/40 text-amber-300 hover:bg-amber-500/10' },
];

const CONFIDENCES: ConfidenceType[] = ['confirmed', 'estimated', 'pending'];

interface SettlementFormProps {
  memberVisible?: boolean;
  pickId: string;
  isAlreadySettled: boolean;
  eventName?: string | null;
  market?: string | null;
  selection?: string | null;
  line?: number | null;
  odds?: number | null;
  side?: 'away' | 'home' | string | null;
}

export function SettlementForm({
  pickId,
  isAlreadySettled,
  memberVisible = true,
  eventName,
  market,
  selection,
  line,
  odds,
  side,
}: SettlementFormProps) {
  const [selected, setSelected] = useState<ResultType | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [outcome, setOutcome] = useState<
    { ok: boolean; message: string; recap?: HumanCapperRecapResult } | null
  >(null);

  const [outcomeBasis, setOutcomeBasis] = useState('');
  const [resultSourceUrl, setResultSourceUrl] = useState('');
  const [observedAt, setObservedAt] = useState('');
  const [confidence, setConfidence] = useState<ConfidenceType>('confirmed');
  const [notes, setNotes] = useState('');
  const [awayScore, setAwayScore] = useState('');
  const [homeScore, setHomeScore] = useState('');
  const [overrideReason, setOverrideReason] = useState('');
  const [paidOdds, setPaidOdds] = useState('');
  const asksPaidOdds = market === 'parlay' && selected === 'win';
  const paidOddsValid = !asksPaidOdds || paidOdds.trim() === '' || /^[+-]?[1-9]\d{2,}$/.test(paidOdds.trim());

  const hasSupportedMarketContext =
    supportsSettlementScoreMarket(market) && Boolean(selection?.trim());
  const teams = settlementEventTeams(eventName);
  const isScore = (value: string) => /^\d{1,3}$/.test(value.trim());
  const scoresEntered = isScore(awayScore) && isScore(homeScore);
  const scoreCheck: SettlementScoreCheck | null = hasSupportedMarketContext && scoresEntered
    ? checkSettlementScore({
        eventName,
        market: market ?? '',
        selection: selection ?? '',
        line: line ?? null,
        side,
        awayScore: Number(awayScore),
        homeScore: Number(homeScore),
      })
    : null;
  const scoreMismatch =
    scoreCheck !== null && scoreCheck.result !== 'unsupported' && selected !== null && selected !== 'void' && scoreCheck.result !== selected;
  // A supported market needs the final score. When the check still cannot decide
  // (e.g. the selection names neither team), the score is recorded and the
  // operator proceeds as today -- the check never blocks on its own uncertainty.
  const scoreReady = !hasSupportedMarketContext || selected === 'void' || scoresEntered;

  const attestationComplete =
    outcomeBasis.trim() !== '' &&
    resultSourceUrl.trim() !== '' &&
    observedAt.trim() !== '' &&
    scoreReady &&
    paidOddsValid &&
    canSubmitSettlementScoreCheck(selected, scoreCheck, overrideReason);

  function handleSelect(value: ResultType) {
    setSelected(value);
    setConfirming(false);
    setOutcome(null);
  }

  function handleConfirmClick() {
    if (!selected || !attestationComplete) return;
    setConfirming(true);
  }

  function handleCancel() {
    setConfirming(false);
  }

  function handleObservedNow() {
    setObservedAt(new Date().toISOString());
  }

  function handleSubmit() {
    if (!selected || !attestationComplete || isPending) return;
    const enteredScore = hasSupportedMarketContext && scoresEntered ? `Final score (away-home): ${awayScore.trim()}-${homeScore.trim()}` : '';
    const attestation: OperatorGradingContextInput = {
      outcomeBasis: [outcomeBasis.trim(), enteredScore].filter(Boolean).join(' • '),
      resultSourceUrl,
      observedAt,
      confidence,
      ...(asksPaidOdds && paidOdds.trim() !== '' ? { settledOdds: Number(paidOdds) } : {}),
      notes: [notes.trim(), scoreMismatch ? `Score-check override: ${overrideReason.trim()}` : '']
        .filter(Boolean)
        .join(' • '),
    };
    startTransition(async () => {
      const res = await settlePick(pickId, selected, attestation);
      if (res.ok) {
        setOutcome({
          ok: true,
          message: `Settled. Record ID: ${res.settlementRecordId}`,
          ...(res.recap === undefined ? {} : { recap: res.recap }),
        });
      } else {
        setOutcome({ ok: false, message: res.error });
      }
      setConfirming(false);
    });
  }

  if (outcome?.ok) {
    // UTV2-1939: settling a delivered human-capper pick has TWO outcomes -- the
    // record was written, and members either were or were not told. Rendering
    // one green panel for both is how canary 816a84c7's suppressed recap went
    // unnoticed. The recap gets its own panel, and a suppressed one is never
    // green.
    const recapVerdict = describeRecapOutcome(outcome.recap, memberVisible);
    return (
      <div className="flex flex-col gap-3">
        <div className="rounded-md border border-emerald-700 bg-emerald-950 p-4">
          <p className="text-sm font-medium text-emerald-300">Settlement recorded.</p>
          <p className="mt-1 font-mono text-xs text-emerald-500">{outcome.message}</p>
        </div>

        {recapVerdict.kind === 'posted' && (
          <div className="rounded-md border border-emerald-700 bg-emerald-950 p-4">
            <p className="text-sm font-medium text-emerald-300">{recapVerdict.headline}</p>
          </div>
        )}

        {(recapVerdict.kind === 'suppressed' || recapVerdict.kind === 'unresolved') && (
          <div className="rounded-md border border-amber-600 bg-amber-950/60 p-4">
            <p className="text-sm font-medium text-amber-200">{recapVerdict.headline}</p>
            <p className="mt-1 text-xs text-amber-300/90">{recapVerdict.detail}</p>
            <p className="mt-2 font-mono text-[11px] text-amber-400/80">
              reason: {recapVerdict.reason}
            </p>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h2 className="text-base font-semibold text-gray-100">
          {isAlreadySettled ? 'Re-settle Pick' : 'Settle Pick'}
        </h2>
        {isAlreadySettled && (
          <p className="mt-1 text-sm text-gray-400">
            Pick is already settled. Submitting again will create a correction record.
          </p>
        )}
      </div>

      <p className="text-xs text-gray-500">
        Settlement writes an immutable record — corrections append, they never overwrite.
      </p>
      {(eventName || market || selection || line !== undefined || odds !== undefined) && (
        <div className="rounded-md border border-gray-700 bg-gray-950/60 p-3 text-sm">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">Pick being settled</p>
          <p className="mt-1 text-gray-100">{eventName ?? 'Event unavailable'}</p>
          <p className="mt-1 text-xs text-gray-400">
            {market ?? 'Market unavailable'} • {selection ?? 'Selection unavailable'}
            {line != null ? ` • line ${line}` : ''}
            {odds != null ? ` • odds ${odds}` : ''}
          </p>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {RESULTS.map(({ value, label, variant, idleClass }) => (
          <Button
            key={value}
            variant={selected === value ? variant : 'ghost'}
            size="md"
            onClick={() => handleSelect(value)}
            disabled={isPending}
            className={selected === value ? 'min-w-[88px] font-semibold' : `min-w-[88px] border font-semibold ${idleClass}`}
          >
            {label}
          </Button>
        ))}
      </div>

      {selected && (
        <fieldset className="flex flex-col gap-3 rounded-md border border-gray-700 bg-gray-900/60 p-4">
          <legend className="px-1 text-xs font-semibold uppercase tracking-wide text-gray-400">
            Grading attestation
          </legend>
          {hasSupportedMarketContext && (
            <div className="flex flex-col gap-3 rounded border border-blue-900/60 bg-blue-950/30 p-3">
              <p className="text-xs text-blue-100">Enter the final score to check the selected result.</p>
              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1 text-xs text-gray-400" htmlFor="settle-away-score">
                  {teams ? `Away score (${teams[0]})` : 'Away score'}
                  <input id="settle-away-score" className="cc-input" inputMode="numeric" value={awayScore} onChange={(e) => setAwayScore(e.target.value)} disabled={isPending} />
                </label>
                <label className="flex flex-col gap-1 text-xs text-gray-400" htmlFor="settle-home-score">
                  {teams ? `Home score (${teams[1]})` : 'Home score'}
                  <input id="settle-home-score" className="cc-input" inputMode="numeric" value={homeScore} onChange={(e) => setHomeScore(e.target.value)} disabled={isPending} />
                </label>
              </div>
              {(awayScore !== '' || homeScore !== '') && !scoresEntered && (
                <p className="text-xs text-amber-300">Enter each final score as a whole number.</p>
              )}
              {scoreCheck?.result === 'unsupported' && (
                <p className="text-xs text-amber-300">Score check unavailable: {scoreCheck.reason} The score is still recorded; confirm the result yourself.</p>
              )}
              {scoreCheck && scoreCheck.result !== 'unsupported' && !scoreMismatch && (
                <p role="status" className="text-xs text-gray-300">Score check suggests {scoreCheck.result}. Verify against your source.</p>
              )}
              {scoreMismatch && (
                <label className="flex flex-col gap-1 text-xs text-amber-300" htmlFor="settle-score-override">
                  The score implies <span className="font-semibold uppercase">{scoreCheck.result}</span>. Explain why you are overriding it.
                  <input id="settle-score-override" className="cc-input" value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} disabled={isPending} placeholder="Example: official correction is pending" />
                </label>
              )}
            </div>
          )}
          {asksPaidOdds && (
            <label className="flex flex-col gap-1 text-xs text-gray-400" htmlFor="settle-paid-odds">
              Odds paid, only if a leg pushed or was void
              <input
                id="settle-paid-odds"
                className="cc-input"
                value={paidOdds}
                onChange={(e) => setPaidOdds(e.target.value)}
                disabled={isPending}
                placeholder={odds != null ? `Leave empty for ${odds > 0 ? '+' : ''}${odds}` : 'Example: +264'}
                autoComplete="off"
              />
              {!paidOddsValid && <span className="text-amber-300">Enter American odds, such as +264 or -120.</span>}
            </label>
          )}
          <p className="text-xs text-gray-500">
            Required. The API refuses a manual settlement of an evidence-plane pick that does not say
            where the outcome came from.
          </p>

          <label className="flex flex-col gap-1 text-xs text-gray-400" htmlFor="settle-outcome-basis">
            How you determined the outcome
            <input
              id="settle-outcome-basis"
              className="cc-input"
              value={outcomeBasis}
              onChange={(e) => setOutcomeBasis(e.target.value)}
              disabled={isPending}
              placeholder="Final score 27-24, Chiefs covered -2.5"
              autoComplete="off"
            />
          </label>

          <label className="flex flex-col gap-1 text-xs text-gray-400" htmlFor="settle-result-source-url">
            Where a reader can independently check it
            <input
              id="settle-result-source-url"
              className="cc-input font-mono"
              value={resultSourceUrl}
              onChange={(e) => setResultSourceUrl(e.target.value)}
              disabled={isPending}
              placeholder="https://www.nfl.com/games/..."
              autoComplete="off"
            />
          </label>

          <label className="flex flex-col gap-1 text-xs text-gray-400" htmlFor="settle-observed-at">
            Observed at (ISO-8601)
            <span className="flex gap-2">
              <input
                id="settle-observed-at"
                className="cc-input min-w-0 flex-1 font-mono"
                value={observedAt}
                onChange={(e) => setObservedAt(e.target.value)}
                disabled={isPending}
                placeholder="2026-09-15T23:41:00Z"
                autoComplete="off"
              />
              <Button variant="secondary" size="sm" disabled={isPending} onClick={handleObservedNow}>
                Now
              </Button>
            </span>
          </label>

          <label className="flex flex-col gap-1 text-xs text-gray-400" htmlFor="settle-confidence">
            Confidence
            <select
              id="settle-confidence"
              className="cc-input"
              value={confidence}
              onChange={(e) => setConfidence(e.target.value as ConfidenceType)}
              disabled={isPending}
            >
              {CONFIDENCES.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1 text-xs text-gray-400" htmlFor="settle-notes">
            Notes (optional)
            <input
              id="settle-notes"
              className="cc-input"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              disabled={isPending}
              autoComplete="off"
            />
          </label>
        </fieldset>
      )}

      {selected && !confirming && !outcome && (
        <Button
          variant="primary"
          size="sm"
          onClick={handleConfirmClick}
          disabled={isPending || !attestationComplete}
          className="w-fit"
        >
          Settle Pick
        </Button>
      )}

      {confirming && selected && (
        <div className="flex flex-col gap-3 rounded-md border border-gray-700 bg-gray-900 p-4">
          <p className="text-sm text-gray-200">
            Confirm: mark this pick as{' '}
            <span className="font-semibold uppercase text-white">{selected}</span>? This creates a
            permanent settlement record.
          </p>
          <p className="text-xs text-gray-500">
            Attested from <span className="break-all font-mono text-gray-400">{resultSourceUrl}</span>, observed{' '}
            <span className="font-mono text-gray-400">{observedAt}</span>.
          </p>
          <div className="flex gap-2">
            <Button variant="primary" size="sm" loading={isPending} disabled={!attestationComplete} onClick={handleSubmit}>
              Confirm
            </Button>
            <Button variant="secondary" size="sm" disabled={isPending} onClick={handleCancel}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {outcome && !outcome.ok && (
        <div className="rounded-md border border-red-700 bg-red-950 p-3">
          <p className="text-sm text-red-300">{outcome.message}</p>
        </div>
      )}
    </div>
  );
}
