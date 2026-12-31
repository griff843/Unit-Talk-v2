# Diff summary: WORK-2026122921

| File | Change |
|---|---|
| scripts/open-picks-overdue.ts | New. Reads the open picks, finds those with no result 12 hours after the game started, and words the reason. |
| scripts/grading-alert-evaluate.ts | Warns on overdue picks, a stopped grader and runs that did not finish cleanly, instead of on every run that graded nothing. `parked` posture is unchanged. |
| scripts/grading-alert-check.ts | Reads the open picks, prints counts and reasons only, and sends the names to the ops channel. Says so when the channel refuses the alert or is not set. |
| scripts/grading-alert-evaluate.test.ts | Twelve new tests. One runs the real script against a stand-in database and channel. |

The remaining changes are the work order, lane record, sync record and this proof. The check only reads. No pick, database, workflow or setting changes.

## SHA Binding

Merge SHA: ece481700bd0d31ffe7e9b4370aae47cc2d0a06f
PR: #2074
