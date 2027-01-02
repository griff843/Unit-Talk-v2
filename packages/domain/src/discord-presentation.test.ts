import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allowedMediaUrl,
  buildPickPresentation,
  buildPresentationEmbed,
  buildResultPresentation,
  DISCORD_MEDIA_HOST_ALLOWLIST,
  type PresentationEmbed,
} from './discord-presentation.js';
import { buildRecapEmbedData } from './recap-embed.js';
import { buildResultReply, type ResultReplyInput } from './result-reply.js';

// WORK-2026110302: the embed host guard. Every builder goes through it.

const ALLOWED = [
  'https://cdn.nba.com/headshots/nba/latest/1040x760/2544.png',
  'https://img.mlbstatic.com/mlb-photos/image/upload/v1/people/660271/headshot/67/current',
  'https://a.espncdn.com/i/headshots/nfl/players/full/3139477.png',
  'https://assets.nhle.com/mugs/nhl/20252026/EDM/8478402.png',
];

const REFUSED: Array<[string, unknown]> = [
  ['dead NHL host', 'https://cms.nhl.bamgrid.com/images/headshots/current/168x168/8478402.jpg'],
  ['http scheme', 'http://cdn.nba.com/headshots/nba/latest/1040x760/2544.png'],
  ['credentials', 'https://user:pass@cdn.nba.com/headshots/2544.png'],
  ['username only', 'https://user@cdn.nba.com/headshots/2544.png'],
  ['foreign host', 'https://example.com/headshot.png'],
  ['allowlisted host as subdomain suffix', 'https://cdn.nba.com.evil.example/headshot.png'],
  ['subdomain of an allowlisted host', 'https://x.cdn.nba.com/headshot.png'],
  ['non-default port', 'https://cdn.nba.com:8443/headshot.png'],
  ['malformed', 'not a url'],
  ['empty', ''],
  ['non-string', 42],
  ['null', null],
];

test('WORK-2026110302: allowlist is exactly the four verified media hosts', () => {
  assert.deepEqual([...DISCORD_MEDIA_HOST_ALLOWLIST].sort(), [
    'a.espncdn.com',
    'assets.nhle.com',
    'cdn.nba.com',
    'img.mlbstatic.com',
  ]);
  assert.ok(!DISCORD_MEDIA_HOST_ALLOWLIST.includes('cms.nhl.bamgrid.com'));
  assert.ok(Object.isFrozen(DISCORD_MEDIA_HOST_ALLOWLIST));
});

test('WORK-2026110302: allowedMediaUrl accepts each allowlisted https host', () => {
  for (const url of ALLOWED) assert.equal(allowedMediaUrl(url), url, url);
});

for (const [label, value] of REFUSED) {
  test(`WORK-2026110302: allowedMediaUrl refuses ${label}`, () => {
    assert.equal(allowedMediaUrl(value), undefined);
  });
}

test('WORK-2026110302: buildPresentationEmbed shows no thumbnail for a refused host and keeps the text brand', () => {
  for (const [, value] of REFUSED) {
    const embed = buildPresentationEmbed('pick-posted', { title: 'Pick', thumbnailUrl: value as string });
    assert.equal(embed.thumbnail, undefined);
    assert.equal(embed.footer.text, 'Unit Talk');
  }
});

test('WORK-2026110302: buildPickPresentation renders an allowlisted thumbnail and drops a foreign one', () => {
  const base = { selection: 'Over 24.5', market: 'Player points', sport: 'NBA' };
  assert.deepEqual(
    buildPickPresentation('pick-posted', { ...base, thumbnailUrl: ALLOWED[0] }).thumbnail,
    { url: ALLOWED[0] },
  );
  const foreign = buildPickPresentation('pick-posted', {
    ...base,
    thumbnailUrl: 'https://example.com/someone-else.png',
  });
  assert.equal(foreign.thumbnail, undefined);
  assert.equal(foreign.footer.text, 'Unit Talk');
});

test('WORK-2026110302: the result recap goes through the host guard', () => {
  const recapInput = {
    market: 'Player points',
    selection: 'Over 24.5',
    result: 'win' as const,
    stakeUnits: 1,
    profitLossUnits: 0.91,
    clvPercent: null,
    submittedBy: 'griff843',
  };
  assert.equal(
    buildRecapEmbedData({
      ...recapInput,
      thumbnailUrl: 'https://cms.nhl.bamgrid.com/images/headshots/current/168x168/1.jpg',
    }).thumbnail,
    undefined,
  );
  assert.equal(
    buildResultPresentation({ ...recapInput, capper: 'griff843', thumbnailUrl: 'https://example.com/a.png' })
      .thumbnail,
    undefined,
  );
  assert.deepEqual(buildRecapEmbedData({ ...recapInput, thumbnailUrl: ALLOWED[1] }).thumbnail, {
    url: ALLOWED[1],
  });
});

// WORK-2026112101: the line is never shown as if it were odds.
test('pick title does not repeat a line the selection already states', () => {
  const title = (selection: string, line: number, market = 'player_points_ou') =>
    buildPickPresentation('pick-posted', { selection, line, market, odds: -110 }).title;
  assert.equal(title('LeBron James Over 27.5', 27.5), 'Pick Posted · LeBron James Over 27.5');
  assert.equal(title('Lakers -3.5', -3.5, 'spread'), 'Pick Posted · Lakers -3.5');
  assert.equal(title('Celtics +3.5', 3.5, 'spread'), 'Pick Posted · Celtics +3.5');
  assert.equal(title('Over 220', 220, 'game_total_ou'), 'Pick Posted · Over 220');
  assert.equal(title('LeBron James Over 27.50', 27.5), 'Pick Posted · LeBron James Over 27.50');
});

test('pick title appends a missing line without an @ odds marker', () => {
  const title = (selection: string, line: number, market: string) =>
    buildPickPresentation('pick-posted', { selection, line, market, odds: 150 }).title;
  assert.equal(title('Over', 27.5, 'player_points_ou'), 'Pick Posted · Over 27.5');
  assert.equal(title('Under', 8.5, 'game_total_ou'), 'Pick Posted · Under 8.5');
  assert.equal(title('Lakers', -3.5, 'spread'), 'Pick Posted · Lakers -3.5');
  assert.equal(title('Celtics', 3.5, 'spread'), 'Pick Posted · Celtics +3.5');
  assert.equal(title('Over 2', 27.5, 'player_points_ou'), 'Pick Posted · Over 2 27.5');
  assert.equal(title('Yankees', -1.5, 'run_line'), 'Pick Posted · Yankees -1.5');
  assert.equal(title('Bruins', 1.5, 'puck_line'), 'Pick Posted · Bruins +1.5');
  for (const t of [title('Over', 27.5, 'player_points_ou'), title('Lakers', -3.5, 'spread')]) {
    assert.ok(!t.includes('@'), t);
  }
});

test('pick title without a line is just the selection', () => {
  assert.equal(
    buildPickPresentation('pick-posted', { selection: 'Lakers ML', market: 'moneyline', odds: -150 }).title,
    'Pick Posted · Lakers ML',
  );
});

test('a long parlay shows every leg, split over fields, within Discord\'s limits', () => {
  const ticket = (text: string, eventName: string) => ({
    market: 'parlay',
    odds: 90000,
    stakeUnits: 1,
    notes: 'n'.repeat(3000),
    legs: Array.from({ length: 12 }, (_, index) => ({
      selection: `Leg${index + 1} ${text}`, eventName, odds: -110, outcome: 'void',
    })),
  });
  for (const [parlay, showsGames] of [
    [ticket('Shai Gilgeous-Alexander Over 7.5 Rebounds + Assists', 'Trail Blazers @ Timberwolves'), true],
    [ticket('x'.repeat(180), 'Trail Blazers @ Timberwolves '.repeat(4)), false],
    [ticket('x'.repeat(2000), 'g'.repeat(2000)), false],
  ] as const) {
    for (const embed of [
      buildPickPresentation('official-pick', parlay),
      buildResultPresentation({ ...parlay, result: 'win' }),
    ]) {
      const fields = embed.fields.filter((field) => field.name.startsWith('Legs'));
      const lines = fields.flatMap((field) => field.value.split('\n'));
      assert.ok(fields.length > 1 && fields.every((field) => field.value.length <= 1024));
      assert.equal(lines.length, 12);
      lines.forEach((line, index) => {
        assert.ok(line.startsWith(`${index + 1}. Leg${index + 1} `), line);
        assert.ok(line.includes('(-110)') && line.endsWith('Void, dropped out'), line);
        assert.equal(line.includes('Trail Blazers'), showsGames);
      });
    }
  }
});

test('a parlay lists every leg under one price and one stake', () => {
  const parlay = {
    selection: '2-leg parlay: Lakers ML + Over 220',
    market: 'parlay',
    odds: 377,
    stakeUnits: 2,
    legs: [
      { selection: 'Lakers ML', eventName: 'Suns @ Lakers', odds: 150 },
      { selection: 'Over 220', eventName: 'Heat @ Knicks', odds: -110 },
    ],
  };
  for (const embed of [
    buildPickPresentation('official-pick', parlay),
    buildResultPresentation({ ...parlay, result: 'win' }),
  ]) {
    assert.match(embed.title, /2-leg parlay$/);
    const legs = embed.fields.find((field) => field.name === 'Legs')?.value ?? '';
    for (const leg of parlay.legs) {
      assert.ok(legs.includes(leg.selection) && legs.includes(leg.eventName), legs);
    }
    assert.equal(embed.fields.find((field) => field.name === 'Odds')?.value, '+377');
    assert.equal(embed.fields.some((field) => field.name === 'Market'), false);
  }
});

test('an open parlay gives each leg its own start when the games differ, and a settled one gives none', () => {
  const ticket = (...starts: (string | undefined)[]) => ({
    odds: 377,
    eventTime: '2027-01-03T00:30:00Z',
    legs: starts.map((startsAt, index) => ({ selection: `Leg ${index}`, eventName: 'A @ B', odds: 100, startsAt })),
  });
  const shown = (embed: PresentationEmbed) => embed.fields.find((field) => field.name === 'Legs')?.value;
  const [first, second] = ['2027-01-03T00:30:00Z', '2027-01-04T18:00:00Z'];
  const differ = buildPickPresentation('official-pick', ticket(first, second));
  assert.equal(shown(differ), '1. Leg 0 (+100) · A @ B · <t:1798936200:f>\n2. Leg 1 (+100) · A @ B · <t:1799085600:f>');
  assert.equal(differ.fields.find((field) => field.name === 'First Game')?.value, '<t:1798936200:F>');
  assert.doesNotMatch(shown(buildPickPresentation('official-pick', ticket(first, first)))!, /<t:/u);
  assert.match(shown(buildPickPresentation('official-pick', ticket(first, undefined)))!, /<t:1798936200:f>\n2\. Leg 1 \(\+100\) · A @ B$/u);
  const long = ticket(...Array.from({ length: 12 }, (_, index) => (index % 2 ? second : first)));
  for (const leg of long.legs) Object.assign(leg, { selection: 'S'.repeat(180), eventName: 'G'.repeat(100) });
  const crowded = buildPickPresentation('official-pick', long).fields.filter((field) => field.name.startsWith('Legs')).map((field) => field.value).join('\n');
  assert.equal(crowded.split('G'.repeat(100)).length - 1, 12, 'a long ticket keeps its games');
  assert.doesNotMatch(crowded, /<t:/u);
  assert.doesNotMatch(shown(buildResultPresentation({ ...ticket(first, second), result: 'win' }))!, /<t:/u);
});

const reply = (input: Partial<ResultReplyInput>) =>
  buildResultReply({ market: 'moneyline', selection: 'Thunder', result: 'win', profitLossUnits: 3.2, ...input });

test('a result reply says the result, the units and the bet in one line', () => {
  const cases: [Partial<ResultReplyInput>, string][] = [
    [{}, '✅ **WIN** +3.2 units · Thunder moneyline'],
    [{ selection: 'Yankees ML' }, '✅ **WIN** +3.2 units · Yankees ML'],
    [{ market: 'spread', selection: 'Rockets -5.5', result: 'loss', profitLossUnits: -4 }, '❌ **LOSS** -4 units · Rockets -5.5'],
    [{ market: 'game_total_ou', selection: 'O 208.5', result: 'loss', profitLossUnits: -1 }, '❌ **LOSS** -1 unit · O 208.5 game total'],
    [{ market: 'rushing_yards-all-game-ou', selection: 'Justice Hill Rushing Yards O 35.5', profitLossUnits: 400 / 140 }, '✅ **WIN** +2.86 units · Justice Hill Rushing Yards O 35.5'],
    [{ market: 'points-all-game-ou', selection: 'Over 24.5' }, '✅ **WIN** +3.2 units · Over 24.5 points'],
    [{ result: 'push', profitLossUnits: 0 }, '➖ **PUSH** 0 units · Thunder moneyline'],
    [{ result: 'void', profitLossUnits: -0 }, '⚪ **VOID** 0 units · Thunder moneyline'],
    [{ result: 'loss', profitLossUnits: -4, correction: { was: 'win' } }, '✏️ **CORRECTION** Posted as WIN, now ❌ **LOSS** -4 units · Thunder moneyline'],
    [{ correction: { was: null } }, '✏️ **CORRECTION** Now ✅ **WIN** +3.2 units · Thunder moneyline'],
  ];
  for (const [input, text] of cases) assert.equal(reply(input), text);
});

test('a parlay result adds one small line for each leg and always fits a message', () => {
  const legs = [
    { selection: 'Celtics -4.5', outcome: 'win' },
    { selection: 'Lakers ML', outcome: 'push' },
    { selection: 'O 220.5', outcome: 'loss' },
    { selection: 'Heat +3', outcome: 'pending' },
    { selection: 'Bulls +9' },
  ];
  assert.equal(
    reply({ market: 'parlay', selection: 'Parlay', result: 'loss', profitLossUnits: -1, legs }),
    '❌ **LOSS** -1 unit · 5-leg parlay\n-# ✅ Celtics -4.5\n-# ➖ Lakers ML (push)\n-# ❌ O 220.5\n-# ▫️ Heat +3 (not needed)\n-# ▫️ Bulls +9',
  );
  for (const count of [2, 10, 20]) {
    const long = reply({ legs: Array.from({ length: count }, () => ({ selection: 'x'.repeat(900), outcome: 'pending' })) });
    assert.ok(long.length <= 2000, `${count}: ${long.length}`);
    assert.equal(long.split('\n').length, count + 1);
  }
});
