/**
 * WORK-2026092901: the official-pick presentation a paying member sees.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { OutboxRecord } from '@unit-talk/db';
import { buildCardEmbeds, buildDiscordMessagePayload } from './delivery-adapters.js';

function officialOutbox(
  payloadOverrides: Record<string, unknown> = {},
): OutboxRecord {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    pick_id: randomUUID(),
    target: 'discord:official-picks',
    status: 'pending',
    attempt_count: 0,
    next_attempt_at: null,
    last_error: null,
    payload: {
      market: 'Moneyline',
      selection: 'Yankees ML',
      odds: -143,
      stakeUnits: 3,
      confidence: 0.81,
      source: 'smart-form',
      lifecycleState: 'queued',
      metadata: {
        sport: 'MLB',
        eventName: 'Yankees vs Red Sox',
        capper: 'griff843',
        capperRecord: '12-4',
        capperClvPct: 2.4,
        hasRealEdge: true,
        realEdge: 0.05,
        realEdgeSource: 'sgo',
        domainAnalysis: { impliedProbability: 0.58 },
        thesis: 'Bullpen edge.',
      },
      ...payloadOverrides,
    },
    claimed_at: null,
    claimed_by: null,
    idempotency_key: 'discord:official-picks:idempotent',
    created_at: now,
    updated_at: now,
  };
}

type Embed = {
  title?: string;
  description?: string;
  fields?: Array<{ name: string; value: string }>;
  footer?: { text?: string };
};

test('all worker target presentations ignore confidence and unproven metadata without media', () => {
  for (const target of [
    'discord:official-picks',
    'discord:canary',
    'discord:best-bets',
  ]) {
    const outbox = { ...officialOutbox(), target };
    const first = buildDiscordMessagePayload(outbox);
    assert.deepEqual(first, buildDiscordMessagePayload(outbox));
    const rendered = JSON.stringify(first);
    assert.doesNotMatch(
      rendered,
      /confidence|implied|capperRecord|capperClv|12-4|2\.4%/iu,
    );
    const { embed } = embedOf(outbox);
    assert.equal(embed.footer?.text, 'Unit Talk');
    assert.equal(field(embed, 'Capper'), 'griff843');
  }
});

function embedOf(outbox: OutboxRecord) {
  const payload = buildDiscordMessagePayload(outbox) as { embeds?: Embed[] };
  const embed = payload.embeds?.[0];
  assert.ok(embed);
  return { payload, embed };
}

function field(embed: Embed, name: string) {
  return embed.fields?.find((f) => f.name === name)?.value;
}

test('official picks carry the shared Unit Talk footer', () => {
  const { payload, embed } = embedOf(officialOutbox());
  assert.equal(embed.footer?.text, 'Unit Talk');
  assert.doesNotMatch(JSON.stringify(payload), /canary/iu);
});

test('official picks show Market, Odds, Units and Capper', () => {
  const { embed } = embedOf(officialOutbox());
  assert.equal(embed.title, 'Official Pick · Yankees ML');
  assert.equal(field(embed, 'Market'), 'Moneyline');
  assert.equal(field(embed, 'Odds'), '-143');
  assert.equal(field(embed, 'Units'), '3u');
  assert.equal(field(embed, 'Capper'), 'griff843');
  assert.equal(field(embed, 'Thesis'), 'Bullpen edge.');
});

test('a breakdown is under the card, with the limit in words, and in the text post without a card', () => {
  const why = 'Boston starts a rookie.';
  const outbox = officialOutbox({
    stakeUnits: 4, line: 27.5, odds: -115,
    metadata: {
      marketType: 'player-prop', overUnder: 'over', goodDownTo: { line: 28.5, odds: -120 },
      breakdown: { why, risk: 'He is ruled out.' },
    },
  });
  const { embed } = embedOf(outbox);
  assert.equal(field(embed, 'Best Bet · Why we like it'), why);
  assert.equal(field(embedOf(officialOutbox({ stakeUnits: 3, metadata: { breakdown: { why } } })).embed, 'Why we like it'), why);
  assert.equal(field(embed, 'Good down to'), 'Over 28.5 at -120');
  const [under, ...more] = buildCardEmbeds(outbox);
  assert.equal(more.length, 0);
  assert.equal(under?.title, 'Best Bet · Why we like it');
  assert.equal(under?.description, why);
  assert.deepEqual(under?.fields.map(({ name, value }) => [name, value]), [
    ['Good down to', 'Over 28.5 at -120'], ['What would change our mind', 'He is ruled out.'],
  ]);
  const three = buildCardEmbeds(officialOutbox({ stakeUnits: 3, metadata: { breakdown: { why } } }));
  assert.equal(three[0]?.title, 'Why we like it');
  assert.deepEqual(three[0]?.fields, []);
  assert.deepEqual(buildCardEmbeds(officialOutbox()), []);
});

test('units read a numeric string, and disappear when absent', () => {
  assert.equal(
    field(embedOf(officialOutbox({ stakeUnits: '3' })).embed, 'Units'),
    '3u',
  );
  assert.equal(
    field(embedOf(officialOutbox({ stakeUnits: 1.5 })).embed, 'Units'),
    '1.5u',
  );
  assert.equal(
    field(embedOf(officialOutbox({ stakeUnits: undefined })).embed, 'Units'),
    undefined,
  );
  assert.equal(
    field(embedOf(officialOutbox({ stakeUnits: 'lots' })).embed, 'Units'),
    undefined,
  );
});

test('odds render as a bare American price', () => {
  assert.equal(
    field(embedOf(officialOutbox({ odds: 120 })).embed, 'Odds'),
    '+120',
  );
  assert.equal(
    field(embedOf(officialOutbox({ odds: undefined })).embed, 'Odds'),
    undefined,
  );
});

test('official picks show no confidence, edge, implied probability, record or CLV', () => {
  const { payload, embed } = embedOf(officialOutbox());
  const names = (embed.fields ?? []).map((f) => f.name.toLowerCase());
  for (const banned of ['confidence', 'edge', 'implied', 'clv', 'record']) {
    assert.ok(
      !names.some((n) => n.includes(banned)),
      `field containing "${banned}" must not render`,
    );
  }
  assert.doesNotMatch(JSON.stringify(payload), /12-4|sgo/u);
});

test('the official pick message carries its outbox nonce', () => {
  const outbox = officialOutbox();
  const payload = buildDiscordMessagePayload(outbox) as {
    nonce?: string;
    enforce_nonce?: boolean;
  };
  assert.equal(payload.enforce_nonce, true);
  assert.equal(typeof payload.nonce, 'string');
  assert.ok((payload.nonce ?? '').length <= 25);
});

test('the canary lane uses the same brand footer without changing its target', () => {
  const outbox = { ...officialOutbox(), target: 'discord:canary' };
  const { embed } = embedOf(outbox);
  assert.equal(embed.footer?.text, 'Unit Talk');
});

function withMetadata(extra: Record<string, unknown>): OutboxRecord {
  const base = officialOutbox();
  const metadata = (base.payload as { metadata: Record<string, unknown> })
    .metadata;
  return officialOutbox({ metadata: { ...metadata, ...extra } });
}

test('an eventless or manual official pick omits unknown Game Time', () => {
  // The default fixture carries no eventTime and no gameTime: an eventless pick.
  assert.equal(field(embedOf(officialOutbox()).embed, 'Game Time'), undefined);
  assert.equal(
    field(embedOf(withMetadata({ eventTime: null })).embed, 'Game Time'),
    undefined,
  );
  assert.equal(
    field(embedOf(withMetadata({ eventTime: '' })).embed, 'Game Time'),
    undefined,
  );
  assert.equal(
    field(
      embedOf(withMetadata({ eventTime: 'not-a-time' })).embed,
      'Game Time',
    ),
    undefined,
  );
});

test('an official pick with an event time shows that time, never TBD', () => {
  const fromEventTime = field(
    embedOf(withMetadata({ eventTime: '2026-09-29T23:05:00.000Z' })).embed,
    'Game Time',
  );
  assert.ok(fromEventTime);
  assert.notEqual(fromEventTime, undefined);
  assert.equal(fromEventTime, '<t:1790723100:f>');

  const fromGameTime = field(
    embedOf(withMetadata({ gameTime: '2026-09-29T23:05:00.000Z' })).embed,
    'Game Time',
  );
  assert.equal(fromGameTime, fromEventTime);
});

test('the official pick fields keep contract order while omitting unknown Game Time', () => {
  const names = (embedOf(officialOutbox()).embed.fields ?? []).map(
    (f) => f.name,
  );
  assert.deepEqual(names, ['Market', 'Odds', 'Units', 'Capper', 'Thesis']);
});

test('"I\'m on this" is under official picks only, and only when switched on', () => {
  const outbox = officialOutbox();
  assert.equal('components' in buildDiscordMessagePayload(outbox), false);
  const row = (buildDiscordMessagePayload(outbox, true) as { components?: { components: { label: string; custom_id: string }[] }[] }).components;
  assert.deepEqual(row?.map((entry) => entry.components.map((button) => [button.label, button.custom_id])), [
    [["I'm on this", `alerts:on:${outbox.pick_id}`]],
  ]);
  assert.equal('components' in buildDiscordMessagePayload({ ...outbox, target: 'discord:canary' }, true), false);
});
