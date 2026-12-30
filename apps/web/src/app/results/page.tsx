import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/PageHeader';
import { RecordStatus, RecordUnavailable } from '@/components/RecordStatus';
import { RecordSummary } from '@/components/RecordSummary';
import { ResultsTable } from '@/components/ResultsTable';
import { byCapper, sportsIn, summarize } from '@/lib/results';
import { readResults, resultsEnabled } from '@/lib/results-source';
import { PAGE_TITLES } from '@/lib/site-config';
import { pageMetadata } from '@/lib/site-metadata';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = pageMetadata(
  PAGE_TITLES.results,
  'Every settled official Unit Talk pick, with its posted odds, stake and result. Losses and corrections stay in.',
  '/results',
);
const PAGE_SIZE = 50;

type Query = { capper?: string; sport?: string; page?: string };

function address(query: Query): string {
  const search = new URLSearchParams(
    Object.entries(query).filter((entry): entry is [string, string] =>
      Boolean(entry[1]),
    ),
  ).toString();
  return search ? `/results?${search}` : '/results';
}

function Filter({
  label,
  options,
  selected,
  link,
}: {
  label: string;
  options: Array<{ value: string; name: string }>;
  selected: string | undefined;
  link: (value: string | undefined) => string;
}) {
  if (options.length < 2) return null;
  return (
    <nav className="ut-filter" aria-label={`Filter by ${label.toLowerCase()}`}>
      <span>{label}</span>
      {[{ value: undefined, name: 'All' }, ...options].map((option) => (
        <Link
          key={option.value ?? 'all'}
          href={link(option.value)}
          aria-current={option.value === selected ? 'true' : undefined}
        >
          {option.name}
        </Link>
      ))}
    </nav>
  );
}

export default async function ResultsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [record, query] = await Promise.all([readResults(), searchParams]);
  const cappers = byCapper(record?.rows ?? []);
  const sports = sportsIn(record?.rows ?? []);
  // An address with an unknown capper or sport shows the full record, never an empty one.
  const capper = cappers.find(({ slug }) => slug === query['capper'])?.slug;
  const sport = sports.find((name) => name === query['sport']);
  const rows = (record?.rows ?? []).filter(
    (row) =>
      (!capper || row.capperSlug === capper) && (!sport || row.sport === sport),
  );
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const asked = Number(query['page']);
  const page = Number.isInteger(asked)
    ? Math.min(Math.max(asked, 1), pages)
    : 1;

  return (
    <>
      <PageHeader
        eyebrow="Results"
        title="Every settled pick. Losses too."
        lead="Each official pick at the odds and stake we posted, with the result. Nothing is removed for losing."
      />
      <section className="ut-wrap ut-section-tight">
        <h2 className="sr-only">The record</h2>
        {!record ? (
          <RecordUnavailable enabled={resultsEnabled} />
        ) : (
          <>
            <div className="ut-filters">
              <Filter
                label="Capper"
                options={cappers.map(({ slug, name }) => ({
                  value: slug,
                  name,
                }))}
                selected={capper}
                link={(value) => address({ capper: value, sport })}
              />
              <Filter
                label="Sport"
                options={sports.map((name) => ({ value: name, name }))}
                selected={sport}
                link={(value) => address({ capper, sport: value })}
              />
            </div>
            <RecordSummary summary={summarize(rows)} />
            {rows.length > 0 ? (
              <ResultsTable
                rows={rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)}
              />
            ) : (
              <p className="ut-text-secondary mt-8">
                {record.rows.length > 0
                  ? 'No settled picks match both filters.'
                  : 'No official pick has settled yet. The first result will appear here.'}
              </p>
            )}
            {pages > 1 ? (
              <nav className="ut-pages" aria-label="Pages of results">
                {page > 1 ? (
                  <Link
                    className="ut-link"
                    href={address({ capper, sport, page: String(page - 1) })}
                  >
                    ← Newer
                  </Link>
                ) : (
                  <span />
                )}
                <span>
                  Page {page} of {pages}
                </span>
                {page < pages ? (
                  <Link
                    className="ut-link"
                    href={address({ capper, sport, page: String(page + 1) })}
                  >
                    Older →
                  </Link>
                ) : (
                  <span />
                )}
              </nav>
            ) : null}
            <RecordStatus record={record} />
          </>
        )}
      </section>
      <section className="ut-wrap ut-section ut-section-rule">
        <h2 className="ut-subheading">How the record is kept</h2>
        <dl className="ut-rules">
          <div>
            <dt>What counts</dt>
            <dd>
              Every official pick that was posted to members and has settled.
              Open picks belong to paying members and are never shown here.
            </dd>
          </div>
          <div>
            <dt>Units</dt>
            <dd>
              A win pays at the posted odds and a loss costs the posted stake. A
              push returns the stake. A void never stood, so it isn’t risked.
            </dd>
          </div>
          <div>
            <dt>ROI</dt>
            <dd>
              Units won or lost, divided by units risked. Pushes count as risked.
            </dd>
          </div>
          <div>
            <dt>Corrections</dt>
            <dd>
              When a result was wrong, the pick shows the right one and says what
              it was before.
            </dd>
          </div>
        </dl>
        <p className="ut-text-muted mt-8 text-sm">
          Past results don’t predict future ones. You can lose your whole stake.
        </p>
      </section>
    </>
  );
}
