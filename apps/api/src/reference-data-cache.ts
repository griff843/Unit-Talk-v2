import type { ReferenceDataRepository } from '@unit-talk/db';

interface Entry {
  value: Promise<unknown>;
  readAt: number;
  refreshing: boolean;
}

interface Age {
  /** Served without asking the database. */
  freshMs: number;
  /** Served at once while a newer copy is read for the next caller. Older than this, callers wait. */
  usableMs: number;
}

const MINUTE = 60_000;
/** Sports, markets, books, cappers' names and team names: they change a few times a week. */
const CATALOG: Age = { freshMs: MINUTE, usableMs: 60 * MINUTE };
/** A day's games of one sport. Carries no price; a game's own page is always read new. */
const MATCHUPS: Age = { freshMs: MINUTE / 2, usableMs: 5 * MINUTE };
/** Whether a sport has any teams and players to search. */
const AVAILABILITY: Age = { freshMs: 10 * MINUTE, usableMs: 60 * MINUTE };
const MAX_ENTRIES = 200;

/**
 * Keeps the lists that every opening of the Smart Form asks for. A failed read is never kept,
 * and a failed refresh leaves the last good copy in place until it is too old to use.
 */
export function cacheReferenceData(
  repository: ReferenceDataRepository,
  now: () => number = Date.now,
): ReferenceDataRepository {
  const entries = new Map<string, Entry>();

  const read = <T>(key: string, age: Age, load: () => Promise<T>): Promise<T> => {
    const entry = entries.get(key);
    const old = entry ? now() - entry.readAt : Number.POSITIVE_INFINITY;
    if (entry && old < age.usableMs) {
      if (old >= age.freshMs && !entry.refreshing) {
        entry.refreshing = true;
        load().then(
          (value) => entries.set(key, { value: Promise.resolve(value), readAt: now(), refreshing: false }),
          () => {
            entry.refreshing = false;
          },
        );
      }
      return entry.value as Promise<T>;
    }
    const value = load();
    const started: Entry = { value, readAt: now(), refreshing: false };
    entries.delete(key);
    entries.set(key, started);
    value.catch(() => {
      if (entries.get(key) === started) entries.delete(key);
    });
    const oldest = entries.keys().next().value;
    if (entries.size > MAX_ENTRIES && oldest !== undefined) entries.delete(oldest);
    return value;
  };

  return Object.assign(Object.create(repository) as ReferenceDataRepository, {
    getCatalog: () => read('catalog', CATALOG, () => repository.getCatalog()),
    listMatchups: (sportId: string, date: string) =>
      read(JSON.stringify(['matchups', sportId, date]), MATCHUPS, () =>
        repository.listMatchups(sportId, date),
      ),
    // Only the availability check searches for nothing; what a person types is always read new.
    searchTeams: (sportId: string, query: string, limit?: number) =>
      query === ''
        ? read(JSON.stringify(['teams', sportId, limit]), AVAILABILITY, () =>
            repository.searchTeams(sportId, query, limit),
          )
        : repository.searchTeams(sportId, query, limit),
    searchPlayers: (sportId: string, query: string, limit?: number) =>
      query === ''
        ? read(JSON.stringify(['players', sportId, limit]), AVAILABILITY, () =>
            repository.searchPlayers(sportId, query, limit),
          )
        : repository.searchPlayers(sportId, query, limit),
  });
}
