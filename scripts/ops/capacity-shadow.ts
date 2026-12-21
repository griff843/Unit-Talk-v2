/**
 * Offline comparison only. Neither candidate nor replay is an admission receipt.
 * pnpm exec tsx scripts/ops/capacity-shadow.ts replay --main <sha> --since YYYY-MM-DD
 * collect --since YYYY-MM-DD | sample [--staging busy|idle] [--closeout busy|idle]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parse } from 'yaml';
import { checkConcurrencyLimits } from './concurrency-rules.js';
import {
  loadConcurrencyConfig,
  getEffectiveConfig,
} from './concurrency-config.js';
import { isSingletonPath } from './lane-start.js';
import {
  detectTierCConflict,
  isTierCPath,
  TIER_C_PATH_PATTERNS,
} from './merge-risk.js';
import { CONTROL_CHECKOUT_ROOT, readAllLeases } from './lease-registry.js';
import { inspectSlot, verifySemaphoreDir } from './verify-semaphore.js';
import {
  issueIdFromBranchName,
  activeManifestOverlap,
  pathsOverlap,
  resolveActiveLaneManifests,
  readManifestAtRef,
  type CanonicalLaneType,
  type LaneManifest,
  type LaneExecutor,
} from './shared.js';

type MapValue = Record<string, unknown>;
function object(x: unknown): x is MapValue {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}
const unique = (a: string[]) => [...new Set(a)].sort();
const workflowDir = '.github/workflows/';
const isFlow = (f: string) => f.startsWith(workflowDir) && /\.ya?ml$/.test(f);
const hardening = 'scripts/ops/workflow-hardening.test.ts';
export interface Tree {
  files: string[];
  read: (name: string) => string;
}
type Surface = {
  keys: Set<string>;
  unknown: boolean;
  unsafePush: boolean;
  production: boolean;
};
function blank(): Surface {
  return {
    keys: new Set(),
    unknown: false,
    unsafePush: false,
    production: false,
  };
}
function secretClass(s: string) {
  if (/DEPLOY|PRODUCTION_HOST|SSH_|VPS_|SERVER_HOST|HOST_KEY/.test(s))
    return 'deploy';
  if (/SUPABASE|DATABASE|POSTGRES|(^|_)DB_|PGPASSWORD/.test(s))
    return 'database';
  if (/DISCORD/.test(s)) return 'discord';
  if (/ALERT|SLACK|PAGERDUTY|SENTRY/.test(s)) return 'alert';
  if (
    [
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'CODECOV_TOKEN',
      'LINEAR_API_TOKEN',
      'NPM_TOKEN',
    ].includes(s)
  )
    return s;
  return null;
}
function inspectWorkflow(text: string) {
  const doc: unknown = parse(text, { uniqueKeys: true, maxAliasCount: 25 });
  if (!object(doc) || !object(doc.jobs) || !doc.on)
    throw Error('invalid workflow');
  const s = blank(),
    calls: string[] = [];
  const events = object(doc.on)
    ? doc.on
    : Object.fromEntries([doc.on].flat().map((k) => [String(k), null]));
  const pr = 'pull_request' in events || 'pull_request_target' in events;
  for (const trigger of [
    'push',
    'schedule',
    'workflow_run',
    'repository_dispatch',
  ]) {
    if (!(trigger in events)) continue;
    const cfg = events[trigger];
    if (trigger === 'push' && object(cfg)) {
      if (
        Array.isArray(cfg.branches) &&
        cfg.branches.every(
          (b) => typeof b === 'string' && /^[\w/-]+$/.test(b) && b !== 'main',
        )
      )
        continue;
      if (
        Array.isArray(cfg['branches-ignore']) &&
        cfg['branches-ignore'].includes('main')
      )
        continue;
    }
    s.keys.add('trigger:' + trigger);
  }
  let privileged = false;
  const addName = (kind: string, value: unknown) => {
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      value.includes('$' + '{{')
    ) {
      s.unknown = true;
      return;
    }
    s.keys.add(kind + ':' + value.toLowerCase());
    if (kind === 'environment') {
      privileged = true;
      if (value.toLowerCase() === 'production') s.production = true;
    }
  };
  for (const item of [doc, ...Object.values(doc.jobs)]) {
    if (!object(item)) throw Error('invalid job');
    if (object(item.strategy) && 'matrix' in item.strategy) s.unknown = true;
    if ('environment' in item)
      addName(
        'environment',
        object(item.environment) ? item.environment.name : item.environment,
      );
    if ('concurrency' in item)
      addName(
        'group',
        object(item.concurrency) ? item.concurrency.group : item.concurrency,
      );
    if (
      item.permissions === 'write-all' ||
      (object(item.permissions) &&
        Object.values(item.permissions).includes('write'))
    ) {
      s.keys.add('write:repository');
      privileged = true;
    }
    if (
      item.permissions &&
      JSON.stringify(item.permissions).includes('$' + '{{')
    )
      s.unknown = true;
    if (item.uses) {
      if (
        typeof item.uses !== 'string' ||
        !item.uses.startsWith('./' + workflowDir) ||
        !isFlow(item.uses.slice(2))
      )
        s.unknown = true;
      else calls.push(item.uses.slice(2));
    }
    if (item.secrets === 'inherit') s.unknown = true;
    if (Array.isArray(item.steps))
      for (const step of item.steps) {
        if (!object(step)) throw Error('invalid step');
        if (typeof step.uses === 'string' && step.uses.startsWith('./'))
          s.keys.add('script:' + step.uses.slice(2));
        if (typeof step.run !== 'string') continue;
        for (const m of step.run.matchAll(
          /(?:^|[\s"'=])(?:\.\/)?([\w./-]+\.(?:[cm]?[jt]s|sh|py|ps1|bash))\b/gm,
        ))
          s.keys.add('script:' + m[1]);
        for (const m of step.run.matchAll(
          /\b(?:npm run|pnpm|yarn)\s+(?:run\s+)?([\w:-]+)/g,
        ))
          if (!['install', 'exec', 'dlx', 'add', 'fetch', 'run'].includes(m[1]))
            s.keys.add('script:' + m[1]);
      }
  }
  const data = JSON.stringify(doc);
  if (/\bsecrets\s*\[/.test(data) || /\bsecrets\s*[\s)}]/.test(data))
    s.unknown = true;
  for (const [, name] of data.matchAll(/\bsecrets\.([A-Za-z0-9_]+)/gi)) {
    const cls = secretClass(name.toUpperCase());
    if (!cls) s.unknown = true;
    else if (cls !== 'GITHUB_TOKEN') s.keys.add('secret:' + cls);
    if (cls === 'deploy') s.production = true;
    if (cls !== 'GITHUB_TOKEN') privileged = true;
  }
  return { s, pr, privileged, calls };
}

// Both directions matter: a change to a reusable job can affect all its callers.
export function surface(files: string[], tree?: Tree): Surface {
  const result = blank();
  const selected = files.filter((f) => f.startsWith(workflowDir));
  if (!selected.length) return result;
  if (!tree) return { ...result, unknown: true };
  try {
    const queue = tree.files.filter(
      (f) => isFlow(f) && selected.some((x) => pathsOverlap(f, x)),
    );
    if (selected.some((f) => !queue.some((x) => pathsOverlap(x, f))))
      result.unknown = true;
    const names = tree.files.filter(isFlow);
    const texts = new Map(names.map((f) => [f, tree.read(f)]));
    const seen = new Set<string>();
    let pr = false,
      privileged = false;
    for (const file of queue) {
      if (seen.has(file)) continue;
      seen.add(file);
      const {
        s,
        calls,
        pr: p,
        privileged: h,
      } = inspectWorkflow(texts.get(file) ?? '');
      pr ||= p;
      privileged ||= h;
      result.unknown ||= s.unknown;
      result.production ||= s.production;
      for (const k of s.keys) result.keys.add(k);
      result.keys.add('call:' + file);
      for (const target of calls) queue.push(target);
      for (const [other, text] of texts)
        if (text.includes('./' + file)) queue.push(other);
    }
    for (const f of tree.files.filter((x) =>
      /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(x),
    )) {
      const text = tree.read(f);
      if ([...seen].some((name) => text.includes(path.posix.basename(name))))
        result.keys.add('test:' + f);
    }
    result.unsafePush = pr && privileged;
  } catch {
    result.unknown = true;
  }
  return result;
}

export type Start = LaneManifest & {
  executor: LaneExecutor;
  lane_type: CanonicalLaneType;
};
type Lane = { manifest: Start; surface: Surface };
export function lane(m: Start, tree?: Tree): Lane {
  return { manifest: m, surface: surface(m.file_scope_lock, tree) };
}
type Activity = 'busy' | 'idle' | 'unknown';
export type Sample = {
  at: string;
  available: number | null;
  slots: number | null;
  staging: Activity;
  closeout: Activity;
  provisional: true;
};
type Observation = {
  sample?: Sample;
  unknown?: boolean;
  heavy?: boolean;
  pushed?: boolean;
};
type Outcome = 'admit' | 'hold' | 'serialize' | 'unknown';
const advisory = new Set([
  'claude_cap_exceeded',
  'codex_cap_exceeded',
  'hygiene_type_cap_exceeded',
  'governance_type_cap_exceeded',
]);
const normalize = (f: string) => f.replaceAll('\\', '/').replace(/^\.\//, '');
function resources(l: Lane) {
  const tags = new Set<string>();
  let uncovered = false;
  if (l.surface.production) tags.add('production');
  for (const raw of l.manifest.file_scope_lock) {
    const f = normalize(raw);
    if (
      f.startsWith('supabase/migrations/') ||
      f === 'packages/db/src/database.types.ts'
    )
      tags.add('schema');
    else if (
      ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'].includes(f)
    )
      tags.add('dependencies');
    else if (/^packages\/(contracts|domain)\/src\//.test(f))
      tags.add('contracts');
    else if (f === hardening) tags.add('workflow-tests');
    else if (f.startsWith('deploy/')) tags.add('production');
    else if (f.startsWith(workflowDir)) tags.add('workflow');
    else if (
      f.startsWith('scripts/ops/') &&
      TIER_C_PATH_PATTERNS.some((p) => p.test(f))
    )
      tags.add('control');
    else if (isSingletonPath(f) || isTierCPath(f)) uncovered = true;
    if (/^(apps|packages)\//.test(f)) tags.add('app-or-package');
  }
  return { tags, uncovered };
}
export function conflicts(a: Lane, b: Lane) {
  const x = resources(a).tags,
    y = resources(b).tags;
  const hits: string[] = [];
  for (const k of x)
    if (!['workflow', 'app-or-package'].includes(k) && y.has(k)) hits.push(k);
  for (const [p, q] of [
    [x, y],
    [y, x],
  ]) {
    if (p.has('contracts') && q.has('app-or-package')) hits.push('contracts');
    if (p.has('workflow-tests') && q.has('workflow'))
      hits.push('workflow-tests');
  }
  for (const k of a.surface.keys)
    if (b.surface.keys.has(k)) hits.push('shared_' + k.split(':')[0]);
  return unique(hits);
}
function malformed(files: string[]) {
  return (
    !files.length ||
    files.some(
      (f) =>
        !f ||
        /(^|\/)\.\.(\/|$)|^\//.test(f) ||
        /[*?]/.test(f.replace(/\/\*\*$/, '')),
    )
  );
}
export function compare(incoming: Lane, others: Lane[], obs: Observation = {}) {
  const m = incoming.manifest,
    files = m.file_scope_lock;
  const active = others.map((a) => a.manifest);
  const config = getEffectiveConfig(
    loadConcurrencyConfig(),
    new Date(m.started_at),
  );
  const check = (ls: Start[]) =>
    checkConcurrencyLimits(ls, m.lane_type, m.executor, config, {
      fileScopeLock: files,
      verificationTarget: m.verification_target,
    }).map((v) => v.code);
  const violations = check(active);
  const matches = active
    .filter((a) => activeManifestOverlap(m.issue_id, files, [a]))
    .map((a) => a.issue_id);
  const current = {
    reasons: unique([
      ...violations,
      ...(matches.length ? ['file_overlap'] : []),
    ]),
    overlap: matches,
    singletonApprovalRequired: files.some(isSingletonPath),
    board: detectTierCConflict([...active, m]).map((c) => ({
      code: c.code,
      lanes: c.lanes,
      severity: c.severity,
    })),
  };
  const issues: {
    outcome: Outcome;
    code: string;
    stage: 'both' | 'integration';
  }[] = [];
  const add = (
    outcome: Outcome,
    code: string,
    stage: 'both' | 'integration' = 'both',
  ) => issues.push({ outcome, code, stage });
  if (
    obs.unknown ||
    [incoming, ...others].some(
      (l) => l.surface.unknown || malformed(l.manifest.file_scope_lock),
    )
  )
    add('unknown', 'incomplete_inputs');
  if (matches.length) add('serialize', 'file_overlap');
  for (const v of violations) if (!advisory.has(v)) add('serialize', v);
  if ([incoming, ...others].some((l) => resources(l).uncovered))
    add('serialize', 'unclassified_protected_path');
  for (const other of others)
    for (const k of conflicts(incoming, other))
      add('serialize', k, 'integration');
  if (obs.pushed && incoming.surface.unsafePush)
    add('serialize', 'shared_push');
  const s = obs.sample;
  if (s) {
    if (obs.heavy) {
      if (
        s.slots == null ||
        s.available == null ||
        !Number.isFinite(s.slots) ||
        !Number.isFinite(s.available)
      )
        add('unknown', 'missing_pressure');
      else if (s.available < 4 * 1024 ** 3 || s.slots > 0)
        add('hold', 'machine_pressure');
    }
    if (s.staging === 'busy' || s.closeout === 'busy')
      add('hold', 'integration_busy', 'integration');
    else if (s.staging !== 'idle' || s.closeout !== 'idle')
      add('unknown', 'integration_unknown', 'integration');
  }
  const decide = (integration: boolean) => {
    const relevant = issues.filter((x) => integration || x.stage === 'both');
    const outcome =
      (['unknown', 'serialize', 'hold'] as const).find((v) =>
        relevant.some((x) => x.outcome === v),
      ) ?? 'admit';
    return { outcome, reasons: unique(relevant.map((x) => x.code)) };
  };
  return { current, authoring: decide(false), integration: decide(true) };
}

type Commit = {
  sha: string;
  commit: { message: string; committer?: { date: string } };
};
const date = (s: string) => Date.parse(s);
const sha = (s: string) => /^[0-9a-f]{40}$/.test(s);
const validId = (s: string) => /^(WORK|UTV2)-\d+$/.test(s);
type RecordKind = 'standard' | 'readmission' | 'combined';
type Transition = { at: number; status: LaneManifest['status'] };
export type Admission = {
  start: Start;
  kind: RecordKind;
  commit: string;
  transitions?: Transition[];
};
const required = (m: LaneManifest): m is Start =>
  validId(m.issue_id) &&
  ['codex-cli', 'codex-cloud', 'claude'].includes(m.executor ?? '') &&
  [
    'hygiene',
    'governance',
    'delivery-ui',
    'runtime',
    'migration',
    'data-canonical',
    'modeling',
    'verification',
  ].includes(m.lane_type) &&
  Number.isFinite(date(m.started_at)) &&
  Array.isArray(m.file_scope_lock) &&
  m.file_scope_lock.length > 0 &&
  m.file_scope_lock.every((x) => typeof x === 'string' && x.length > 0);

export function starts(
  id: string,
  commits: Commit[],
  read: (sha: string) => LaneManifest | null,
) {
  const records: Admission[] = [],
    missing: string[] = [];
  for (const c of commits) {
    if (!sha(c.sha)) throw Error('bad commit');
    const title = c.commit.message.split('\n')[0];
    const kind = title.startsWith(
      'chore(lanes): ' + id + ' lane manifest and sync metadata',
    )
      ? 'standard'
      : title.includes('existing branch readmission metadata')
        ? 'readmission'
        : 'combined';
    const previous = records.at(-1);
    if (kind === 'combined') {
      if (previous) {
        if (title.startsWith('chore(lanes):') && title.includes(id)) {
          const next = read(c.sha);
          const at = date(c.commit.committer?.date ?? '');
          if (next?.issue_id === id && Number.isFinite(at))
            (previous.transitions ??= []).push({ at, status: next.status });
        }
        continue;
      }
      if (
        commits.some((x) =>
          x.commit.message.startsWith(
            'chore(lanes): ' + id + ' lane manifest and sync metadata',
          ),
        )
      )
        continue;
    }

    const entry = read(c.sha);
    if (!entry) {
      if (kind !== 'combined') missing.push(c.sha);
      continue;
    }
    if (!required(entry) || entry.issue_id !== id) {
      missing.push(c.sha);
      break;
    }

    if (!records.some((r) => r.commit === c.sha))
      records.push({ start: entry, kind, commit: c.sha });
  }
  return { records, missing };
}
type Period = {
  end: number;
  actual: string[];
  final: string[];
  tree?: Tree;
  open?: boolean;
  incomplete?: boolean;
  gapBeforeReadmission?: boolean;
};
export type Event = Admission & Period;
type Token = { origin_main_sha: string; generated_at: string };
export function nearest(start: string, samples: Sample[]): Sample | undefined {
  const ms = date(start);
  return samples
    .filter((x) => Math.abs(ms - date(x.at)) <= 120000)
    .sort((a, b) => Math.abs(ms - date(a.at)) - Math.abs(ms - date(b.at)))[0];
}
function outside(files: string[], scope: string[]) {
  return files.filter((f) => !scope.some((x) => pathsOverlap(x, f)));
}
function mergedLane(e: Event) {
  return lane({ ...e.start, file_scope_lock: e.actual }, e.tree);
}
export function report(
  events: Event[],
  since: number,
  missing: string[],
  samples: Sample[] = [],
  tokens = new Map<string, Token>(),
  unknown = false,
  gaps: { from: number; to: number }[] = [],
) {
  const sorted = events
    .slice()
    .sort(
      (a, b) =>
        date(a.start.started_at) - date(b.start.started_at) ||
        a.commit.localeCompare(b.commit),
    );
  const prepared = sorted.map((e) =>
    lane({ ...e.start, status: 'in_progress' }, e.tree),
  );
  const decisions: (ReturnType<typeof compare> & {
    id: string;
    commit: string;
    kind: RecordKind;
    at: string;
    head: string;
    scope_widened: boolean;
    gap_before_next_start: boolean;
    transitions: Transition[];
    active: string[];
    current_if_waiting: string[];
    pressure: Sample | 'not_recorded';
    token: Token | null;
    evidence: string;
    leases: string;
    provisional: true;
    draft: ReturnType<typeof compare>['authoring'];
    heavy_work: Pick<ReturnType<typeof compare>, 'authoring' | 'integration'>;
    possible_active: string[];
  })[] = [];
  const pairs = [],
    escapes = [],
    misses = [];
  let overlaps = 0,
    peak = 0,
    workflowLanes = 0,
    alsoTest = 0,
    bothProtected = 0;
  for (const [i, e] of sorted.entries()) {
    const m = e.start,
      time = date(m.started_at);
    if (time < since) continue;
    const statusAt = (x: Event) =>
      x.transitions?.filter((t) => t.at <= time).at(-1)?.status;
    const earlier = sorted
      .slice(0, i)
      .map((x, j) => ({ x, j }))
      .filter(
        ({ x }) =>
          x.start.issue_id !== m.issue_id &&
          x.end > time &&
          statusAt(x) !== 'parked',
      );
    const active = earlier.map(({ j, x }) =>
      statusAt(x) === 'in_review'
        ? {
            ...prepared[j],
            manifest: { ...prepared[j].manifest, status: 'in_review' as const },
          }
        : prepared[j],
    );
    const sample = nearest(m.started_at, samples);
    // A start can be certain even if a prior lane later needed readmission.
    const uncertain = (x: Event) =>
      !!x.incomplete ||
      !!(
        x.gapBeforeReadmission &&
        time > (x.transitions?.at(-1)?.at ?? date(x.start.started_at))
      );
    const certain = active.filter((_, n) => !uncertain(earlier[n].x));
    const assess = (extra: Observation = {}) => {
      const obs = {
        sample,
        ...extra,
        unknown:
          unknown ||
          !!e.incomplete ||
          gaps.some((g) => g.from <= time && time < g.to),
      };
      const withAll = compare(prepared[i], active, obs);
      if (certain.length === active.length) return withAll;
      const without = compare(prepared[i], certain, obs);
      for (const key of ['authoring', 'integration'] as const) {
        if (withAll[key].outcome !== without[key].outcome)
          withAll[key] = {
            outcome: 'unknown',
            reasons: unique([...withAll[key].reasons, 'uncertain_interval']),
          };
      }
      return withAll;
    };
    const result = assess();
    const draft = assess({ pushed: true }).authoring;
    const heavy = assess({ heavy: true });
    const lower = compare(
      prepared[i],
      active.map((a) => ({
        ...a,
        manifest: { ...a.manifest, status: 'in_review' },
      })),
    );
    const token = tokens.get(e.commit) ?? tokens.get(m.issue_id);
    const id = m.issue_id;
    const widened = outside(e.final, m.file_scope_lock);
    const changedOutside = outside(e.actual, m.file_scope_lock);
    if (changedOutside.length)
      escapes.push({ id, count: changedOutside.length });
    if (e.actual.some(isFlow) && !decisions.some((d) => d.id === id)) {
      workflowLanes++;
      if (e.actual.includes(hardening)) alsoTest++;
    }
    peak = Math.max(peak, earlier.length + 1);
    for (const { x, j } of earlier) {
      if (!e.actual.length || !x.actual.length) continue;
      overlaps++;
      if (e.actual.some(isTierCPath) && x.actual.some(isTierCPath))
        bothProtected++;
      const common = e.actual.filter((f) => x.actual.includes(f));
      const surfaces =
        e.actual.some(isFlow) && x.actual.some(isFlow)
          ? conflicts(mergedLane(e), mergedLane(x))
          : [];
      if (!common.length && !surfaces.length) continue;
      const pairResult = compare(prepared[i], [prepared[j]], {
        unknown: uncertain(x) || !!e.incomplete,
      });
      const pair = {
        first: x.start.issue_id,
        second: id,
        first_commit: x.commit,
        second_commit: e.commit,
        uncertain: uncertain(x) || !!e.incomplete,
        common,
        surfaces,
        current: pairResult.current,
        authoring: pairResult.authoring,
        integration: pairResult.integration,
      };
      pairs.push(pair);
      if (
        pairResult.integration.outcome === 'admit' ||
        (common.length && pairResult.authoring.outcome === 'admit')
      )
        misses.push(pair);
    }
    decisions.push({
      id,
      commit: e.commit,
      kind: e.kind,
      at: m.started_at,
      head: e.open ? 'pr_head' : 'approximate_head',
      draft,
      heavy_work: {
        authoring: heavy.authoring,
        integration: heavy.integration,
      },
      possible_active: earlier
        .filter(({ x }) => uncertain(x))
        .map(({ x }) => x.start.issue_id),
      transitions: e.transitions ?? [],
      gap_before_next_start: !!e.gapBeforeReadmission,
      scope_widened: widened.length > 0,
      active: active.map((a) => a.manifest.issue_id),
      ...result,
      current_if_waiting: lower.current.reasons,
      pressure: sample ?? 'not_recorded',
      token: token ?? null,
      evidence: 'conditional',
      leases: 'not_recorded',
      provisional: true,
    });
  }
  const ids = unique(decisions.map((d) => d.id));
  const standard = new Set(
    decisions.filter((d) => d.kind === 'standard').map((d) => d.id),
  );
  return {
    coverage: {
      found: new Set([...ids, ...missing]).size,
      unique_standard: standard.size,
      only_alternate: ids.length - standard.size,
      uncertain_intervals: unique(
        events
          .filter((e) => e.incomplete || e.gapBeforeReadmission)
          .map((e) => e.start.issue_id),
      ),
      standard: decisions.filter((d) => d.kind === 'standard').length,
      alternate: decisions.filter((d) => d.kind !== 'standard').length,
      no_start_record: unique(missing),
      with_token: decisions.filter((d) => d.token).length,
      with_sample: decisions.filter((d) => d.pressure !== 'not_recorded')
        .length,
      refused_or_abandoned: 'not_covered',
      unknown_board: unknown,
      incomplete_intervals: gaps.length,
    },
    summary: {
      merged_with_changes: unique(
        sorted
          .filter((e) => date(e.start.started_at) >= since && e.actual.length)
          .map((e) => e.start.issue_id),
      ).length,
      admissions_with_changes: sorted.filter(
        (e) => date(e.start.started_at) >= since && e.actual.length,
      ).length,
      without_changes: sorted
        .filter(
          (e) =>
            date(e.start.started_at) >= since && !e.open && !e.actual.length,
        )
        .map((e) => e.start.issue_id),
      pairs: overlaps,
      peak,
      bothProtected,
      workflowLanes,
      alsoTest,
      widened: unique(
        decisions.filter((d) => d.scope_widened).map((d) => d.id),
      ),
      escapes,
      pairs_with_overlap: pairs,
      misses,
      outcomes: Object.fromEntries(
        (['authoring', 'integration'] as const).map((k) => [
          k,
          Object.fromEntries(
            ['admit', 'hold', 'serialize', 'unknown'].map((v) => [
              v,
              decisions.filter((x) => x[k].outcome === v).length,
            ]),
          ),
        ]),
      ),
    },
    decisions,
  };
}

function git(...args: string[]) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
  }).trimEnd();
}
function gitTree(ref: string): Tree {
  const docs = git(
    'ls-tree',
    '-r',
    '--name-only',
    ref,
    '--',
    '.github/workflows',
  )
    .split('\n')
    .filter(isFlow);
  // Read tests referencing workflows once per tree instead of spawning a git process for each test.
  const tests = new Map<string, string>();
  try {
    const lines = git(
      'grep',
      '-I',
      '-n',
      '-E',
      '\\.ya?ml|workflow',
      '' + ref,
      '--',
      '*.test.*',
      '*.spec.*',
    );
    for (const line of lines.split('\n')) {
      const parts = line.match(/^[^:]+:([^:]+):\d+:(.*)$/);
      if (parts)
        tests.set(parts[1], (tests.get(parts[1]) ?? '') + '\n' + parts[2]);
    }
  } catch (err) {
    if ((err as { status?: number }).status !== 1) throw err;
  }
  return {
    files: [...docs, ...tests.keys()],
    read: (f) => tests.get(f) ?? git('show', ref + ':' + f),
  };
}
const repo = 'griff843/Unit-Talk-v2';
function get<T>(suffix: string): T {
  const out = execFileSync(
    'gh',
    ['api', '--method', 'GET', 'repos/' + repo + '/' + suffix],
    {
      encoding: 'utf8',
      maxBuffer: 24 * 1024 * 1024,
      timeout: 45000,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  return JSON.parse(out);
}
function pages<T>(suffix: string, limit = Infinity) {
  const rows: T[] = [];
  for (let page = 1; rows.length < limit; page++) {
    const batch = get<T[]>(
      suffix + (suffix.includes('?') ? '&' : '?') + 'per_page=100&page=' + page,
    );
    rows.push(...batch);
    if (batch.length < 100) break;
  }
  return rows;
}
const manifestPath = (id: string) => 'docs/06_status/lanes/' + id + '.json';
function atCommit(ref: string, file: string) {
  if (!sha(ref)) throw Error('invalid commit');
  try {
    return git('show', ref + ':' + file);
  } catch {
    // The PR may have been squash-merged and its source branch deleted.
    // Only request the exact blob of a commit listed by this PR.
    try {
      const blob = get<{ content: string }>('contents/' + file + '?ref=' + ref);
      return Buffer.from(blob.content, 'base64').toString('utf8');
    } catch (err) {
      if (String((err as { stderr?: string }).stderr).includes('404'))
        return null;
      throw Error('commit read failed');
    }
  }
}
function fromPr(id: string, pr: number) {
  const commits = pages<Commit>('pulls/' + pr + '/commits', 250);
  if (commits.length >= 250) throw Error('truncated PR');
  return starts(id, commits, (ref) => {
    const text = atCommit(ref, manifestPath(id));
    return text ? JSON.parse(text) : null;
  });
}
function checkouts() {
  return git('worktree', 'list', '--porcelain', '-z')
    .split('\0')
    .filter((x) => x.startsWith('worktree '))
    .map((x) => x.slice(9));
}
export function sample(
  dirs: string[],
  staging: Activity,
  closeout: Activity,
): Sample {
  let available: number | null = null,
    slots: number | null = 0;
  try {
    available =
      os.platform() === 'linux'
        ? Number(
            fs
              .readFileSync('/proc/meminfo', 'utf8')
              .match(/MemAvailable:\s+(\d+)/)?.[1],
          ) * 1024
        : os.freemem();
    if (!Number.isFinite(available)) available = null;
  } catch {
    available = null;
  }
  try {
    const roots = new Set<string>();
    for (const d of dirs) {
      fs.accessSync(d, fs.constants.R_OK);
      roots.add(
        path.join(d, '.out', 'ops', 'preflight', 'full-verify-semaphore'),
      );
    }
    roots.add(verifySemaphoreDir());
    const seen = new Set<string>();
    for (const dir of roots) {
      if (!fs.existsSync(dir)) continue;
      const real = fs.realpathSync(dir);
      if (seen.has(real)) continue;
      seen.add(real);
      for (const file of fs.readdirSync(dir)) {
        if (!/^slot-\d+$/.test(file)) continue;
        const slot = inspectSlot(dir, Number(file.slice(5)));
        if (slot.occupied) slots++;
      }
    }
  } catch {
    slots = null;
  }
  return {
    at: new Date().toISOString(),
    available,
    slots,
    staging,
    closeout,
    provisional: true,
  };
}

type Decision = ReturnType<typeof report>['decisions'][number];
const logDir = path.join(CONTROL_CHECKOUT_ROOT, '.out/ops/capacity-shadow');
function jsonLines<T>(s: string): T[] {
  return s
    .split('\n')
    .filter(Boolean)
    .map((x) => JSON.parse(x));
}
function ensureLogDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  if (fs.realpathSync(dir) !== path.resolve(dir))
    throw Error('log path must not be redirected');
}
// Linux flock is scoped to this open description. No lock file or edits to previous lines.
export function append(
  dir: string,
  name: 'decisions' | 'samples',
  values: (Decision | Sample)[],
) {
  ensureLogDir(dir);
  const fd = fs.openSync(
    path.join(dir, name + '.jsonl'),
    fs.constants.O_CREAT |
      fs.constants.O_RDWR |
      fs.constants.O_APPEND |
      fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    if (!fs.fstatSync(fd).isFile() || fs.fstatSync(fd).nlink !== 1)
      throw Error('unsafe log');
    execFileSync('flock', ['-x', '-w', '15', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
    });
    const previous = fs.readFileSync(fd, 'utf8');
    if (previous && !previous.endsWith('\n'))
      throw Error('incomplete previous line');
    const key = (d: Decision) => d.id + '/' + d.commit;
    const keys = new Set(
      name === 'decisions' ? jsonLines<Decision>(previous).map(key) : [],
    );
    let count = 0;
    for (const d of values) {
      if ('commit' in d) {
        if (keys.has(key(d))) continue;
        keys.add(key(d));
      }
      fs.writeFileSync(fd, JSON.stringify(d) + '\n');
      count++;
    }
    return count;
  } finally {
    fs.closeSync(fd);
  }
}
export function tokenFor(event: Event, dirs: string[]) {
  const { branch, issue_id: id } = event.start;
  if (
    !branch ||
    branch.includes('..') ||
    !/^[-\w./]+$/.test(branch) ||
    branch.startsWith('/')
  )
    return;
  for (const d of dirs) {
    try {
      const file = path.join(d, '.out/ops/preflight', branch + '.json');
      if (fs.realpathSync(file) !== file) continue;
      const token = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (
        token.issue_id === id &&
        token.branch === branch &&
        token.status === 'pass' &&
        sha(token.origin_main_sha) &&
        Number.isFinite(date(token.generated_at))
      )
        return {
          origin_main_sha: token.origin_main_sha,
          generated_at: token.generated_at,
        };
    } catch {
      continue;
    }
  }
}
function filesAt(ref: string) {
  return git('diff', '--name-only', ref + '^', ref)
    .split('\n')
    .filter(
      (f) => f && !/^(?:\.ops\/|docs\/06_status\/(?:lanes|proof)\/)/.test(f),
    );
}
function withTree(ref: string, files: string[]) {
  if (!files.some((f) => f.startsWith(workflowDir))) return;
  try {
    return gitTree(ref);
  } catch {
    return;
  }
}
type Pull = {
  number: number;
  head: { ref: string; sha: string };
  merged_at: string | null;
  merge_commit_sha: string | null;
  updated_at: string;
};
function currentBoard() {
  const pulls = pages<Pull>('pulls?state=open');
  const refs = new Map(pulls.map((p) => [p.head.ref, p.head.sha]));
  if (refs.size !== pulls.length) throw Error('ambiguous head');
  const lanes = resolveActiveLaneManifests({
    listOpenPullRequests: () =>
      pulls.map((p) => ({ number: p.number, headRefName: p.head.ref })),
    readManifestAtRef: (id, ref) =>
      readManifestAtRef(id, refs.get(ref) ?? '', {
        readManifestAtPath: (_id, sha, file) => {
          const text = atCommit(sha, file);
          return text ? JSON.parse(text) : null;
        },
      }),
  });
  return { pulls, lanes };
}

function history(main: string, since: number, live: boolean) {
  if (!sha(main) || !Number.isFinite(since)) throw Error('invalid arguments');
  git('merge-base', '--is-ancestor', main, 'origin/main');
  const events: Event[] = [],
    missing: string[] = [],
    failures: string[] = [],
    gaps: string[] = [];
  const intervals: { from: number; to: number }[] = [];
  const missingAt = (m: LaneManifest, end: number) => {
    missing.push(m.issue_id);
    const from = date(m.started_at);
    intervals.push({ from: Number.isFinite(from) ? from : -Infinity, to: end });
  };
  const items: {
    m: LaneManifest;
    ref: string;
    pr: number;
    end: number;
    open: boolean;
  }[] = [];
  const names = git(
    'ls-tree',
    '-r',
    '--name-only',
    main,
    '--',
    'docs/06_status/lanes',
  )
    .split('\n')
    .filter((f) => /\/(?:WORK|UTV2)-\d+\.json$/.test(f));
  // One git process for the immutable manifest snapshot.
  const blobs = execFileSync('git', ['cat-file', '--batch'], {
    input: names.map((n) => main + ':' + n + '\n').join(''),
    maxBuffer: 64 * 1024 * 1024,
  });
  let offset = 0;
  for (const name of names) {
    const nl = blobs.indexOf(10, offset);
    const size = Number(blobs.subarray(offset, nl).toString().split(' ')[2]);
    if (!Number.isFinite(size)) throw Error('unreadable manifest');
    const m: LaneManifest = JSON.parse(
      blobs.subarray(nl + 1, nl + 1 + size).toString(),
    );
    offset = nl + size + 2;
    if (!validId(m.issue_id) || !name.endsWith('/' + m.issue_id + '.json'))
      continue;
    const ref = m.commit_sha ?? '';
    let end = date(m.closed_at ?? '');
    if (!Number.isFinite(end) && m.status === 'merged' && sha(ref)) {
      try {
        end = date(git('show', '-s', '--format=%cI', ref));
      } catch {
        end = NaN;
      }
    }
    if (end < since) continue;
    if (!Number.isFinite(end)) {
      if (
        date(m.started_at) >= since ||
        (!Number.isFinite(date(m.started_at)) && m.status === 'merged')
      )
        gaps.push(m.issue_id);
      continue;
    }
    if (!m.closed_at) gaps.push(m.issue_id);
    const pr = Number(m.pr_url?.match(/\/pull\/(\d+)$/)?.[1]);
    if (!pr || !sha(ref)) {
      missingAt(m, end);
      continue;
    }
    items.push({ m, ref, pr, end, open: false });
  }
  let unknown = false;
  if (live) {
    try {
      const { pulls, lanes } = currentBoard();
      if (lanes.skippedPullRequests.length) unknown = true;
      for (const m of lanes.manifests) {
        const p = pulls.find((row) => row.head.ref === m.branch);
        if (!p) {
          if (m.status !== 'parked') {
            missingAt(m, Infinity);
          }
          continue;
        }
        if (m.status === 'parked') {
          gaps.push(m.issue_id);
          continue;
        }
        items.push({
          m,
          pr: p.number,
          ref: p.head.sha,
          end: Infinity,
          open: true,
        });
      }
      // A merged PR can still be awaiting closeout and absent from origin/main.
      for (let page = 1; ; page++) {
        const batch = get<Pull[]>(
          'pulls?state=closed&sort=updated&direction=desc&per_page=100&page=' +
            page,
        );
        for (const p of batch) {
          if (
            !p.merged_at ||
            date(p.merged_at) < since ||
            items.some((i) => i.pr === p.number)
          )
            continue;
          const id = issueIdFromBranchName(p.head.ref);
          if (!id || !validId(id)) continue;
          const text = atCommit(p.head.sha, manifestPath(id));
          if (!text) {
            unknown = true;
            missing.push(id);
            continue;
          }
          const m: LaneManifest = JSON.parse(text);
          if (m.issue_id !== id) {
            unknown = true;
            missing.push(id);
            continue;
          }
          gaps.push(id);
          items.push({
            m,
            pr: p.number,
            ref: p.head.sha,
            end: Infinity,
            open: true,
          });
          unknown = true;
        }
        if (
          batch.length < 100 ||
          date(batch[batch.length - 1].updated_at) < since
        )
          break;
      }
      const leases = readAllLeases();
      for (const l of leases) {
        if (l.status !== 'active' && l.status !== 'stale_reclaim_required')
          continue;
        const m = lanes.manifests.find(
          (x) => x.issue_id === l.issue_id && x.branch === l.branch,
        );
        if (!m) {
          unknown = true;
          continue;
        }
        if (l.status !== 'active' || !(date(l.expires_at) > Date.now()))
          intervals.push({
            from: date(m.started_at) || -Infinity,
            to: Infinity,
          });
      }
      for (const m of lanes.manifests) {
        if (
          m.status !== 'parked' &&
          !leases.some(
            (l) =>
              l.status === 'active' &&
              m.issue_id === l.issue_id &&
              l.branch === m.branch,
          )
        )
          intervals.push({
            from: date(m.started_at) || -Infinity,
            to: Infinity,
          });
      }
    } catch {
      unknown = true;
    }
  }
  for (const { m, pr, ref, end, open } of items) {
    const id = m.issue_id;
    try {
      const { records, missing: invalid } = fromPr(id, pr);
      if (!records.length || invalid.length) {
        missingAt(m, end);
        continue;
      }
      const actual = open ? [] : filesAt(ref);
      const tree = withTree(ref, [
        ...actual,
        ...records.flatMap((r) => r.start.file_scope_lock),
      ]);
      for (const [i, r] of records.entries()) {
        const until = records[i + 1]?.start.started_at;
        events.push({
          ...r,
          actual,
          final: m.file_scope_lock,
          tree,
          end: until ? date(until) : end,
          open,
          gapBeforeReadmission: !!until,
          incomplete:
            !open &&
            i === records.length - 1 &&
            m.started_at !== r.start.started_at,
        });
      }
    } catch {
      failures.push(id);
      missingAt(m, end);
    }
  }
  const tokens = new Map<string, Token>();
  let samples: Sample[] = [];
  if (live) {
    const dirs = checkouts();
    for (const e of events) {
      const token = tokenFor(e, dirs);
      if (token && date(token.generated_at) <= date(e.start.started_at))
        tokens.set(e.commit, token);
    }
    const file = path.join(logDir, 'samples.jsonl');
    if (fs.existsSync(file))
      samples = jsonLines<Sample>(fs.readFileSync(file, 'utf8'));
  }
  const result = report(
    events,
    since,
    missing,
    samples,
    tokens,
    unknown,
    intervals,
  );
  return {
    main,
    unresolved_intervals: unique(gaps),
    fetch_failures: unique(failures),
    ...result,
  };
}
function main() {
  const [mode, ...args] = process.argv.slice(2);
  function arg(flag: string) {
    const i = args.indexOf('--' + flag);
    return i < 0 ? undefined : args[i + 1];
  }
  if (mode === 'sample') {
    const activity = (k: string): Activity =>
      arg(k) === 'busy' ? 'busy' : arg(k) === 'idle' ? 'idle' : 'unknown';
    const row = sample(checkouts(), activity('staging'), activity('closeout'));
    append(logDir, 'samples', [row]);
    console.log(JSON.stringify(row));
    return;
  }
  if (mode !== 'collect' && mode !== 'replay') throw Error('unknown mode');
  const live = mode === 'collect';
  const since = arg('since') ?? (live ? '2026-11-20' : '');
  const ref = live ? git('rev-parse', 'origin/main') : (arg('main') ?? '');
  const result = history(ref, date(since), live);
  const appended = live ? append(logDir, 'decisions', result.decisions) : 0;
  console.log(JSON.stringify({ ...result, appended }));
}
if (require.main === module) {
  try {
    main();
  } catch {
    console.error(
      'Capacity comparison incomplete. Check inputs, local git objects and PR read access.',
    );
    process.exitCode = 1;
  }
}
