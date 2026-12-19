# Diff summary for WORK-2026121893

For complete, bounded populations, Home reads one projection each for governed picks and delivery rows. It validates exact counts and unique IDs before aggregating. Truncation and duplicate IDs use existing exact readers. A manual review pick still requires correction-history resolution. No cross-request cache.

Worker freshness uses the time the panel gets its data. Previously a beat arriving during the read could look future-dated. Missing and genuinely future timestamps still report Unknown.

Unchanged delivery controls and authentication. No chart or deployment. Above 100 rows or during manual review the fallback can cost an extra query. Live timing remains unverified.

## SHA Binding

Merge SHA: a7f87f2ed5ae3e3b657b69b8f9c66c9df0ee50b1
PR: https://github.com/griff843/Unit-Talk-v2/pull/1982
