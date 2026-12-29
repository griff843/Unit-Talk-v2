export type HomeSignal = {
  label: string;
  state: string;
  detail: string;
  severity: 'critical' | 'warning' | 'unknown' | 'normal';
  href: string;
};

export type HomeInputs = {
  observedAt: string;
  api: 'healthy' | 'degraded' | 'down' | null;
  heartbeatAt: string | null;
  discord: { blocked: number; total: number } | null;
  delivery: { failed: number; dead_letter: number } | null;
  settlement: { manualReview: number; agedPosted: number } | null;
};

const dateTime = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York',
});

export function formatHomeTime(value: string) {
  return Number.isFinite(Date.parse(value)) ? dateTime.format(new Date(value)) + ' ET' : 'Unknown';
}

export function buildHomeOverview(input: HomeInputs) {
  const ageMs = input.heartbeatAt ? Date.parse(input.observedAt) - Date.parse(input.heartbeatAt) : NaN;
  const heartbeatKnown = Number.isFinite(ageMs) && ageMs >= 0;
  const overdue = heartbeatKnown && ageMs > 120_000;
  const worker: HomeSignal = {
    label: 'Worker heartbeat',
    state: !heartbeatKnown ? 'Unknown' : overdue ? 'Overdue' : 'Current',
    severity: !heartbeatKnown ? 'unknown' : overdue ? 'critical' : 'normal',
    detail: heartbeatKnown && input.heartbeatAt
      ? 'Last recorded ' + formatHomeTime(input.heartbeatAt) + ' · 2 min threshold'
      : 'No verifiable worker heartbeat.',
    href: '/pipeline',
  };
  const api: HomeSignal = {
    label: 'Runtime API',
    state: input.api ?? 'Unknown',
    severity: input.api === null ? 'unknown' : input.api === 'down' ? 'critical' : input.api === 'degraded' ? 'warning' : 'normal',
    detail: 'Runtime health endpoint.',
    href: '/api-health',
  };
  const discord: HomeSignal = {
    label: 'Discord delivery',
    state: input.discord === null ? 'Unknown' :
      input.discord.blocked === input.discord.total ? 'Blocked' :
      input.discord.blocked === 0 ? 'No channel blocks' : 'Partially blocked',
    severity: input.discord === null ? 'unknown' : input.discord.blocked < input.discord.total ? 'warning' : 'normal',
    detail: input.discord === null ? 'Channel settings could not be verified.' :
      String(input.discord.blocked) + ' of ' + String(input.discord.total) + ' governed targets blocked by policy.',
    href: '/operations/discord',
  };
  const signals = [worker, discord, api];
  const attention = signals.filter(signal => signal.severity !== 'normal');
  if (input.delivery === null) {
    attention.push({ label: 'Delivery queue unavailable', state: 'Unknown', severity: 'unknown',
      detail: 'The outbox counts could not be verified.', href: '/operations/outbox' });
  } else {
    if (input.delivery.dead_letter > 0) attention.push({
      label: 'Dead-lettered delivery records', state: String(input.delivery.dead_letter),
      severity: 'warning', detail: 'Inspect the last attempt and any delivery receipt.', href: '/operations/outbox?status=dead_letter',
    });
    if (input.delivery.failed > 0) attention.push({
      label: 'Failed delivery records', state: String(input.delivery.failed),
      severity: 'warning', detail: 'Review the delivery attempt before taking action.', href: '/operations/outbox?status=failed',
    });
  }
  if (input.settlement === null) {
    attention.push({ label: 'Settlement queue unavailable', state: 'Unknown', severity: 'unknown',
      detail: 'The settlement counts could not be verified.', href: '/settlement' });
  } else {
    if (input.settlement.manualReview > 0) attention.push({
      label: 'Picks in manual settlement review', state: String(input.settlement.manualReview),
      severity: 'warning', detail: 'Review the recorded reason and result evidence.', href: '/settlement',
    });
    if (input.settlement.agedPosted > 0) attention.push({
      label: 'Picks posted over 24 hours ago without a settlement', state: String(input.settlement.agedPosted),
      severity: 'warning', detail: 'Age is measured from posting time.', href: '/settlement',
    });
  }
  const priority = { critical: 0, warning: 1, unknown: 2, normal: 3 };
  return { signals, attention: attention.sort((a, b) => priority[a.severity] - priority[b.severity]) };
}
