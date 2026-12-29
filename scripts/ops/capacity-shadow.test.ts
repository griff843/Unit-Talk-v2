import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  compare,
  lane,
  type Start,
  type Tree,
  type Event,
  type Sample,
  starts,
  report,
  append,
  tokenFor,
  nearest,
  sample,
} from './capacity-shadow.js';
import { checkConcurrencyLimits } from './concurrency-rules.js';
import {
  getEffectiveConfig,
  loadConcurrencyConfig,
} from './concurrency-config.js';

const time = '2026-12-20T01:00:00.000Z';
function make(
  n: number,
  files = ['src/' + n + '.ts'],
  type: Start['lane_type'] = 'hygiene',
  executor: Start['executor'] = 'codex-cli',
): Start {
  return {
    issue_id: 'WORK-' + (2026122000 + n),
    file_scope_lock: files,
    lane_type: type,
    executor,
    status: 'in_progress',
    branch: 'codex/fixture-' + n,
    started_at: time,
  } as Start;
}
const incoming = lane(make(9));
const prior = lane(make(1));
type Answer = ReturnType<typeof compare>;
function check(r: Answer, a: string, b = a) {
  assert.deepEqual(
    [r.authoring.outcome, r.integration.outcome],
    [a, b],
    JSON.stringify(r),
  );
}
test('executor quotas are advisory and current results come from the canonical functions', () => {
  for (const executor of ['claude', 'codex-cli'] as const) {
    const config = getEffectiveConfig(loadConcurrencyConfig(), new Date(time));
    const n =
      executor === 'claude' ? config.executors.claude : config.executors.codex;
    const board = Array.from({ length: n }, (_, i) =>
      make(i, undefined, i % 2 ? 'governance' : 'hygiene', executor),
    );
    const next = make(9, undefined, 'hygiene', executor);
    const r = compare(
      lane(next),
      board.map((m) => lane(m)),
    );
    check(r, 'admit');
    assert.deepEqual(
      r.current.reasons,
      checkConcurrencyLimits(board, 'hygiene', executor, config, {
        fileScopeLock: next.file_scope_lock,
      }).map((v) => v.code),
    );
    assert.ok(
      r.current.reasons.includes(
        executor === 'claude' ? 'claude_cap_exceeded' : 'codex_cap_exceeded',
      ),
    );
  }
});
test('type quotas reported without blocking, total retained', () => {
  for (const [t, n] of [
    ['governance', 3],
    ['hygiene', 4],
  ] as const) {
    const a = Array.from({ length: n }, (_, i) => lane(make(i, undefined, t)));
    const r = compare(lane(make(9, undefined, t)), a);
    check(r, 'admit');
    assert.ok(r.current.reasons.includes(t + '_type_cap_exceeded'));
  }
  const full = compare(
    lane(make(11)),
    Array.from({ length: 10 }, (_, i) => lane(make(i))),
  );
  check(full, 'serialize');
  assert.ok(full.authoring.reasons.includes('total_cap_exceeded'));
});
test('scope, singleton, forbidden, app, verification and unclassified protections remain', () => {
  const pair = (
    x: string,
    y: string,
    t: Start['lane_type'] = 'hygiene',
    u = t,
  ) => compare(lane(make(1, [x], t)), [lane(make(2, [y], u))]);
  check(pair('p/**', 'p/f.ts'), 'serialize');
  check(pair('p/[id]/page.tsx', 'p/[id]/page.tsx'), 'serialize');
  check(pair('a', 'b', 'migration'), 'serialize');
  check(pair('a', 'b', 'migration', 'runtime'), 'serialize');
  check(pair('a', 'b', 'runtime'), 'serialize');
  check(
    pair('apps/command-center/a', 'apps/command-center/b', 'delivery-ui'),
    'serialize',
  );
  check(
    compare(
      lane({
        ...make(3, undefined, 'verification'),
        verification_target: 'UTV2-9876',
      }),
      [
        lane({
          ...make(1, undefined, 'verification'),
          verification_target: 'UTV2-9876',
        }),
      ],
    ),
    'serialize',
  );
  const r = pair('apps/worker/file.ts', 'x');
  check(r, 'serialize');
  assert.ok(r.integration.reasons.includes('unclassified_protected_path'));
  check(pair('a/*.ts', 'b'), 'unknown');
});
test('disjoint files can still contend at integration', () => {
  for (const [x, y] of [
    ['packages/contracts/src/a.ts', 'apps/api/b.ts'],
    ['packages/domain/src/a.ts', 'packages/foo/b.ts'],
    ['supabase/migrations/a', 'packages/db/src/database.types.ts'],
    ['package.json', 'pnpm-lock.yaml'],
    ['deploy/a', 'deploy/b'],
    ['scripts/ops/lane-start.ts', 'scripts/ops/merge-risk.ts'],
  ]) {
    check(
      compare(lane(make(1, [x])), [lane(make(2, [y]))]),
      'admit',
      'serialize',
    );
  }
});
const a = '.github/workflows/a.yml',
  b = '.github/workflows/b.yml';
const flow = (job = '', on = 'workflow_dispatch', cmd = 'echo ok') =>
  'on: ' +
  on +
  '\njobs:\n  build:\n    runs-on: ubuntu-latest\n    ' +
  job +
  '\n    steps:\n      - run: ' +
  cmd +
  '\n';
function tree(data: Record<string, string>): Tree {
  return {
    files: Object.keys(data),
    read: (f) => {
      assert.ok(f in data);
      return data[f];
    },
  };
}
function workflows(
  first: string,
  second: string,
  extra: Record<string, string> = {},
) {
  const t = tree({ [a]: first, [b]: second, ...extra });
  return compare(lane(make(1, [a]), t), [lane(make(2, [b]), t)]);
}
test('distinct workflows, same file, and hardening file are separate cases', () => {
  const r = workflows(flow(), flow());
  check(r, 'admit');
  assert.equal(r.current.board[0].severity, 'hard_fail');
  assert.equal(r.current.singletonApprovalRequired, true);
  const t = tree({ [a]: flow() });
  check(compare(lane(make(1, [a]), t), [lane(make(2, [a]), t)]), 'serialize');
  check(
    compare(lane(make(1, [a]), t), [
      lane(make(2, ['scripts/ops/workflow-hardening.test.ts'])),
    ]),
    'admit',
    'serialize',
  );
});
for (const [name, x, y] of [
  ['environment', flow('environment: staging'), flow('environment: staging')],
  ['group', flow('concurrency: fixed'), flow('concurrency: { group: fixed }')],
  [
    'call',
    'on: workflow_dispatch\njobs:\n  reuse:\n    uses: ./' + b,
    flow('', 'workflow_call'),
  ],
  [
    'secret',
    flow('env: { X: "${{ secrets.DEPLOY_KEY }}" }'),
    flow('env: { Y: "${{ secrets.SSH_HOST }}" }'),
  ],
  ['trigger', flow('', '{ push: { branches: [main] } }'), flow('', 'push')],
  [
    'write',
    flow('permissions: { contents: write }'),
    flow('permissions: write-all'),
  ],
  [
    'script',
    flow('', 'workflow_dispatch', 'node scripts/x.js'),
    flow('', 'workflow_dispatch', 'node scripts/x.js'),
  ],
  ['test', flow(), flow()],
]) {
  test('workflow surface ' + name, () => {
    const r = workflows(
      x,
      y,
      name === 'test' ? { 'scripts/a.test.ts': 'a.yml and b.yml' } : {},
    );
    check(r, 'admit', 'serialize');
    assert.ok(r.integration.reasons.includes('shared_' + name));
  });
}
test('caller surfaces propagate through nested local reusable jobs', () => {
  const c = '.github/workflows/c.yml';
  const caller =
    'on: workflow_dispatch\njobs:\n  reuse:\n    uses: ./' +
    a +
    '\n  run:\n    environment: stage\n    runs-on: ubuntu-latest\n    steps: []';
  check(
    workflows(flow('', 'workflow_call'), flow('environment: stage'), {
      [c]: caller,
    }),
    'admit',
    'serialize',
  );
});
test('incomplete workflow information always blocks', () => {
  for (const text of [
    '[bad',
    flow('environment: ${{ inputs.env }}'),
    flow('concurrency: ${{ github.ref }}'),
    flow('strategy: { matrix: { a: [0] } }'),
    flow('env: { X: "${{ secrets.UNCLASSIFIED }}" }'),
    'on: push\njobs:\n  ref:\n    uses: other/repo/.github/workflows/x.yml@main',
  ]) {
    check(workflows(text, flow()), 'unknown');
  }
  check(compare(incoming, [prior], { unknown: true }), 'unknown');
});
test('PR draft privilege makes the push shared', () => {
  for (const on of ['pull_request', 'pull_request_target']) {
    const x = lane(
      make(1, [a]),
      tree({ [a]: flow('environment: staging', on) }),
    );
    check(compare(x, []), 'admit');
    check(compare(x, [], { pushed: true }), 'serialize');
  }
});
const idle: Sample = {
  slots: 0,
  available: 6 * 1024 ** 3,
  at: time,
  staging: 'idle',
  closeout: 'idle',
  provisional: true,
};
test('pressure waits only for heavy work; staging and closeout wait only for integration', () => {
  for (const change of [{ slots: 1 }, { available: 123 }]) {
    const s = { ...idle, ...change };
    check(compare(incoming, [], { sample: s }), 'admit');
    check(compare(incoming, [], { sample: s, heavy: true }), 'hold');
  }
  for (const k of ['staging', 'closeout'])
    check(
      compare(incoming, [], { sample: { ...idle, [k]: 'busy' } }),
      'admit',
      'hold',
    );
  check(
    compare(incoming, [lane(make(2, ['src/9.ts']))], {
      heavy: true,
      sample: { ...idle, slots: 2 },
    }),
    'serialize',
  );
  check(
    compare(incoming, [lane(make(2, ['src/9.ts']))], { unknown: true }),
    'unknown',
  );
});
const sha = 'a'.repeat(40);
function event(n: number): Event {
  const start = make(n);
  return {
    start,
    kind: 'standard',
    commit: n.toString(16).repeat(40),
    end: Date.parse(time) + 60000,
    actual: start.file_scope_lock,
    final: start.file_scope_lock,
  };
}
test('standard, combined, missing and readmission records retain source scopes', () => {
  const e = event(1),
    id = e.start.issue_id;
  const commit = (title: string, h = sha) => ({
    sha: h,
    commit: { message: 'chore(lanes): ' + id + ' ' + title },
  });
  const standard = commit('lane manifest and sync metadata');
  const readmit = commit('existing branch readmission metadata', e.commit);
  const combined = commit('work order, lane manifest and sync metadata');
  assert.deepEqual(
    starts(id, [standard, readmit], () => e.start).records.map((r) => r.kind),
    ['standard', 'readmission'],
  );
  assert.equal(
    starts(id, [combined], () => e.start).records[0].kind,
    'combined',
  );
  assert.equal(starts(id, [standard], () => null).records.length, 0);
  assert.deepEqual(
    starts(id, [standard], () => ({ ...e.start, file_scope_lock: [] })).missing,
    [sha],
  );
  const second = { ...event(2), kind: 'combined' as const };
  const input = [
    { ...e, actual: second.actual, final: [...e.final, ...second.final] },
    second,
  ];
  const r = report(input, 0, ['WORK-2026122003']);
  assert.deepEqual(r, report(input, 0, ['WORK-2026122003']));
  assert.deepEqual(r.summary.widened, [id]);
  assert.equal(r.summary.misses.length, 1);
  assert.equal(r.decisions.length, 2);
  assert.equal(r.coverage.found, 3);
  assert.equal(r.coverage.standard, 1);
  assert.equal(r.coverage.alternate, 1);
  assert.equal(r.decisions[1].pressure, 'not_recorded');
  assert.equal(
    report(input, 0, [], [], new Map(), true).decisions[1].authoring.outcome,
    'unknown',
  );
});
test('optional PASS enriches without changing outcomes and samples expire', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const e = event(1);
  assert.equal(tokenFor(e, [dir]), undefined);
  const f = path.join(dir, '.out/ops/preflight', e.start.branch + '.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const token = { generated_at: time, origin_main_sha: sha };
  fs.writeFileSync(
    f,
    JSON.stringify({ ...token, ...e.start, status: 'pass', extra: 'private' }),
  );
  assert.deepEqual(tokenFor(e, [dir]), token);
  const withToken = report(
    [e],
    0,
    [],
    [],
    new Map([[e.start.issue_id, token]]),
  );
  assert.deepEqual(withToken.decisions[0], {
    ...report([e], 0, []).decisions[0],
    token,
  });
  assert.equal(
    nearest(time, [
      { ...idle, at: new Date(Date.parse(time) + 120001).toISOString() },
    ]),
    undefined,
  );
  assert.equal(
    nearest(time, [
      { ...idle, at: new Date(Date.parse(time) - 120000).toISOString() },
      idle,
    ]),
    idle,
  );
  assert.equal(sample([dir], 'idle', 'busy').closeout, 'busy');
});
test('concurrent collectors append only complete unique records', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collect-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const d = report([event(1)], 0, []).decisions;
  const child = promisify(execFile);
  await Promise.all(
    [0, 1].map((n) =>
      child(process.execPath, [
        '--import',
        'tsx',
        '-e',
        'const {append}=require("./scripts/ops/capacity-shadow.ts");append(' +
          JSON.stringify(dir) +
          ',"decisions",Array.from({length:100},(_,i)=>({...' +
          JSON.stringify(d[0]) +
          ',id:String(' +
          n +
          '*50+i)})))',
      ]),
    ),
  );
  const records = () =>
    fs
      .readFileSync(path.join(dir, 'decisions.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  assert.equal(records().length, 150);
  assert.equal(new Set(records().map((r) => r.id)).size, 150);
  assert.equal(append(dir, 'decisions', d), 1);
  assert.equal(append(dir, 'decisions', d), 0);
  assert.deepEqual(records().at(-1), d[0]);
});
test('readmission gaps block guesses, parked intervals release capacity', () => {
  const x = event(1),
    y = event(2);
  y.start.started_at = new Date(Date.parse(time) + 1000).toISOString();
  const prior = { ...x, gapBeforeReadmission: true };
  assert.equal(
    report([prior, y], 0, []).decisions[1].authoring.outcome,
    'admit',
  );
  y.start.file_scope_lock = x.start.file_scope_lock;
  const paused = {
    ...prior,
    transitions: [{ at: Date.parse(time), status: 'parked' as const }],
  };
  assert.equal(
    report([prior, y], 0, []).decisions[1].authoring.outcome,
    'unknown',
  );
  assert.deepEqual(report([paused, y], 0, []).decisions[1].active, []);
  const again = { ...x, kind: 'readmission' as const, commit: sha };
  const r = report([prior, again], 0, []);
  assert.equal(r.coverage.found, 1);
  assert.equal(r.coverage.alternate, 1);
  assert.equal(r.summary.merged_with_changes, 1);
});
test('singleton alone and missing signal cases', () => {
  check(
    compare(lane(make(1, ['x'], 'data-canonical')), [
      lane(make(2, ['y'], 'data-canonical')),
    ]),
    'serialize',
  );
  check(compare(lane(make(3, ['x'], 'verification')), []), 'serialize');
  check(
    compare(incoming, [], { sample: { ...idle, slots: null }, heavy: true }),
    'unknown',
  );
  check(
    compare(incoming, [], { sample: { ...idle, staging: 'unknown' } }),
    'admit',
    'unknown',
  );
});
test('routine setup and run-scoped tokens do not imply a shared project script', () => {
  const token = 'env: { T: "${{ secrets.GITHUB_TOKEN }}" }';
  for (const command of ['pnpm install', 'pnpm exec eslint']) {
    const x = flow(token, 'pull_request', command);
    check(workflows(x, x), 'admit');
  }
  check(
    workflows(
      flow('', 'workflow_dispatch', 'pnpm run test:ops'),
      flow('', 'workflow_dispatch', 'pnpm run test:ops'),
    ),
    'admit',
    'serialize',
  );
});
test('only overlapping gaps block and heavy work has a separate answer', () => {
  const t = Date.parse(time);
  const assess = (from: number) =>
    report(
      [event(1)],
      0,
      ['WORK-2026122009'],
      [{ ...idle, slots: 1 }],
      new Map(),
      false,
      [{ from, to: t + 10 }],
    ).decisions[0];
  assert.equal(assess(t + 1).authoring.outcome, 'admit');
  assert.equal(assess(t + 1).heavy_work.authoring.outcome, 'hold');
  assert.equal(assess(t - 1).authoring.outcome, 'unknown');
});
