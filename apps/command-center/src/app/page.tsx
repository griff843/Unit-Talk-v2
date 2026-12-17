import Link from '@/components/OperatorLink';
import { Suspense } from 'react';
import { DegradedState } from '@/components/ui';
import { AutoRefreshStatusBar } from '@/hooks/useAutoRefresh';
import { getDeliveryKillSwitchStatuses } from '@/lib/data/discord-ops';
import { getOperationsActivity, getOperationsMetrics, getOperationsWorkerHeartbeat } from '@/lib/data/operations-home';
import { getOutboxSummary } from '@/lib/data/outbox';
import { getRuntimeHealth } from '@/lib/data/runtime-truth';
import { buildHomeOverview, formatHomeTime, type HomeSignal } from '@/lib/operations-home-model';
import { resolveActorOrRefusal } from '@/lib/require-actor';
import { governedDeliveryTargets } from '@unit-talk/contracts';

export const metadata = { title: 'Operations — Unit Talk Command Center' };

const statusColor: Record<HomeSignal['severity'], string> = {
  critical: 'text-red-300',
  warning: 'text-amber-300',
  unknown: 'text-slate-300',
  normal: 'text-emerald-300',
};

const linkStyle = 'text-amber-200 underline decoration-amber-200/40 underline-offset-4 hover:decoration-amber-200';

async function read<T>(label: string, load: () => Promise<T>): Promise<T | null> {
  try {
    return await load();
  } catch {
    console.error('Operations Home read unavailable:', label);
    return null;
  }
}

export default async function DashboardPage({ searchParams }: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const actor = await resolveActorOrRefusal();
  if (!actor.ok) return <DegradedState severity="critical" title="Overview truth unavailable" causes={['Sign in to read operator data.']} />;

  const params = await searchParams;
  const refresh = Number(params?.refresh);
  const intervalMs = Number.isFinite(refresh) && refresh > 0 ? Math.min(Math.max(refresh, 5), 300) * 1000 : 30_000;
  const observedAt = new Date().toISOString();
  const reads = {
    observedAt,
    metrics: read('operator counts', getOperationsMetrics),
    outbox: read('delivery queue', getOutboxSummary),
    health: read('runtime API', getRuntimeHealth),
    heartbeat: read('worker heartbeat', getOperationsWorkerHeartbeat),
    controls: read('Discord channel settings', getDeliveryKillSwitchStatuses),
  };
  const activity = read('lifecycle activity', getOperationsActivity);
  return <div className="mx-auto flex w-full max-w-screen-2xl flex-col gap-5">
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Operations</h1>
        <p className="mt-1 text-sm cc-text-muted">
          Review delivery, settlement, and system exceptions.
        </p>
      </div>
      <AutoRefreshStatusBar lastUpdatedAt={observedAt} intervalMs={intervalMs} />
    </header>

    <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(16rem,1fr)]">
      <Suspense fallback={<p role="status">Loading queue and system signals…</p>}><Overview {...reads} /></Suspense>
      <Suspense fallback={<p role="status">Loading operator record…</p>}><OperatorRecord metrics={reads.metrics} outbox={reads.outbox} /></Suspense>
    </div>
    <Suspense fallback={<p role="status">Loading lifecycle activity…</p>}><RecentActivity result={activity} /></Suspense>
  </div>;
}

type Observation<T> = Promise<T | null>;

async function Overview(reads: {
  observedAt: string;
  metrics: Observation<Awaited<ReturnType<typeof getOperationsMetrics>>>;
  outbox: Observation<Awaited<ReturnType<typeof getOutboxSummary>>>;
  health: Observation<Awaited<ReturnType<typeof getRuntimeHealth>>>;
  heartbeat: Observation<string>;
  controls: Observation<Awaited<ReturnType<typeof getDeliveryKillSwitchStatuses>>>;
}) {
  const { observedAt } = reads;
  const [metrics, outbox, health, heartbeatAt, controls] = await Promise.all([
    reads.metrics, reads.outbox, reads.health, reads.heartbeat, reads.controls,
  ]);
  const discord = controls === null ? null : {
    blocked: governedDeliveryTargets.filter(target => controls.find(control => control.target === target)?.killed !== false).length,
    total: governedDeliveryTargets.length,
  };
  const { signals, attention } = buildHomeOverview({
    observedAt,
    api: health?.apiStatus ?? null,
    heartbeatAt,
    discord,
    delivery: outbox?.counts ?? null,
    settlement: metrics,
  });

  return <div className="flex min-w-0 flex-col gap-4">
    <section aria-label="System and containment signals" className="cc-surface grid divide-y divide-white/10 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
      {signals.map(signal => <div key={signal.label} className="min-w-0 px-4 py-3">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
          <Link href={signal.href} className={linkStyle}>{signal.label}</Link>
          <span className={'capitalize ' + (signal.label === 'Discord delivery' && signal.severity === 'normal' ? 'text-slate-300' : statusColor[signal.severity])}>{signal.state}</span>
        </div>
        <p className="mt-1 text-xs cc-text-muted">{signal.detail}</p>
      </div>)}
    </section>

    <div className="min-w-0">
      <section aria-labelledby="home-attention" className="cc-surface min-w-0 overflow-hidden">
        <header className="border-b border-white/10 px-4 py-3">
          <h2 id="home-attention" className="text-lg font-semibold">Needs attention</h2>
        </header>
        {attention.length === 0 ?
          <p className="px-4 py-5 text-sm cc-text-muted">No action is indicated by the current Home checks.</p> :
          <ul className="divide-y divide-white/10">
            {attention.map(item => <li key={item.label} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2 px-4 py-3">
              <div className="min-w-0 flex-1">
                <Link href={item.href} className={linkStyle}>{item.label}</Link>
                <p className="mt-1 text-sm cc-text-muted">{item.detail}</p>
              </div>
              <span className={'shrink-0 text-sm capitalize ' + statusColor[item.severity]}>{item.state}</span>
            </li>)}
          </ul>}
      </section>


    </div>


  </div>;
}

async function OperatorRecord({ metrics: metricsRead, outbox: outboxRead }: Pick<Parameters<typeof Overview>[0], 'metrics' | 'outbox'>) {
  const [metrics, outbox] = await Promise.all([metricsRead, outboxRead]);
  return (
      <section aria-labelledby="home-record" className="cc-surface px-4 py-3">
        <h2 id="home-record" className="text-lg font-semibold">Operator record</h2>
        {metrics === null ? <p className="mt-2 text-sm cc-text-muted">Operator counts unavailable.</p> :
          <>
            <dl className="mt-2 space-y-2 text-sm">
              <div className="flex justify-between gap-3"><dt>Submitted today (UTC)</dt><dd>{metrics.submittedToday}</dd></div>
              <div className="flex justify-between gap-3"><dt>Delivered, awaiting settlement</dt><dd>{metrics.awaitingSettlement}</dd></div>
              <div className="flex justify-between gap-3"><dt>Governed picks</dt><dd>{metrics.total.toLocaleString('en-US')}</dd></div>
            </dl>
            <p className="mt-2 text-xs cc-text-muted">Observed {formatHomeTime(metrics.observedAt)}. Proof fixtures excluded.</p>
          </>}
        <div className="mt-3 flex flex-wrap gap-4 text-sm">
          <Link href="/picks" className={linkStyle}>Find a pick</Link>
          <Link href="/performance" className={linkStyle}>Performance</Link>
          <Link href="/operations/outbox" className={linkStyle}>Outbox</Link>
        </div>
        {outbox !== null && <div className="mt-3 border-t border-white/10 pt-2"><h3 className="text-sm font-semibold">Delivery queue</h3><p className="mt-1 text-xs cc-text-muted">{outbox.counts.pending} pending, {outbox.counts.processing} processing, {outbox.counts.sent} marked sent.</p>{outbox.oldestUnsentCreatedAt === null && <p className="mt-1 text-xs cc-text-muted">No unsent operator delivery records.</p>}</div>}
      </section>
  );
}

async function RecentActivity({ result }: { result: Observation<Awaited<ReturnType<typeof getOperationsActivity>>> }) {
  const activity = await result;
  return (
    <section aria-labelledby="home-activity" className="cc-surface px-4 py-3">
      <h2 id="home-activity" className="text-lg font-semibold">Recent lifecycle activity</h2>
      {activity === null ? <p className="mt-2 text-sm cc-text-muted">Lifecycle activity could not be verified.</p> :
        activity.length === 0 ? <p className="mt-2 text-sm cc-text-muted">No operator pick transitions recorded.</p> :
          <ol className="mt-2 divide-y divide-white/10">
            {activity.map(row => <li key={row.id} className="py-2 text-sm">
              <Link href={'/picks/' + row.pick_id} className={linkStyle}>{row.pick.selection ?? 'View pick'}</Link>
              <p className="cc-text-muted">{row.from_state ?? 'Created'} → {row.to_state} · {formatHomeTime(row.created_at)}</p>
              <p className="break-words text-xs cc-text-muted">{row.reason ?? 'No reason recorded'} · {row.writer_role}</p>
            </li>)}
          </ol>}
    </section>
  );
}
