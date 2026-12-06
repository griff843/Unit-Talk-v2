#!/usr/bin/env bash
# Unit Talk V2 — consolidated laptop admission packet, PM directive #1747 (2026-12-06).
# Run in WSL Ubuntu, in the control checkout ~/code/Unit-Talk-v2 (NOT the Windows checkout: PB2 fails there).
# local.env must hold the STAGING service-role key. Run ONE stage at a time: ./laptop-packet.sh <stage>.
# Every stage stops on the first failed command or failed preflight. Nothing here merges a PR without
# Griff's own T1 artifacts, changes merge authority, enables #1879's flag, or touches production.
#
# Live board this packet was computed against (2026-12-06 ~15:00 UTC, from open PRs' head manifests):
#   runtime   (singleton, 1/1): WORK-2026120302 #1877 in_review
#   governance (cap 3, 3/3):    WORK-2026120210 #1876 started · WORK-2026120304 #1875 in_review ·
#                               WORK-2026102205 #1776 in_review (codex draft, idle since 2026-11-13)
#   PL6 file overlaps with WORK-2026120210 (#1876): #1880 (6 files incl. package.json, 2 workflows),
#   #1879 (lane-start.ts, lane-start.test.ts, preflight.ts). #1881 has NONE (package.json removed at 8bdd2c6).
#
# Why not --readmit-existing-branch: readmission requires local main == origin/main (PRA7) and reads the
# work order from HEAD (PL1), so a work order that exists only on the content branch always fails PL1.
# Instead each stage does an ordinary lane start under the SAME branch name as the open PR (lane-start only
# refuses a branch that exists LOCALLY), with the work order copied byte-for-byte from that PR onto one
# unpushed local-main commit. The lane branch then squashes the PR branch into one commit naming only its own
# work ID, and a --force-with-lease push replaces the PR branch, so the existing PR is reused (no duplicate PR).
set -euo pipefail
cd ~/code/Unit-Talk-v2
REPO=griff843/Unit-Talk-v2

clean_main() {
  git checkout main
  git fetch origin main
  git reset --keep origin/main          # drops any leftover unpushed work-order commit; refuses if dirty
  git pull --ff-only origin main
  test -z "$(git status --porcelain --untracked-files=no)" || { echo "STOP: main checkout is dirty"; exit 1; }
}

# admit <WORK-ID> <branch> <pr-number> <extra lane-start flags...> -- <file args...>
admit() {
  local id="$1" branch="$2" pr="$3"; shift 3
  local extra=(); while [ "$1" != "--" ]; do extra+=("$1"); shift; done; shift
  local files=("$@")
  clean_main
  if git show-ref --verify --quiet "refs/heads/$branch"; then echo "STOP: local branch $branch exists"; exit 1; fi
  git fetch origin "$branch"
  local content; content=$(git rev-parse FETCH_HEAD)
  git checkout "$content" -- ".ops/work/$id.md"
  git commit -m "$id: work order (local only, never pushed)"
  local common=(--tier T1 --lane-type governance --executor claude --branch "$branch")
  pnpm ops:preflight "$id" "${common[@]}" "${files[@]}" || { echo "STOP: preflight failed for $id"; git reset --keep origin/main; exit 1; }
  local out; out=$(pnpm --silent ops:lane-start "$id" "${common[@]}" "${extra[@]}" "${files[@]}") || { echo "$out"; echo "STOP: lane-start refused $id"; git reset --keep origin/main; exit 1; }
  echo "$out"
  local wt; wt=$(printf '%s' "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=s.search(/^\{$/m);if(i<0)process.exit(1);const j=JSON.parse(s.slice(i));if(!j.ok)process.exit(1);console.log(j.worktree_path)})')
  ( cd "$wt"
    # SQUASH, not merge: "Check issue references" scans every PR commit message, and the content commits
    # name other work IDs (UTV2-1300, WORK-2026120210 ...). One clean commit naming only $id fixes that.
    git merge --squash "$content"        # identical work order => no conflict
    git commit -m "$id: $(gh api repos/$REPO/pulls/$pr --jq .title | sed -E 's/^[^:]*: *//; s/(WORK|UTV2)-[0-9]+ *//g')"
    mapfile -t prfiles < <(git diff --name-only "origin/main...$content")
    test -z "$(git diff "$content" HEAD -- "${prfiles[@]}")" \
      || { echo "STOP: lane branch content differs from PR #$pr beyond lane metadata"; exit 1; }
    # Replaces the PR branch with the lane branch (same code + lane metadata). The lease refuses if anyone
    # pushed to the PR branch since it was fetched above. Griff's own push; the PR is reused.
    git push -u --force-with-lease="$branch:$content" origin "HEAD:$branch"
  )
  git checkout main && git reset --keep origin/main
  echo "OK: $id admitted on $branch, PR #$pr updated. Next: wait for exact-head CI, then T1 proof + executor result."
}

case "${1:-}" in

# ── Stage A: close out #1877 (WORK-2026120302, runtime, T1). GitHub steps are Griff's. ──────────────
A1-executor-result)
  # The executor result for head c6003de. Re-verified evidence is in the file; read it before posting.
  # (A cloud session was refused permission to post it, so it is posted from here.)
  test "$(gh api repos/$REPO/pulls/1877 --jq .head.sha)" = c6003de9a2712ae208578f44ee04f6039f9800bb || { echo "STOP: #1877 head moved"; exit 1; }
  gh pr comment 1877 --repo "$REPO" --body-file "${2:?path to 1877-executor-result.md}"
  ;;
A2-after-griff-artifacts)
  # Run only after Griff has applied `t1-approved` and posted a pm-verdict/v1 APPROVED for head c6003de.
  # #1877 is 2 ledger-only commits behind main and protection is strict, so the merge train update-branches,
  # waits for CI on the new head, re-posts the executor result for that head, then merges (mutex held).
  # If the staging DB proof fails on the new head, STOP: do not loop retries; report the run id.
  printf '[{"issue_id":"WORK-2026120302","branch":"claude/work-2026120302-bounded-offer-lookup","pr":"1877"}]\n' > /tmp/train-1877.json
  pnpm ops:merge-wrapper merge-train --candidates-file /tmp/train-1877.json --method squash
  ;;
# After #1877 merges, post-merge-lane-close.yml closes its runtime lane. That frees the runtime singleton for
# #1878 (WORK-2026120501), whose own thread starts that lane; then #1875 gets one required CI run.

# ── Stage B0: free one governance slot (Griff's decision; pick ONE) ─────────────────────────────────
B0-park-0205)
  # Option 1: park the idle codex draft lane WORK-2026102205 (#1776, last touched 2026-11-13), as was done
  # for UTV2-1981 on 2026-11-07. Branch, evidence and scope are preserved; resume with ops:lane:resume.
  B=codex/work-2026102205-privilege-only-view-drill
  git fetch origin "$B"
  rm -rf /tmp/park-0205 && git worktree add --detach /tmp/park-0205 FETCH_HEAD
  ( cd /tmp/park-0205
    node -e 'const fs=require("fs");const f="docs/06_status/lanes/WORK-2026102205.json";const m=JSON.parse(fs.readFileSync(f));if(m.status!=="in_review"){console.error("STOP: status is "+m.status);process.exit(1)}m.status="parked";m.heartbeat_at=new Date().toISOString();fs.writeFileSync(f,JSON.stringify(m,null,2)+"\n")'
    git commit -am "chore(lanes): park WORK-2026102205 per PM decision 2026-12-06

Frees one governance slot (cap 3) for the readiness-ledger lane. Branch, evidence and scope lock are preserved;
resume with ops:lane:resume. No approval, merge, DDL or deployment authorized."
    git push origin "HEAD:$B" )
  git worktree remove /tmp/park-0205
  ;;
# Option 2: skip B0 and run B1 after #1875 (WORK-2026120304) merges and its lane closes.

# ── Stage B1: #1881 readiness ledger off main (WORK-2026120602). Needs a free governance slot. ───────
# --singleton-approved: .github/workflows/ is a singleton prefix. Passing it is Griff's approval; no other
# active lane holds these files, so it can run alongside #1876 and #1877.
B1-admit-1881)
  # Pinned to the reviewed head (4150f63 Codex-clean; c4edf48 adds only a test temp-dir cleanup). Any later push => STOP and re-review.
  test "$(gh api repos/$REPO/pulls/1881 --jq .head.sha)" = c4edf48ab4e53a9af17a8aa1697e3e61572f9a63 \
    || { echo "STOP: #1881 head moved past reviewed c4edf48"; exit 1; }
  admit WORK-2026120602 claude/work-2026120602-readiness-ledger-off-main 1881 --singleton-approved -- \
    --files .github/workflows/readiness-refresh.yml \
    --files .github/workflows/readiness-regression-gate.yml \
    --files .ops/work/WORK-2026120602.md \
    --files scripts/ci/readiness-refresh-workflow.test.ts \
    --files scripts/ci/readiness-refresh-workflow.ts \
    --files scripts/ops/readiness-ledger-store.test.ts \
    --files scripts/ops/readiness-ledger-store.ts \
    --files scripts/ops/readiness-refresh.test.ts \
    --files scripts/ops/readiness-refresh.ts
  ;;

# ── Stage C: only after #1876 (WORK-2026120210) merges and its lane closes, and a governance slot is free ──
C1-admit-1880)   # monitor repairs; package.json + workflows => --singleton-approved
  admit WORK-2026120603 claude/work-2026120603-monitor-repairs 1880 --singleton-approved -- \
    --files .github/workflows/db-health-tripwire.yml \
    --files .github/workflows/grading-staleness-check.yml \
    --files .github/workflows/ingestor-staleness-alert.yml \
    --files .github/workflows/worktree-cleanup.yml \
    --files .ops/work/WORK-2026120603.md \
    --files docs/06_status/monitor-inventory-2026-12-06.md \
    --files package.json \
    --files scripts/grading-alert-check.ts \
    --files scripts/grading-alert-evaluate.test.ts \
    --files scripts/grading-alert-evaluate.ts \
    --files scripts/ingestor-alert-check.test.ts \
    --files scripts/ingestor-alert-check.ts \
    --files scripts/ops/db-health-checks.ts \
    --files scripts/ops/db-health-tripwire.ts \
    --files scripts/ops/workflow-hardening.test.ts \
    --files scripts/provider-ingestion-posture.ts
  ;;
C2-admit-1879)   # Stage 1 branch adoption PROPOSAL; flag stays off. package.json (test wiring) => --singleton-approved
  admit WORK-2026120604 claude/work-2026120604-stage1-branch-adoption 1879 --singleton-approved -- \
    --files .ops/work/WORK-2026120604.md \
    --files package.json \
    --files scripts/ops/branch-adoption.test.ts \
    --files scripts/ops/branch-adoption.ts \
    --files scripts/ops/lane-start.test.ts \
    --files scripts/ops/lane-start.ts \
    --files scripts/ops/preflight.ts
  ;;
*)
  echo "usage: $0 A1-executor-result <file> | A2-after-griff-artifacts | B0-park-0205 | B1-admit-1881 | C1-admit-1880 | C2-admit-1879"; exit 2 ;;
esac
