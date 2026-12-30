/**
 * WORK-2026122106: the real pick page, rendered from synthetic rows.
 *
 * `promotion-presentation.test.ts` pins the decision. This file pins what an
 * operator sees: the page is loaded through its own data loaders, with only the
 * network stubbed, so a page that stopped using the decision would fail here.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { withRequestContext } from './test-support/request-context';
import { withLoopbackSupabaseTarget, withWorkspaceEnvDefaults } from './test-support/workspace-env';
import PickDetailPage from '../app/picks/[id]/page';

(globalThis as unknown as { React: typeof React }).React = React;

const PICK_ID = 'synthetic-pick-2106';
const TOKEN = 'track-only-pick-page-test';
const BUTTON = 'Force Promote to Best Bets';

const pickRow = {
  id: PICK_ID,
  submission_id: null,
  source: 'smart-form',
  market: 'MLB - Moneyline',
  selection: 'Synthetic Home',
  line: null,
  odds: -120,
  stake_units: 1,
  promotion_score: 32.75,
  created_at: '2026-12-22T00:00:00.000Z',
  status: 'validated',
  approval_status: 'approved',
  metadata: { distributionMode: 'track-only' } as Record<string, unknown>,
  promotion_target: null as string | null,
  promotion_status: 'suppressed',
  promotion_reason: 'score below minimum',
};

function historyRow(overrides: Record<string, unknown>) {
  return {
    id: 'synthetic-history',
    pick_id: PICK_ID,
    target: 'best-bets',
    status: 'qualified',
    score: 32.75,
    version: 'synthetic-v1',
    decided_at: '2026-12-22T00:00:00.000Z',
    decided_by: 'operator:test',
    override_action: null,
    reason: 'synthetic reason',
    ...overrides,
  };
}

/**
 * Next awaits async server components; React 18's own renderer cannot. Await
 * the ones the page places (its recap panel) so the page renders to the end.
 */
async function resolveServerComponents(node: React.ReactNode): Promise<React.ReactNode> {
  if (Array.isArray(node)) return Promise.all(node.map(resolveServerComponents));
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return node;
  if (typeof node.type === 'function' && node.type.constructor.name === 'AsyncFunction') {
    const component = node.type as unknown as (props: unknown) => Promise<React.ReactNode>;
    return resolveServerComponents(await component(node.props));
  }
  const { children } = node.props;
  if (children === undefined) return node;
  const resolved = await resolveServerComponents(children);
  return Array.isArray(resolved)
    ? React.cloneElement(node, undefined, ...resolved)
    : React.cloneElement(node, undefined, resolved);
}

async function renderPick(
  pick: Partial<typeof pickRow>,
  history: Array<Record<string, unknown>> = [],
): Promise<string> {
  const restoreDefaults = withWorkspaceEnvDefaults();
  const restoreTarget = withLoopbackSupabaseTarget();
  const previousToken = process.env.COMMAND_CENTER_AUTH_TOKEN;
  process.env.COMMAND_CENTER_AUTH_TOKEN = TOKEN;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.ok(['GET', 'HEAD'].includes(request.method), `rendering must only read, got ${request.method}`);
    const table = new URL(request.url).pathname.split('/').at(-1);
    const rows = table === 'pick_promotion_history' ? history : [];
    const data = table === 'picks_current_state' ? { ...pickRow, ...pick } : rows;
    return new Response(request.method === 'HEAD' ? null : JSON.stringify(data), {
      headers: {
        'content-type': 'application/json',
        'content-range': rows.length > 0 ? `0-${rows.length - 1}/${rows.length}` : '*/0',
      },
    });
  };
  try {
    return await withRequestContext({ authorization: `Bearer ${TOKEN}` }, async () =>
      renderToStaticMarkup(
        <>{await resolveServerComponents(await PickDetailPage({ params: Promise.resolve({ id: PICK_ID }) }))}</>,
      ),
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (previousToken === undefined) delete process.env.COMMAND_CENTER_AUTH_TOKEN;
    else process.env.COMMAND_CENTER_AUTH_TOKEN = previousToken;
    restoreTarget();
    restoreDefaults();
  }
}

test('WORK-2026122106 page: an ordinary pick still shows the force promote button', async () => {
  const html = await renderPick({ metadata: { distributionMode: 'delivery-eligible' } });
  assert.ok(html.includes(BUTTON));
  assert.ok(html.includes('Rerun Promotion'));
  assert.match(html, /No recap is due before settlement/, 'the page rendered to the end');
  assert.match(html, /Not qualified for any board lane/);
});

test('WORK-2026122106 page: a Track Only pick shows no force promote button, and says why', async () => {
  const html = await renderPick({});
  assert.ok(!html.includes(BUTTON));
  assert.match(html, /Track Only pick\. Board promotion does not apply/);
  assert.ok(html.includes('Rerun Promotion'), 'the page rendered its promotion controls');
});

test('WORK-2026122106 page: an earlier force promote on a Track Only pick stays visible, without the button', async () => {
  const html = await renderPick(
    { promotion_status: 'qualified', promotion_target: 'best-bets' },
    [historyRow({ override_action: 'force_promote' })],
  );
  assert.ok(!html.includes(BUTTON));
  assert.match(html, /Status set by a force_promote override, not by score/);
  assert.ok(html.includes('operator:test'), 'the promotion history row is still listed');
});

test('WORK-2026122106 page: an earlier score qualification on a Track Only pick stays visible, without the button', async () => {
  const html = await renderPick(
    { promotion_status: 'qualified', promotion_target: 'best-bets', promotion_score: 76.2 },
    [historyRow({ score: 76.2, decided_by: 'system' })],
  );
  assert.ok(!html.includes(BUTTON));
  assert.match(html, /Qualified for best-bets by score 76\.2/);
});
