import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/PageHeader';
import { RecordStatus, RecordUnavailable } from '@/components/RecordStatus';
import { byCapper } from '@/lib/results';
import {
  formatPercent,
  formatRecord,
  formatUnits,
  withoutUnitsNote,
} from '@/lib/results-format';
import { readResults, resultsEnabled } from '@/lib/results-source';
import { PAGE_TITLES } from '@/lib/site-config';
import { pageMetadata } from '@/lib/site-metadata';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = pageMetadata(
  PAGE_TITLES.cappers,
  'The people behind Unit Talk picks, each with a full settled record: wins, losses, units and ROI.',
  '/cappers',
);

export default async function CappersPage() {
  const record = await readResults();
  const cappers = byCapper(record?.rows ?? []);
  return (
    <>
      <PageHeader
        eyebrow="Cappers"
        title="Know who made the pick."
        lead="Every official pick carries the name of the person who made it, and every result stays on their record."
      />
      <section className="ut-wrap ut-section-tight">
        <h2 className="sr-only">Cappers and their records</h2>
        {!record ? (
          <RecordUnavailable enabled={resultsEnabled} />
        ) : cappers.length === 0 ? (
          <p className="ut-text-secondary">
            No capper has a settled official pick yet. Each one appears here
            after their first result.
          </p>
        ) : (
          <ul className="ut-capper-grid">
            {cappers.map(({ slug, name, sports, summary }) => (
              <li key={slug}>
                <Link href={`/cappers/${slug}`} className="ut-capper">
                  <span className="ut-capper-name">{name}</span>
                  <span className="ut-text-muted text-sm">
                    {sports.join(', ') || 'Sport not recorded'}
                  </span>
                  <span className="ut-capper-figures">
                    <span>
                      <b>{formatRecord(summary)}</b> record
                    </span>
                    <span>
                      <b>{formatUnits(summary.netUnits)}</b> net
                    </span>
                    <span>
                      <b>{formatPercent(summary.roiPercent)}</b> ROI
                    </span>
                  </span>
                  <span className="ut-text-muted text-sm">
                    {summary.picks} settled pick{summary.picks === 1 ? '' : 's'}
                    {summary.picks < 20 ? ', a small sample' : ''}
                  </span>
                  {summary.withoutUnits > 0 ? (
                    <span className="ut-text-muted text-sm">
                      {withoutUnitsNote(summary.withoutUnits)}
                    </span>
                  ) : null}
                </Link>
              </li>
            ))}
          </ul>
        )}
        {record ? <RecordStatus record={record} /> : null}
      </section>
    </>
  );
}
