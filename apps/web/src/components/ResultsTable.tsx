import Link from 'next/link';
import type { ResultRow } from '@/lib/results';
import {
  formatDate,
  formatMarket,
  formatOdds,
  formatSelection,
  formatTime,
  formatUnits,
  RESULT_LABELS,
  rowNote,
} from '@/lib/results-format';

export function ResultsTable({
  rows,
  showCapper = true,
}: {
  rows: readonly ResultRow[];
  showCapper?: boolean;
}) {
  return (
    <table className="ut-results">
      <caption className="sr-only">
        Settled official picks, newest first
      </caption>
      <thead>
        <tr>
          <th scope="col">Settled</th>
          <th scope="col">Pick</th>
          {showCapper ? <th scope="col">Capper</th> : null}
          <th scope="col">Odds</th>
          <th scope="col">Stake</th>
          <th scope="col">Result</th>
          <th scope="col">Units</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => {
          const note = rowNote(row);
          return (
            <tr key={`${row.settledAt}-${row.capperSlug}-${index}`}>
              <td className="ut-results-date">{formatDate(row.settledAt)}</td>
              <td className="ut-results-pick">
                <strong>{formatSelection(row.selection)}</strong>
                <span>
                  {[row.sport, formatMarket(row.market), row.eventName]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                <span>Posted {formatTime(row.postedAt)}</span>
                {note ? <em>{note}</em> : null}
              </td>
              {showCapper ? (
                <td data-label="Capper">
                  <Link
                    className="ut-inline-link"
                    href={`/cappers/${row.capperSlug}`}
                  >
                    {row.capper}
                  </Link>
                </td>
              ) : null}
              <td data-label="Odds" className="ut-figure">
                {formatOdds(row.odds)}
              </td>
              <td data-label="Stake" className="ut-figure">
                {row.stakeUnits === null ? '—' : `${row.stakeUnits}u`}
              </td>
              <td data-label="Result">
                <span className={`ut-result ut-result-${row.result}`}>
                  {RESULT_LABELS[row.result]}
                </span>
              </td>
              <td data-label="Units" className="ut-figure">
                {formatUnits(row.profitLossUnits)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
