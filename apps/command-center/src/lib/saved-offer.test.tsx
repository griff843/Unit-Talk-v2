import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SavedOffer } from '../components/SavedOffer';
import { savedOffer, type SavedPick } from './saved-offer';
import { withRequestContext } from './test-support/request-context';
import { withLoopbackSupabaseTarget, withWorkspaceEnvDefaults } from './test-support/workspace-env';
import PickDetailPage from '../app/picks/[id]/page';

const quote = {
  providerKey: 'sgo', providerMarketKey: 'nba-points', providerParticipantId: 'player-8',
  snapshotAt: '2026-12-25T03:00:00Z', sportsbookId: 'example-book',
  side: 'over', line: 20.5, odds: -115,
};
function pick(selectedOffer: unknown): SavedPick {
  return { source: 'smart-form', createdAt: '2026-12-25T03:31:00Z',
    line: 21.5, odds: 105, metadata: { selectedOffer } };
}
const html = (row: SavedPick) => renderToStaticMarkup(<SavedOffer pick={row} />);

test('compares saved numbers and explicit overrides without guessing at intent', () => {
  const row = pick(quote);
  const before = structuredClone(row);
  const view = savedOffer(row);
  assert.deepEqual(view?.line, { original: '20.5', final: '21.5', change: 'Different' });
  assert.deepEqual(view?.odds, { original: '-115', final: '+105', change: 'Different' });
  assert.deepEqual(row, before);
  const edited = html({ ...row, metadata: { selectedOffer: quote, manualOverrideFields: ['odds'] } });
  assert.match(edited, /Edited/);
  assert.match(edited, /Dec 24, 2026/);
  assert.match(edited, /Over/);
  assert.match(edited, /checked against stored prices/);
  assert.doesNotMatch(edited, /available now|verified price/i);
});

test('historical age uses the same completed minute boundary as Smart Form', () => {
  assert.match(html(pick(quote)), /Stale · 31 min old/);
  const at = (createdAt: string) => savedOffer({ ...pick(quote), createdAt });
  assert.equal(at('2026-12-24T22:30:59-05:00')?.stale, false);
  assert.equal(at(quote.snapshotAt)?.minutes, 0);
  assert.equal(at('2026-12-25T02:59:59Z')?.observed, new Date(quote.snapshotAt).toISOString());
  assert.equal(at('bad')?.observed, new Date(quote.snapshotAt).toISOString());
  for (const invalid of ['2026-12-25T02:59:59Z', 'not a date', '2026-12-25T03:31:00']) {
    assert.equal(at(invalid)?.minutes, null);
  }
  for (const snapshotAt of [null, '2026-02-30T00:00:00Z', 'tomorrow', '2027-01-01T00:00:00Z']) {
    assert.match(html(pick({ ...quote, snapshotAt })), /Age unknown/);
  }
});

test('legacy quotes preserve evidence without manufacturing odds, book or line', () => {
  const { providerKey, providerMarketKey, providerParticipantId, snapshotAt } = quote;
  const output = html(pick({ providerKey, providerMarketKey, providerParticipantId, snapshotAt }));
  assert.match(output, /Partial source quote/);
  assert.match(output, /player-8/);
  assert.equal(output.match(/Not recorded/g)?.length, 2);
  assert.equal(savedOffer(pick({ ...quote, odds: null }))?.odds.change, null);
  assert.match(output, /Book ID<\/dt>.*Unknown/);
  assert.doesNotMatch(output, /example-book|Different|Edited/);
  assert.equal(savedOffer(pick({ ...quote, line: 0 }))?.line.original, '0');
  assert.equal(savedOffer(pick({ ...quote, line: null }))?.line.change, 'Different');
  assert.equal(savedOffer({ ...pick({ ...quote, line: null }), line: null })?.line.change, null);
  assert.equal(savedOffer(pick({ ...quote, odds: Infinity }))?.odds.original, null);
});

test('moneylines and game totals allow valid blanks and unrelated edits', () => {
  for (const [market, line] of [['moneyline', null], ['total', 215]] as const) {
    const row = pick({ ...quote, providerMarketKey: market, providerParticipantId: null,
      participantId: line === null ? 'team-7' : null,
      side: line === null ? 'side' : 'over', line });
    const output = html({ ...row, line, metadata: {
      ...row.metadata, manualOverrideFields: ['player', 'sportsbook'],
    } });
    assert.match(output, /Saved source quote/);
    assert.doesNotMatch(output, /Partial source quote|Provider participant|Edited/);
    assert.equal(savedOffer({ ...row, line })?.line.change, null);
    assert.match(output, /Different/);
    if (line === null) {
      assert.match(output, /moneyline · Side/);
      assert.match(output, /Unit Talk participant ID.*team-7/);
      assert.equal(output.match(/No line/g)?.length, 2);
    } else {
      assert.doesNotMatch(output, /Unit Talk participant ID|No line/);
    }
  }
});

test('absent and malformed quotes make no claim about manual entry', () => {
  for (const input of [undefined, null, 'wrong', [], {}, { internal: 'private' }]) {
    assert.match(html(pick(input)), />No source quote saved</);
  }
  assert.equal(html({ ...pick(quote), source: 'system' }), '');
  assert.doesNotMatch(html(pick({ ...quote, providerKey: '<script>', foo: 'secret' })), /<script>|secret/);
});

// Resolve the async recap child before handing the server page to React 18.
async function resolveChildren(node: React.ReactNode): Promise<React.ReactNode> {
  if (Array.isArray(node)) return Promise.all(node.map(resolveChildren));
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return node;
  if (typeof node.type === 'function' && node.type.constructor.name === 'AsyncFunction') {
    const component = node.type as unknown as (props: unknown) => Promise<React.ReactNode>;
    return resolveChildren(await component(node.props));
  }
  if (node.props.children === undefined) return node;
  const children = await resolveChildren(node.props.children);
  return React.cloneElement(node, undefined, ...(Array.isArray(children) ? children : [children]));
}

test('real Pick Detail page reads the quote from pick metadata without fetching prices', async () => {
  const defaults = withWorkspaceEnvDefaults();
  const target = withLoopbackSupabaseTarget();
  const token = process.env.COMMAND_CENTER_AUTH_TOKEN;
  const previous = globalThis.fetch;
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const priorReact = globals.React;
  globals.React = React;
  process.env.COMMAND_CENTER_AUTH_TOKEN = 'fixture-token';
  const calls: string[] = [];
  const record = {
    id: 'saved-price-test', source: 'smart-form', market: 'Player points', selection: 'Test Over',
    line: 21.5, odds: 105, created_at: pick(quote).createdAt, status: 'validated',
    approval_status: 'approved', promotion_status: 'suppressed',
    metadata: { distributionMode: 'track-only', selectedOffer: quote },
  };
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    calls.push(req.method + ' ' + url.hostname + url.pathname);
    const data = url.pathname.endsWith('/picks_current_state') ? record : [];
    return new Response(req.method === 'HEAD' ? null : JSON.stringify(data), {
      headers: { 'content-type': 'application/json', 'content-range': '*/0' },
    });
  };
  try {
    const output = await withRequestContext({ authorization: 'Bearer fixture-token' }, async () => {
      const page = await PickDetailPage({ params: Promise.resolve({ id: record.id }) });
      return renderToStaticMarkup(<>{await resolveChildren(page)}</>);
    });
    assert.match(output, /Saved source quote/);
    assert.match(output, /example-book/);
    assert.match(output, /Stale · 31 min old/);
    assert.ok(calls.every(call => /^(GET|HEAD) 127\.0\.0\.1\//.test(call) && !call.includes('offer')), calls.join(', '));
  } finally {
    globalThis.fetch = previous;
    if (priorReact === undefined) Reflect.deleteProperty(globals, 'React');
    else globals.React = priorReact;
    if (token === undefined) delete process.env.COMMAND_CENTER_AUTH_TOKEN;
    else process.env.COMMAND_CENTER_AUTH_TOKEN = token;
    target();
    defaults();
  }
});
