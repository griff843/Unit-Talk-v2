# Diff summary for WORK-2026121891

After the document loads, Operations Home checks each pending panel once after 750 ms. If the browser still defers its reveal, React renders the same server children again for that panel. Completed siblings stay in place. The timer and load listener are cleaned up on unmount.

- page.tsx keeps separate pending states for health, operator data and recent activity.
- HomeSection.tsx handles delayed reveal without polling or another server request.
- cc-refresh.spec.ts holds and releases frame callbacks on an existing tab at 1440 and 390 pixels. It checks visibility, duplicate operator records, page errors, layout width and extra Home requests.
- The work order, sync record, lane and evidence document the change.

Slow upstream reads can still take time. Production timing and the original browser trigger remain unconfirmed. No change to authentication, data readers, Discord delivery or Performance.

## SHA Binding

Merge SHA: 03be325968ccb24a25c9bd00d253e1f468843b24
PR: https://github.com/griff843/Unit-Talk-v2/pull/1974
