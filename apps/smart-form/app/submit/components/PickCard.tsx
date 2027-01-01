import type { CSSProperties } from 'react';
import type { BetFormValues } from '@/lib/form-schema';
import { getMarketTypeFamily, getMarketTypeLabel } from '@/lib/market-types';
import { teamColor } from '@/lib/team-colors';
import { ParticipantArtwork, type ParticipantArtworkProps } from './ParticipantArtwork';

const signed = (value: number) => (value > 0 ? `+${value}` : String(value));

/** The pick in the words of the card members see: who, then what. */
export function pickWords(values: Partial<BetFormValues>): { who: string; what: string } {
  const family = values.marketType ? getMarketTypeFamily(values.marketType) : null;
  const line = values.line === undefined || Number.isNaN(Number(values.line)) ? '' : String(values.line);
  const side = values.direction === 'over' ? 'Over' : values.direction === 'under' ? 'Under' : '';
  const join = (...parts: Array<string | undefined>) => parts.filter(Boolean).join(' ');
  if (family === 'player-prop') return { who: values.playerName ?? '', what: join(side, line, values.statType) };
  if (family === 'moneyline') return { who: values.team ?? '', what: values.team ? 'To win' : '' };
  if (family === 'spread') return { who: values.team ?? '', what: line && signed(Number(line)) };
  if (family === 'team-total') return { who: values.team ?? '', what: join(side, line) };
  if (family === 'total') return { who: values.eventName ?? '', what: join(side, line) };
  return { who: values.eventName ?? '', what: '' };
}

interface PickCardProps {
  values: Partial<BetFormValues>;
  mode: 'official' | 'track-only' | 'unset';
  artwork?: ParticipantArtworkProps | undefined;
  sportsbookName?: string | undefined;
  units?: number | undefined;
  /** Profit if it wins, in units. */
  wins?: number | null;
  /** Says what the card is when the server's answer, not the form, decided it. */
  kicker?: string | undefined;
  /** What to choose next, shown where the pick will appear. */
  prompt?: string | null;
  /** The game's listed start has passed. */
  started?: boolean;
}

/** The pick drawn like the card members get, filling in as it is entered. */
export function PickCard({ values, mode, artwork, sportsbookName, units, wins, kicker, prompt = null, started = false }: PickCardProps) {
  const words = pickWords(values);
  // Until there is a player or team, the card is about the game.
  const named = words.who || values.eventName || '';
  // A total is about the game, so it is named by its two teams, away first.
  const who = artwork?.secondaryTeamName && artwork.teamName && named === values.eventName ? `${artwork.teamName} @ ${artwork.secondaryTeamName}` : named;
  const { what } = words;
  const split = values.marketType && getMarketTypeFamily(values.marketType) === 'player-prop' && words.who ? who.indexOf(' ') : -1;
  // A game total belongs to both teams, so it wears both colours.
  const sides = who.includes(' @ ') ? who.split(' @ ').map((team) => teamColor(values.sport, team) ?? '#2b3038') : null;
  const color = teamColor(values.sport, values.team || artwork?.teamName);
  const facts: Array<[string, string | null]> = [
    ['Odds', values.odds ? signed(Number(values.odds)) : null],
    ['Stake', units ? `${units}u` : null],
    ['To win', wins != null && Number.isFinite(wins) ? `${wins.toFixed(2)}u` : null],
    ['Conviction', values.capperConviction ? `${values.capperConviction}/10` : null],
  ];
  return (
    <div className="pick-card" data-mode={mode} data-sides={sides ? 2 : undefined}
      style={(sides ? { '--away': sides[0], '--home': sides[1] } : color ? { '--team': color } : undefined) as CSSProperties | undefined}>
      {artwork && <ParticipantArtwork {...artwork} />}
      <p className="pick-kicker">
        <b>{kicker ?? (mode === 'official' ? 'Official pick' : mode === 'track-only' ? 'Track Only' : 'New pick')}</b>{' '}
        <span>{[values.sport, values.marketType && getMarketTypeLabel(values.marketType)].filter(Boolean).join(' ')}</span>
        {started && <em>Started</em>}
      </p>
      <div className="pick-words" data-slip-label="Pick">
        {who && (split > 0
          ? <p className="pick-who"><small>{who.slice(0, split)}</small>{' '}{who.slice(split + 1)}</p>
          : <p className="pick-who" data-long={who.length > 16 || undefined}>{who}</p>)}
        {what && <p key={what} className="pick-what">{what}</p>}
        {prompt && <p key={prompt} className="pick-prompt">{prompt}</p>}
      </div>
      <dl className="pick-facts">
        {facts.map(([label, value]) => (
          <div key={label} data-slip-label={label}><dt>{label}</dt><dd key={value} data-empty={!value || undefined}>{value ?? '–'}</dd></div>
        ))}
      </dl>
      {(values.eventName || sportsbookName) && (
        <p className="pick-where">{[named !== values.eventName && values.eventName, sportsbookName].filter(Boolean).join(' · ')}</p>
      )}
    </div>
  );
}
