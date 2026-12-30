import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/PageHeader';
import { RecordStatus, RecordUnavailable } from '@/components/RecordStatus';
import { RecordSummary } from '@/components/RecordSummary';
import { ResultsTable } from '@/components/ResultsTable';
import { byCapper } from '@/lib/results';
import { readResults, resultsEnabled } from '@/lib/results-source';
import { pageMetadata } from '@/lib/site-metadata';

export const dynamic = 'force-dynamic';
type Props = { params: Promise<{ slug: string }> };
const RECENT = 25;

async function find({ params }: Props) {
  const [record, { slug }] = await Promise.all([readResults(), params]);
  return {
    record,
    capper: byCapper(record?.rows ?? []).find((entry) => entry.slug === slug),
  };
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { capper } = await find(props);
  if (!capper) return { title: 'Capper — Unit Talk' };
  return pageMetadata(
    `${capper.name} — Unit Talk capper record`,
    `Every settled official pick by ${capper.name}, with posted odds, stake and result.`,
    `/cappers/${capper.slug}`,
  );
}

export default async function CapperPage(props: Props) {
  const { record, capper } = await find(props);
  if (record && !capper) notFound();
  return (
    <>
      <PageHeader
        eyebrow="Capper"
        title={capper?.name ?? 'Capper record'}
        lead={
          capper && capper.sports.length > 0
            ? `Official picks in ${capper.sports.join(', ')}.`
            : undefined
        }
      />
      <section className="ut-wrap ut-section-tight">
        <h2 className="sr-only">Settled record</h2>
        {!record || !capper ? (
          <RecordUnavailable enabled={resultsEnabled} />
        ) : (
          <>
            <RecordSummary summary={capper.summary} />
            <ResultsTable
              rows={capper.rows.slice(0, RECENT)}
              showCapper={false}
            />
            {capper.rows.length > RECENT ? (
              <p className="mt-6">
                <Link
                  className="ut-inline-link"
                  href={`/results?capper=${capper.slug}`}
                >
                  See all {capper.rows.length} settled picks
                </Link>
              </p>
            ) : null}
            <RecordStatus record={record} />
          </>
        )}
      </section>
    </>
  );
}
