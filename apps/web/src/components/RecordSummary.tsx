import type { RecordSummary as Summary } from '@/lib/results';
import {
  formatDate,
  formatPercent,
  formatRecord,
  formatUnits,
} from '@/lib/results-format';

const tone = (value: number | null) =>
  value === null || Math.abs(value) < 0.005
    ? ''
    : value > 0
      ? 'ut-pos'
      : 'ut-neg';

export function RecordSummary({ summary }: { summary: Summary }) {
  return (
    <div>
      <dl className="ut-stats">
        <div>
          <dt>Win-loss-push</dt>
          <dd>{formatRecord(summary)}</dd>
        </div>
        <div>
          <dt>Net units</dt>
          <dd className={tone(summary.netUnits)}>
            {formatUnits(summary.netUnits)}
          </dd>
        </div>
        <div>
          <dt>ROI</dt>
          <dd className={tone(summary.roiPercent)}>
            {formatPercent(summary.roiPercent)}
          </dd>
        </div>
        <div>
          <dt>Settled picks</dt>
          <dd>{summary.picks}</dd>
        </div>
      </dl>
      <p className="ut-text-muted mt-3 text-sm">
        {summary.firstSettledAt
          ? `Since ${formatDate(summary.firstSettledAt)}. `
          : ''}
        {summary.voids > 0
          ? `${summary.voids} void${summary.voids === 1 ? '' : 's'} included in settled picks. `
          : ''}
        {summary.withoutUnits > 0
          ? `Units and ROI leave out ${summary.withoutUnits} pick${summary.withoutUnits === 1 ? '' : 's'} without a clear posted price. `
          : ''}
        {summary.picks > 0 && summary.picks < 20
          ? 'This is a small sample. It says little about future picks.'
          : ''}
      </p>
    </div>
  );
}
