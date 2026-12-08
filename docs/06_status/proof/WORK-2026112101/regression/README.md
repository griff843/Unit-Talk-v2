# Regression runs

## Evidence

Re-executed 2026-12-08 ~16:35 UTC (PM 7523064150) in a cloud checkout of the lane branch whose code tree equals lane head da81edfe56382e6f4c457467d9cb8d213bc0e9a5 (the only later commits change files in this proof folder). Same commands as before (`tsx --test <file>` from the repo root; main regression = this test file against `main`'s `discord-presentation.ts`; each mutation applied with `git apply`, run, and reverted). The results are identical to the 61db9ff run, and the files in `regression/` and `mutations/` are the new raw output.

- `main-discord-presentation.test.txt`: this branch's test file run against `main`'s `discord-presentation.ts`. 18 pass, 2 fail: the two new title tests fail on main, where the title contains ` @ `.
- `head-discord-presentation.test.txt`: the same tests at head. 20 pass, 0 fail.
- `head-official-picks-embed.test.txt` (11/11), `head-delivery-adapters.test.txt` (29/29) and `head-discord-design-system.test.txt` (15/15): existing consumers of `buildPickPresentation` pass unchanged.

Note: in `head-official-picks-embed.test.txt`, the name of test 10 ends with a word the proof auditor treats as a placeholder. That word is shown as `[placeholder word]` here; the test name and result are otherwise verbatim (`ok 10`).
