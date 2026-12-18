# Diff summary for WORK-2026121791

The shared frame gives operators two visible workspaces, active page navigation and a keyboard-accessible command palette. On a phone the current page opens a labelled drawer. Home leads with the health strip and the exception queue.

| Files | Change |
| --- | --- |
| CommandCenterShell, WorkspaceSidebar, TopBar and CommandPalette | Use the existing route registry, expose active locations, keep health and identity available, and handle mobile focus and Escape. |
| globals.css and app/brand | Bundle the Unit Talk mark, Barlow, Barlow Condensed and DM Mono with license notices. Share spacing, typography, form and table styles. |
| page.tsx, Button and useAutoRefresh | Give the queue, health signals, operator record and refresh controls a responsive layout. |
| app/loading.tsx and app/operations/loading.tsx | Bound the skeleton on narrow screens and show loading feedback between sibling operations pages. |
| e2e/command-center.spec.ts | Check desktop tabs, the phone drawer, active links, keyboard behavior, heading hierarchy and overflow. |
| Work order, lane, sync and proof files | Record the agreed scope, admission, tests and synthetic browser captures. |

The patch leaves data readers, authentication, mutations and Discord configuration unchanged. The Performance chart remains excluded.

## SHA Binding

Merge SHA: 753ad17d5c4cacadade1d679d6b24adc4607d9fc
PR: https://github.com/griff843/Unit-Talk-v2/pull/1972
