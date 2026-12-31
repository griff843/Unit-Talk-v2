import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { DECEMBER_16, LAYOUT_SAMPLES, queuedSample } from './official-pick-samples.js';
import { NoCard, findTeams, readPickFacts, type TeamReads } from './pick-facts.js';
import { loadTeam } from './team-logos.js';

type Json = Record<string, unknown>;
const sample = (id: string): Json => {
  const found = [...DECEMBER_16, ...LAYOUT_SAMPLES].find((s) => s.id === id);
  assert.ok(found, id);
  return queuedSample(found);
};
const withMeta = (payload: Json, change: Json): Json => ({
  ...payload,
  metadata: { ...(payload['metadata'] as Json), ...change },
});
const code = (error: unknown): string => (error instanceof NoCard ? error.message : 'not-NoCard');

test('pick facts: the copy is the worker pick card rules word for word, apart from two type names', async () => {
  const text = async (path: string) =>
    (await readFile(new URL(path, import.meta.url), 'utf8')).replace(/\r\n/gu, '\n');
  const between = (source: string, from: string, to: string) => {
    const start = source.indexOf(from);
    const end = source.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `${from} … ${to}`);
    return source.slice(start, end);
  };
  const worker = await text('../../../apps/worker/src/pick-card.ts');
  const copy = await text('./pick-facts.ts');
  const tidy = (source: string) =>
    source
      .replace(/\n\/\/ -+\n\/\/ Which teams[^\n]*\n\/\/ -+\n/u, '\n')
      .replace(/\n{2,}/gu, '\n')
      .trim();
  const fromWorker =
    between(worker, 'const PERIODS: Readonly', '/** `participantResolution`, only where') +
    between(worker, '/** `participantResolution`, only where', '/** The address the API confirmed') +
    between(worker, '/** The address the API confirmed', '\n// ----');
  const standIn = /\[\s*'[0-9a-f]{64}',\s*\]/u;
  assert.equal(standIn.exec(copy)?.[0], standIn.exec(worker)?.[0], 'the stand-in photo');
  assert.equal(
    tidy(copy.slice(copy.indexOf('const PERIODS: Readonly'))),
    tidy(
      fromWorker
        .replaceAll('OutboxRecord', 'QueuedPick')
        .replace("Pick<RepositoryBundle, 'participants' | 'referenceData'>", 'TeamReads'),
    ),
  );
});

test('pick facts: every December 16 sample reads, with its odds and stake', () => {
  for (const s of DECEMBER_16) {
    const payload = queuedSample(s) as Json;
    const facts = readPickFacts({ payload });
    assert.equal(facts.odds, payload['odds'], s.id);
    assert.equal(facts.stakeUnits, payload['stakeUnits'], s.id);
  }
});

test('pick facts: what cannot be read with certainty is refused with a fixed code', () => {
  const ml = sample('warriors-ml');
  const cases: [string, Json][] = [
    ['parlay', withMeta(ml, { ticketType: 'parlay' })],
    ['parlay', withMeta(ml, { legs: [] })],
    ['odds-missing', { ...ml, odds: null }],
    ['odds-missing', { ...ml, odds: 99 }],
    ['units-missing', { ...ml, stakeUnits: null }],
    ['capper-missing', withMeta(ml, { capper: null })],
  ];
  for (const [expected, payload] of cases)
    assert.throws(() => readPickFacts({ payload }), (error) => code(error) === expected, expected);
});

const GSW = 'team:GOLDEN_STATE_WARRIORS_NBA';
const IND = 'team:INDIANA_PACERS_NBA';
const reads = (event: Json | null, known = true): TeamReads =>
  ({
    participants: {
      findById: async (id: string) =>
        known && id.startsWith('team:')
          ? { id, participant_type: 'team', sport: id.split('_').at(-1) ?? null, external_id: id.slice(5) }
          : null,
    },
    referenceData: { getEventBrowse: async () => event },
  }) as TeamReads;
const teams = async (payload: Json, event: Json | null = null, known = true) => {
  const queued = { payload };
  const found = await findTeams(queued, readPickFacts(queued), reads(event, known), (id) =>
    loadTeam(id, 'owner-accepted'),
  );
  return found && `${found.away.brand.code} ${found.home.brand.code} ${found.team?.brand.code ?? '-'}`;
};

test("pick facts: a prop saved without a team gets the player's own checked team", async () => {
  const prop = sample('prop-photo');
  const resolution = (prop['metadata'] as Json)['participantResolution'] as Json;
  const withTeam = (team: unknown, teamId?: unknown) =>
    withMeta(prop, {
      participantResolution: { ...resolution, team, player: { ...(resolution['player'] as Json), teamId } },
    });
  const own = (resolution['team'] as Json)['participantId'];
  assert.equal(await teams(withTeam(null, own)), await teams(prop));
  assert.match((await teams(withTeam(null)))!, / -$/u);
});

test('pick facts: teams come from ids the server checked, then the event, else are unknown', async () => {
  const ml = sample('warriors-ml');
  assert.equal(await teams(ml), 'GSW IND GSW');
  const byEvent = withMeta(ml, { participantResolution: null, eventId: 'e1', teamId: GSW });
  const event = {
    participants: [
      { participantType: 'team', role: 'home', participantId: IND, canonicalId: null },
      { participantType: 'team', role: 'away', participantId: GSW, canonicalId: null },
    ],
  };
  assert.equal(await teams(byEvent, event), 'GSW IND GSW');
  assert.equal(await teams(byEvent, null), null, 'no event, no teams');
  assert.equal(await teams(ml, null, false), null, 'ids the database does not know');
});
