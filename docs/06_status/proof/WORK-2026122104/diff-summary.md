# Diff summary: WORK-2026122104

The production monitor compares fresh worker heartbeats with a reviewed official-picks-only policy. Missing or extra destinations and unverifiable heartbeats fail the check. Critical receipt findings now fail even with correct worker routing. Delivery settings and workflows are unchanged.

- scripts/ops/deployed-delivery-policy.ts declares and validates production policy.
- scripts/ops/pipeline-health-classification.ts compares actual targets with the declaration.
- scripts/pipeline-health.ts reports drift, removes unsafe widening advice and fails on critical findings.
- scripts/ops/pipeline-health-classification.test.ts exercises policy and CLI behavior with synthetic rows.
- Work order, lane manifest, sync metadata and proof documents record the scope and evidence.

## SHA Binding

Merge SHA: pending merge
PR: pending
