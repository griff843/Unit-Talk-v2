import React from 'react';
import { savedOffer, type SavedPick } from '../lib/saved-offer';

const eastern = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric',
  hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
});

export function SavedOffer({ pick }: { pick: SavedPick }) {
  if (pick.source !== 'smart-form') return null;
  const offer = savedOffer(pick);
  if (!offer) return <p className="text-sm text-gray-400">No source quote saved</p>;

  const { minutes, stale, observed } = offer;
  const age = minutes === null ? 'Age unknown' : minutes === 0 ? 'Under 1 min old' : `${minutes} min old`;
  const fields = [
    ['Provider', offer.provider],
    ['Book ID', offer.book ?? 'Unknown'],
    ['Provider market key', [offer.market, offer.side].filter(Boolean).join(' · ')],
    ['Provider participant', offer.participant],
    ['Unit Talk participant ID', offer.participant ? null : offer.participantId],
  ];

  return (
    <section aria-label="Saved source quote" className="min-w-0 rounded-lg border border-gray-700 bg-gray-950/60 p-4 text-sm text-gray-200">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold text-gray-100">{offer.partial ? 'Partial source quote' : 'Saved source quote'}</h3>
        <span className={stale ? 'font-medium text-[var(--cc-warning)]' : 'text-gray-300'}>
          {stale && 'Stale · '}{age} at submission
        </span>
      </div>
      <p className="mt-1 text-xs text-gray-400">
        {observed ? <time dateTime={observed}>{eastern.format(new Date(observed))}</time> : 'Quote time unknown'}
      </p>
      <dl className="my-3 flex flex-wrap gap-x-6 gap-y-2">
        {fields.map(([key, value]) => value && (
          <div className="min-w-0" key={key}>
            <dt className="text-xs text-gray-400">{key}</dt>
            <dd className="[overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
      <table className="w-full table-fixed text-left text-sm tabular-nums">
        <thead className="text-xs text-gray-400">
          <tr><th scope="col">Price</th><th scope="col">Quoted</th><th scope="col">Saved</th></tr>
        </thead>
        <tbody>
          {(['line', 'odds'] as const).map((field) => {
            const { original, final, change } = offer[field];
            return (
              <tr key={field} className="border-t border-gray-800">
                <th scope="row" className="py-2 font-medium">{field === 'line' ? 'Line' : 'Odds'}</th>
                <td className="break-all">{original ?? 'Not recorded'}</td>
                <td className="break-all font-medium">
                  {final ?? 'Not recorded'}
                  {change && <span className="ml-1 inline-block text-xs text-[var(--cc-warning)]">{change}</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-2 text-xs leading-5 text-gray-400">
        Smart Form recorded this quote. It hasn’t been checked against stored prices.
      </p>
    </section>
  );
}
