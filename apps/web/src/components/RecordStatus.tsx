import type { ResultsRecord } from '@/lib/results';
import { formatTime } from '@/lib/results-format';

/** What the record does not show yet, said beside it so that nothing is missing in silence. */
export function RecordStatus({ record }: { record: ResultsRecord }) {
  const { awaitingResult, heldForReview } = record;
  return (
    <ul className="ut-record-status">
      {awaitingResult > 0 ? (
        <li>
          {awaitingResult === 1
            ? '1 posted pick from a finished game is waiting for its result.'
            : `${awaitingResult} posted picks from finished games are waiting for a result.`}
        </li>
      ) : null}
      {heldForReview > 0 ? (
        <li>
          {heldForReview === 1
            ? '1 result is being checked again and is left out until it is confirmed.'
            : `${heldForReview} results are being checked again and are left out until they are confirmed.`}
        </li>
      ) : null}
      <li>Updated {formatTime(record.observedAt)}.</li>
    </ul>
  );
}

/** Shown when the record is switched off or can't be read. It never shows a zero record. */
export function RecordUnavailable({ enabled }: { enabled: boolean }) {
  return (
    <div className="ut-availability">
      <h3>
        {enabled
          ? 'The record can’t be loaded right now.'
          : 'The record isn’t open on this website yet.'}
      </h3>
      <p>
        {enabled
          ? 'Nothing has been removed. Please try again in a few minutes.'
          : 'Members can see settled results in the Unit Talk Discord.'}
      </p>
    </div>
  );
}
