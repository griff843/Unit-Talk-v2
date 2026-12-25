// Keep in step with Smart Form's offer-quote.ts. Age is historical, never a live price check.
const STALE_MINUTES = 30;
const recorded = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

function instant(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const ms = Date.parse(value);
  // Date.parse normalizes nonexistent dates such as February 30.
  if (!Number.isFinite(ms) || new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
  return ms;
}

export interface SavedPick {
  source: string;
  metadata?: Record<string, unknown> | null;
  createdAt: string;
  line: number | null;
  odds: number | null;
}

function compare(field: 'line' | 'odds', quoted: unknown, saved: number | null, overrides: unknown) {
  const format = (n: unknown) => typeof n === 'number' && Number.isFinite(n)
    ? (field === 'odds' && n > 0 ? '+' : '') + String(n)
    : null;
  const display = (value: unknown) => field === 'line' && value === null ? 'No line' : format(value);
  const original = display(quoted);
  const final = display(saved);
  const edited = Array.isArray(overrides) && overrides.includes(field);
  const differs = original !== null && final !== null && quoted !== saved;
  return { original, final, change: edited ? 'Edited' : differs ? 'Different' : null };
}

export function savedOffer(pick: SavedPick) {
  const raw = pick.metadata?.['selectedOffer'];
  if (pick.source !== 'smart-form' || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const quote = raw as Record<string, unknown>;
  const provider = recorded(quote['providerKey']);
  const market = recorded(quote['providerMarketKey']);
  const book = recorded(quote['sportsbookId']);
  const participant = recorded(quote['providerParticipantId']);
  const participantId = recorded(quote['participantId']);
  const side = recorded(quote['side']);
  const snapshot = instant(quote['snapshotAt']);
  const created = instant(pick.createdAt);
  const known = snapshot !== null && created !== null && snapshot <= created;
  const minutes = known ? Math.floor((created - snapshot) / 60_000) : null;
  const overrides = pick.metadata?.['manualOverrideFields'];
  const line = compare('line', quote['line'], pick.line, overrides);
  const odds = compare('odds', quote['odds'], pick.odds, overrides);
  if (!provider && !market && !book && !participant && !participantId && snapshot === null && !line.original && !odds.original) return null;

  return {
    provider, market, participant, participantId, book, line, odds,
    side: side === 'over' ? 'Over' : side === 'under' ? 'Under' : side === 'side' ? 'Side' : null,
    observed: snapshot !== null ? new Date(snapshot).toISOString() : null,
    minutes,
    stale: minutes !== null && minutes > STALE_MINUTES,
    partial: !provider || !market || !book || !known || !odds.original || !line.original,
  };
}
