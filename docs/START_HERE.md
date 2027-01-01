# START HERE

For every agent, Claude or Codex, and every new person. Five minutes.

## What Unit Talk is

Unit Talk is a **human-led sports intelligence business**. Cappers publish picks. Unit Talk keeps watching each one until
it settles and tells members what changed. Picks come first, and research and models are built alongside. The software
takes a pick from the Smart Form, checks it, posts it in Discord, grades it against the result and puts it in the recaps.

## Read in this order

1. [`CURRENT_STATE.md`](06_status/CURRENT_STATE.md): what is live, off and not built, which channel gets what, and which
   documents are out of date.
2. [`CLAUDE.md`](../CLAUDE.md) for Claude, [`AGENTS.md`](../AGENTS.md) for Codex: rules, commands, reserved decisions and
   how work merges.
3. The document that owns your subject:

| Subject | Document |
|---|---|
| Goals and what only Griff decides | [`docs/mission/intent.md`](mission/intent.md) |
| Order of work | [`docs/mission/plan.md`](mission/plan.md) |
| Tiers, prices and what members are promised | [`MEMBERSHIP_PRODUCT_CONTRACT.md`](03_product/MEMBERSHIP_PRODUCT_CONTRACT.md) |
| Discord channels, who sees them and what belongs in each | [`DISCORD_SERVER_ARCHITECTURE_CONTRACT.md`](03_product/DISCORD_SERVER_ARCHITECTURE_CONTRACT.md) |
| Purchase, trial and roles | [`WHOP_MEMBERSHIP_LIFECYCLE_CONTRACT.md`](03_product/WHOP_MEMBERSHIP_LIFECYCLE_CONTRACT.md) |
| Smart Form | [`smart-form/intent.md`](03_product/smart-form/intent.md) |
| Recaps | [`RECAP_CONTRACT.md`](05_operations/RECAP_CONTRACT.md) |
| Command Center | [`COMMAND_CENTER_PRODUCT_CONTRACT.md`](03_product/COMMAND_CENTER_PRODUCT_CONTRACT.md) |
| Each feature, with evidence | [`COMMERCIAL_FEATURE_LEDGER.md`](03_product/COMMERCIAL_FEATURE_LEDGER.md) |
| Code layout and database | [`CODEBASE_GUIDE.md`](CODEBASE_GUIDE.md) |
| Odds and results provider | [`PROVIDER_KNOWLEDGE_BASE.md`](05_operations/PROVIDER_KNOWLEDGE_BASE.md) |
| Anything else | [`docs_authority_map.md`](05_operations/docs_authority_map.md) |

4. `.claude/agent-brief.md`: read the traps your change touches.

## Before you advise or build

- **Don't guess.** Check the owning document, then the code, then the live setting. Say which you checked. If you couldn't
  check, say that.
- **Merged is not deployed, and deployed is not switched on.** Name the one you mean.
- **Griff's latest word wins over an older document.** Correct the document in the same piece of work.
- **Members see it?** Say which channel, which tiers, who is notified, what could go wrong and how to undo it.
- **This repository is public.** No secrets, unfixed security gaps, model logic or private customer details.

## How work merges

Branch, change, test, open a pull request. GitHub decides, under "Merging" in `CLAUDE.md`. Lanes, tiers, proof bundles,
`/dispatch` and `ops:lane-*` were retired on 2026-12-30. Documents that still describe them are history.
