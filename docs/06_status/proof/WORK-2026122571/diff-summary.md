# WORK-2026122571 Diff Summary

Generated at: 2026-12-27T13:21:16.744Z
Issue: WORK-2026122571
Tier: T3
Lane type: modeling
Branch: claude/work-2026122571-offline-model-lab
PR URL: https://github.com/griff843/Unit-Talk-v2/pull/2048
Head SHA: 57ff06ea363451059d639de17c631b696af5dbda
Merge SHA: 0395d9aeed4b5d71cf05607b0b72e18b6299da75
Diff base: 0395d9aeed4b5d71cf05607b0b72e18b6299da75^1
Diff target: 0395d9aeed4b5d71cf05607b0b72e18b6299da75

## Git Diff Stat
```
.ops/sync/WORK-2026122571.yml              | 165 +++++++++++++
 .ops/work/WORK-2026122571.md               |  35 +++
 docs/06_status/lanes/WORK-2026122571.json  |  36 +++
 package.json                               |   2 +-
 scripts/model-lab/README.md                | 251 +++++++++++++++++++
 scripts/model-lab/cli.ts                   |  26 ++
 scripts/model-lab/evaluate.ts              | 384 +++++++++++++++++++++++++++++
 scripts/model-lab/history-cli.ts           |  28 +++
 scripts/model-lab/history-download.test.ts | 101 ++++++++
 scripts/model-lab/history-download.ts      | 178 +++++++++++++
 scripts/model-lab/history-probe.ts         |  75 ++++++
 scripts/model-lab/leagues.ts               |  41 +++
 scripts/model-lab/live-archive.ts          |  85 +++++++
 scripts/model-lab/live-cli.ts              |  62 +++++
 scripts/model-lab/live-record.test.ts      | 158 ++++++++++++
 scripts/model-lab/live-record.ts           | 229 +++++++++++++++++
 scripts/model-lab/model-lab.test.ts        | 230 +++++++++++++++++
 scripts/model-lab/models.ts                | 168 +++++++++++++
 scripts/model-lab/nba-books.ts             |  79 ++++++
 scripts/model-lab/nba-cli.ts               | 124 ++++++++++
 scripts/model-lab/nba-games.ts             | 135 ++++++++++
 scripts/model-lab/nba-minutes.ts           | 110 +++++++++
 scripts/model-lab/nba-openers.ts           | 224 +++++++++++++++++
 scripts/model-lab/nba-price.ts             | 100 ++++++++
 scripts/model-lab/nba-projection.ts        | 180 ++++++++++++++
 scripts/model-lab/nba-test.ts              | 191 ++++++++++++++
 scripts/model-lab/nba.test.ts              | 311 +++++++++++++++++++++++
 scripts/model-lab/probe-cli.ts             |  16 ++
 scripts/model-lab/quotes.ts                |  60 +++++
 scripts/model-lab/types.ts                 |  74 ++++++
 30 files changed, 3857 insertions(+), 1 deletion(-)
```

## Git Name Status
```
A	.ops/sync/WORK-2026122571.yml
A	.ops/work/WORK-2026122571.md
A	docs/06_status/lanes/WORK-2026122571.json
M	package.json
A	scripts/model-lab/README.md
A	scripts/model-lab/cli.ts
A	scripts/model-lab/evaluate.ts
A	scripts/model-lab/history-cli.ts
A	scripts/model-lab/history-download.test.ts
A	scripts/model-lab/history-download.ts
A	scripts/model-lab/history-probe.ts
A	scripts/model-lab/leagues.ts
A	scripts/model-lab/live-archive.ts
A	scripts/model-lab/live-cli.ts
A	scripts/model-lab/live-record.test.ts
A	scripts/model-lab/live-record.ts
A	scripts/model-lab/model-lab.test.ts
A	scripts/model-lab/models.ts
A	scripts/model-lab/nba-books.ts
A	scripts/model-lab/nba-cli.ts
A	scripts/model-lab/nba-games.ts
A	scripts/model-lab/nba-minutes.ts
A	scripts/model-lab/nba-openers.ts
A	scripts/model-lab/nba-price.ts
A	scripts/model-lab/nba-projection.ts
A	scripts/model-lab/nba-test.ts
A	scripts/model-lab/nba.test.ts
A	scripts/model-lab/probe-cli.ts
A	scripts/model-lab/quotes.ts
A	scripts/model-lab/types.ts
```

## Manifest Files Changed
- No files_changed entries recorded.

## SHA Binding
Head SHA: 57ff06ea363451059d639de17c631b696af5dbda
Merge SHA: 0395d9aeed4b5d71cf05607b0b72e18b6299da75
