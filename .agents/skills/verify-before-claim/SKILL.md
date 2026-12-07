---
name: verify-before-claim
description: Prove a change works before saying it does. Use before reporting any task as done, fixed, passing or working, and before opening or marking a PR ready.
category: verification
---

# Verify before you claim

A claim without evidence is a guess. Before you say something works:

1. **Find the repo's gate.** Read CLAUDE.md / AGENTS.md for the verify command (`pnpm verify`, `npm test`, `make check`). If there is none, run type-check plus the tests closest to the change.
2. **Run it on the final state.** Re-run after your last edit. If no file changed since a passing run, reuse that result and say so.
3. **Re-run only what failed while fixing.** Run the full gate again once at the end.
4. **Report the evidence, not the adjective.** Quote counts and names: "core 170/170, cli 50/50, package smoke passed", with a CI link when CI ran.
5. **Separate the four states** when describing a capability: *available* (documented by the vendor), *installed* (present on the machine), *configured* (enabled in settings) and *operational* (you saw it work in this repo). Only the last one is "works".
6. **Say what you did not verify**, such as an untested platform or a skipped integration, in one line.

Never bypass the gate: no skipped tests, no `--no-verify`, no loosened assertions.
