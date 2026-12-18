import {
  DatabaseEventParticipantRepository,
  InMemoryEventParticipantRepository,
  POSTGREST_MAX_ROWS,
  type EventParticipantRepository,
  type EventParticipantRow,
} from '@unit-talk/db';

/**
 * In-memory links, listed through the real database reader. The stand-in database
 * answers like PostgREST: at most POSTGREST_MAX_ROWS rows per response, with no
 * warning. Links must be added oldest first.
 */
export function cappedEventLinks(): EventParticipantRepository {
  const links = new InMemoryEventParticipantRepository();
  const listAll = links.listByParticipant.bind(links);
  links.listByParticipant = async (participantId) => {
    const rows = (await listAll(participantId)).map((row, index) => ({
      ...row,
      id: `link-${String(index).padStart(6, '0')}`,
      created_at: '2026-11-03T12:34:56.123456+00:00',
    }));
    const reader = Object.create(DatabaseEventParticipantRepository.prototype, {
      client: { value: { from: () => cappedQuery(rows) } },
    }) as DatabaseEventParticipantRepository;
    return reader.listByParticipant(participantId);
  };
  return links;
}

function cappedQuery(rows: EventParticipantRow[]) {
  let after = '';
  const query = {
    select: () => query,
    eq: () => query,
    gte: () => query,
    order: () => query,
    range: () => query,
    or: (filter: string) => {
      after = filter.match(/id\.gt\.([^)]+)/)?.[1] ?? '';
      return query;
    },
    then: (resolve: (result: { data: EventParticipantRow[]; error: null }) => unknown) =>
      Promise.resolve({
        data: rows.filter((row) => row.id > after).slice(0, POSTGREST_MAX_ROWS),
        error: null,
      }).then(resolve),
  };
  return query;
}
