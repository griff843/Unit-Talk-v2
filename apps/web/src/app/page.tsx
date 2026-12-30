import type { Metadata } from 'next';
import Link from 'next/link';
import { CTAButton } from '@/components/CTAButton';
import { FAQAccordion } from '@/components/FAQAccordion';
import { RecordStatus } from '@/components/RecordStatus';
import { RecordSummary } from '@/components/RecordSummary';
import { ResponsiblePlayBanner } from '@/components/ResponsiblePlayBanner';
import { ResultsTable } from '@/components/ResultsTable';
import { FAQ_ITEMS } from '@/lib/faq';
import { summarize } from '@/lib/results';
import { readResults, resultsEnabled } from '@/lib/results-source';
import { BRAND, PAGE_TITLES, TIERS } from '@/lib/site-config';
import { pageMetadata } from '@/lib/site-metadata';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = pageMetadata(
  PAGE_TITLES.home,
  BRAND.description,
  '/',
);

/** Fewer picks than this say too little to lead with. The results page shows them all. */
const HEADLINE_PICKS = 20;

export default async function HomePage() {
  const record = await readResults();
  const rows = record?.rows ?? [];
  return (
    <>
      <section className="ut-hero">
        <div className="ut-wrap ut-hero-simple">
          <h1>
            <span>Picks made by people.</span>
            <span className="ut-gold">Results you can check.</span>
          </h1>
          <p className="ut-hero-lead">
            Our cappers post their official picks in Discord with the odds, the
            stake and their name. When a pick settles, it goes on the record,
            win or lose.
          </p>
          <div className="ut-actions">
            <CTAButton href="/pricing">See membership</CTAButton>
            {resultsEnabled ? (
              <CTAButton href="/results" variant="secondary">
                Check the results
              </CTAButton>
            ) : (
              <CTAButton href="/how-it-works" variant="secondary">
                How it works
              </CTAButton>
            )}
          </div>
        </div>
      </section>

      {record && rows.length >= HEADLINE_PICKS ? (
        <section className="ut-wrap ut-section">
          <div className="ut-heading-row">
            <h2 className="ut-display">The record so far</h2>
            <Link href="/results" className="ut-link">
              All settled picks →
            </Link>
          </div>
          <RecordSummary summary={summarize(rows)} />
          <ResultsTable rows={rows.slice(0, 5)} />
          <RecordStatus record={record} />
        </section>
      ) : null}

      <section className="ut-rule">
        <div className="ut-wrap ut-section">
          <h2 className="ut-display">What members get</h2>
          <div className="ut-feature-grid">
            <article className="ut-feature">
              <h3>Every official pick</h3>
              <p>
                VIP includes every official pick from every capper. No pick is
                held back for a higher tier.
              </p>
            </article>
            <article className="ut-feature">
              <h3>The bet, spelled out</h3>
              <p>
                Each pick names the bet, the odds and the stake in units, so you
                can compare it with the price at your own sportsbook.
              </p>
            </article>
            <article className="ut-feature">
              <h3>The people who made it</h3>
              <p>
                You know which capper is behind each pick, and you can talk with
                other members in Discord.
              </p>
            </article>
          </div>
        </div>
      </section>

      <section className="ut-rule bg-[var(--ut-bg-surface)]">
        <div className="ut-wrap ut-section">
          <div className="ut-heading-row">
            <h2 className="ut-display">Membership</h2>
            <Link href="/pricing" className="ut-link">
              Compare every tier →
            </Link>
          </div>
          <ul className="ut-tier-list">
            {TIERS.slice(0, 3).map((tier) => (
              <li key={tier.id}>
                <h3>{tier.name}</h3>
                <p className="ut-plan-price">
                  {tier.price}
                  {tier.id === 'free' ? null : <small> {tier.billing}</small>}
                </p>
                <p className="ut-text-secondary">{tier.summary}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="ut-rule">
        <div className="ut-wrap ut-section ut-split">
          <div>
            <h2 className="ut-display">Before you join</h2>
            <Link className="ut-link mt-6 inline-block" href="/faq">
              Read every question →
            </Link>
          </div>
          <FAQAccordion
            items={FAQ_ITEMS.filter((item) =>
              ['sportsbook', 'trial', 'losses', 'guarantees'].includes(item.id),
            )}
          />
        </div>
      </section>
      <section className="ut-wrap pb-16">
        <ResponsiblePlayBanner />
      </section>
    </>
  );
}
