# Premium Presentation V2 — renderer catalogue

WORK-2026121252 adds `@unit-talk/presentation-cards`. Nothing calls it from delivery. Integration,
activation, routing, entitlements, receipts and Track Only remain separate authorities.

`pickCard` covers player props, moneyline, spread, game total, team total, fighter and individual
moneyline, and parlays. Four parlay legs fit in the image; `+N more` directs readers to the complete
native text. `settlementCard` covers wins, losses, pushes, voids and corrections, including the prior
and corrected result. `recapCard` returns complete pages of twelve settled picks; null input returns
null. `capperCard` and paginated `leaderboardCard` show record, units, ROI and sample size only.
Every template returns SVG, dimensions, native text, measured layout boxes and rights provenance.

The palette is black `#0A0A0B`, panel `#151618`, graphite `#24262A`, rule `#33363B`, mute `#8C9096`,
white and gold `#C7A34B`. State colours are muted green, red, grey, slate and violet. The exact Smart
Form emblem paths sit beside the typed UNIT TALK wordmark. Approved Barlow faces and their OFL
license are bundled byte-for-byte; glyph advance tables come from their cmap/hmtx tables. SVGs
embed the bundled fonts. The preview caller configures fontconfig with the bundled directory. There are no authored
sport glyphs, monograms, gradients or generated imagery.

## Rights and fallback

Every render, rasterizer and art-admission caller must pass an explicit `rightsPolicy`.
`parseRightsPolicy` accepts only `owner-accepted` and `documented-only`; missing or invalid values
are refused. The package accesses no environment variables. Lane B registers
`PRESENTATION_ART_RIGHTS_POLICY` in AppEnv and `.env.example`, loads repository environment files,
and passes the parsed value. The registry
admits the four existing `allowedMediaUrl` hosts (NBA, MLB, ESPN and NHL assets) under Griff's
2026-12-12 owner decision, stored once in `OWNER_DECISION`. The dead NHL bamgrid host is refused.
Owned and documented assets are eligible under either policy; owner-accepted assets additionally
require `ART_DEPLOYMENT_SCOPE = private-server`. Registry changes require reviewed code.

Rendering reads validated cache entries and never fetches. Admission requires the active policy,
deployment scope, matching canonical participant ID, valid local bytes and a matching hash. League
logos additionally match the vendored manifest. MMA uses canonical promotion, never selection text.
Missing, tampered or refused league art becomes framed league/promotion text. No remote href is
emitted. Each card records the policy and the status/participant ID of every embedded image.

The pick's right panel shows admitted participant art first. Otherwise it shows MATCHUP, canonical
team abbreviations and full names, team colours (or admitted team logos), a PICK tag for side markets,
and the event start time when supplied. Individual sports omit home/away labels. The left event line
is omitted in fallback mode. Unknown team colours use graphite.

`fetchAndCacheArt` is an explicit preparation operation, separate from rendering. HTTPS host gating
precedes a redirect-refusing request; it has a five-second deadline and a two-MiB streamed limit.
MIME, PNG/JPEG/WebP magic, 64–4096px dimensions and sharp decode are validated. Output is at most
400px, WebP or PNG for alpha logos. Validated WebP is decoded to PNG for portable SVG embedding. Hashed filenames have provenance/integrity sidecars. Freshness
is thirty days; failed refresh can use last-good art until two TTLs. A serialized disk LRU includes
sidecar bytes in its 250-MiB default cap. Render caches are injectable byte-capped memory LRUs.

## Canonical metrics and failure behavior

Templates never compute settlement P&L, record, ROI or recap totals. The recap input is a display
projection structurally assignable from the canonical API `RecapSummary`; source-only fields are
never read. Display rounding uses the service's `Math.round(value * 100) / 100`, padded to the work
packet's explicit two decimal places. Native text uses the identical formatter. Per-pick chart bars
share a true zero baseline and scale; no aggregate is inferred from the list. Unknown stakes are
shown explicitly. The daily Track Only layout sample is labelled in every image and native text;
weekly/monthly fixtures are synthetic. Binary font/image payloads are excluded from forbidden-word
scans; all display markup and native text are checked.

`renderCard` takes a builder so its overall two-second deadline includes asynchronous asset work.
Sharp failures, builder errors, oversized output (eight MiB), height above 4096px and deadline expiry
return null. The caller must then send native text only. Cache keys hash template ID, version,
canonical input, policy and SVG digest, including the actual assets/fonts. Warm cache hits cannot
cross policy or asset revisions.

## Verification and previews

Run `pnpm test:presentation-cards` (also registered in `pnpm test`), `pnpm presentation:preview`, and
`pnpm presentation:coverage -- --rights-policy <owner-accepted|documented-only>`. Coverage uses the existing anon DB read client and keyset pagination;
it reports total, has-art, registry-host and policy-admitted counts by sport/participant type. Refused
URLs count as absent. It performs no writes or art resolution.

Previews go to `.out/presentation-v2/<UTC date>/` under both policies. Every fixture has a master SVG,
PNG, native text, desktop mock and mobile mock; art examples also have the no-art variant. All art
comes from the supplied local files through an injected local response, never network access.
`metrics.json` records per-card cold/warm p50/p95/max, PNG/SVG byte counts and actual disk art-cache
bytes. The preview command fails if any warm p95 exceeds 500ms, or a pick/settlement PNG exceeds
250KiB. CI hardware timing and independent Claude visual/functional acceptance are separate evidence.
