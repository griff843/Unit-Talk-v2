# Standing Guardrails

PM-maintained. These are the guardrails currently in force that every agent must hold regardless of what any single directive says. `CLAUDE.md` imports this file, so every Claude session loads it — do not re-paste them into chat; edit this file instead.

Keep entries short and dated. Remove an entry the moment it's no longer true — a stale guardrail here is worse than none, since agents will treat it as current.

Format: one line per guardrail, starting at column 1 with a bracketed date (so live entries are easy to tell from prose):

    [YYYY-MM-DD] rule — reason (issue ref if any)

Example (indented on purpose: it is not a live guardrail):

    [2026-07-02] No CLV/ROI/edge claims outside DEBT-018 scope — band assignment not yet persisted (UTV2-906).

[2026-07-07] No direct-main bypass for ordinary execution — all planned work must land through a PR unless the emergency exception in DIRECT_MAIN_BYPASS_POLICY.md is recorded first (UTV2-1432).
