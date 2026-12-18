# Diff summary for WORK-2026121892

Operations Home previously waited for window.load and another 750 ms to recover pending panels. Start recovery at hydration and wait 100 ms. A pending panel reuses its own server children, and unmount cancels its timer.

- HomeSection.tsx handles delayed reveal without polling or another server request.
- cc-refresh.spec.ts holds an image request and frame callbacks until the panels appear on an existing tab at 1440 and 390 pixels. It checks visibility, duplicate operator records, page errors, layout width and extra Home requests.
- The work order, sync record, lane and evidence document the change.

Slow upstream reads can still take time. Production timing and the original browser trigger remain unconfirmed. No change to authentication, data readers, Discord delivery or Performance.

## SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1979
