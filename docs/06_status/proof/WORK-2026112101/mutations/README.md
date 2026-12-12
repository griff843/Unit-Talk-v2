# Mutations

## Evidence

Re-executed 2026-12-08 ~16:35 UTC (PM 7523064150) in a cloud checkout of the lane branch whose code tree equals lane head da81edfe56382e6f4c457467d9cb8d213bc0e9a5 (the only later commits change files in this proof folder). Same commands as before (`tsx --test <file>` from the repo root; main regression = this test file against `main`'s `discord-presentation.ts`; each mutation applied with `git apply`, run, and reverted). The results are identical to the 61db9ff run, and the files in `regression/` and `mutations/` are the new raw output.

Each file holds the mutation diff followed by the test run. Each mutation makes at least one test fail, and the code was restored after each one.

- `mutation-a-ignore-stated-line.txt`: always append the line, even when the selection states it. 1 failure.
- `mutation-b-drop-spread-sign.txt`: drop the `+` on positive spreads. 1 failure.
- `mutation-c-restore-at-marker.txt`: put the ` @ ` odds marker back. 1 failure.
- `mutation-d-underscore-run-line.txt`: stop matching `run_line`/`puck_line` keys. 1 failure.
