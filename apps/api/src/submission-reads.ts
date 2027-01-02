import type { SubmissionPayload } from '@unit-talk/contracts';
import type { RepositoryBundle, ScopedProviderOfferLookup } from '@unit-talk/db';
import { normalizePickMarketKey } from './pick-market-key.js';

/**
 * Reads that one submission asks for more than once, each made once and shared.
 *
 * The checks, the identity lookup, the price lookup and the artwork each look up the same game
 * and player, and every leg of a parlay does it again. Production's database is an ocean away
 * from the API, so a repeated read costs far more waiting than work.
 *
 * Only reference data is shared, and only for the life of one request. Picks, lifecycle states,
 * the delivery queue, cappers' destinations and kill switches are always read when asked for.
 */
export function shareSubmissionReads(repositories: RepositoryBundle): RepositoryBundle {
  const { events, participants, providerOffers, referenceData } = repositories;
  const shared = new Map<string, Promise<unknown>>();
  const once = <T>(key: readonly unknown[], read: () => Promise<T>): Promise<T> => {
    const name = JSON.stringify(key);
    const known = shared.get(name);
    if (known) return known as Promise<T>;
    const started = read();
    shared.set(name, started);
    return started;
  };

  return {
    ...repositories,
    referenceData: extend(referenceData, {
      getCatalog: () => once(['catalog'], () => referenceData.getCatalog()),
      getEventBrowse: (eventId, options) =>
        once(['browse', eventId, options?.prices !== false], () =>
          referenceData.getEventBrowse(eventId, options),
        ),
    }),
    events: extend(events, {
      findById: (eventId) => once(['event', eventId], () => events.findById(eventId)),
      listByName: (eventName, within) =>
        once(['events', eventName, within ?? null], () => events.listByName(eventName, within)),
    }),
    participants: extend(participants, {
      findById: (id) => once(['participant', id], () => participants.findById(id)),
    }),
    providerOffers: extend(providerOffers, {
      resolveProviderMarketKey: (market, provider) =>
        once(['market-key', market, provider], () =>
          providerOffers.resolveProviderMarketKey(market, provider),
        ),
      // One provider after another is asked for the same market, so all of them are read at once.
      findLatestScopedOffer: async (criteria: ScopedProviderOfferLookup) => {
        if (!providerOffers.listScopedOffers) return providerOffers.findLatestScopedOffer(criteria);
        const { providerKey, ...scope } = criteria;
        const offers = await once(
          [
            'offers',
            scope.sportKey,
            scope.providerEventId,
            scope.providerMarketKey,
            scope.providerParticipantId,
            scope.line,
          ],
          () => providerOffers.listScopedOffers!(scope),
        );
        return offers.find((offer) => !providerKey || offer.provider_key === providerKey) ?? null;
      },
    }),
  };
}

/**
 * Starts the lookups a submission is certain to need, so they overlap with its checks. Nothing
 * is decided here: whoever needs a result asks for it again and sees any error itself.
 */
export function startSubmissionReads(payload: SubmissionPayload, repositories: RepositoryBundle): void {
  const start = (read: Promise<unknown>) => void read.catch(() => undefined);
  for (const pick of payload.legs ?? [payload]) {
    const eventId = readId(pick.metadata, 'eventId');
    const participantId =
      readId(pick.metadata, 'participantId') ?? readId(pick.metadata, 'playerId');
    if (eventId) start(repositories.events.findById(eventId));
    if (pick.eventName?.trim()) start(repositories.events.listByName(pick.eventName.trim()));
    if (participantId) start(repositories.participants.findById(participantId));
  }
  if (!payload.legs) {
    start(
      repositories.providerOffers.resolveProviderMarketKey(
        normalizePickMarketKey(payload.market),
        'sgo',
      ),
    );
  }
}

function readId(metadata: Record<string, unknown> | undefined, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** The same object with some methods replaced. The rest keep their own `this`. */
function extend<T extends object>(target: T, methods: Partial<T>): T {
  return Object.assign(Object.create(target) as T, methods);
}
