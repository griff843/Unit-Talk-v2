# Command Center offline evidence collector

Package B tests how independent observations would be combined. It has no live
adapters, publisher, signing interface, host command or release authority.
Keep Discord off, WORK-2026121514, Agent-OS #138 and every other hold intact.
Synthetic results cannot establish live silence or release readiness.

## Reproduce

Run these commands from the repository root in an isolated worktree with the
containment placeholder. Use the repository Node toolchain and Python 3.10+.

```sh
pnpm exec tsx --test scripts/ci/cc-collector.test.ts
pnpm exec tsx --test scripts/ci/cc-discord-off.test.ts
pnpm test:ops
```

The first command starts a separate isolated Python interpreter per group.
For individual case names, run `python3 -IB scripts/ci/cc-collector-test.py matrix`
or substitute discovery, faults, integration or boundaries. The test supplies its own clock,
event sources and temporary store. It rejects external processes and sockets.
Only the harness materializes observations. Test names and fixed refusal reasons
are safe to record. Do not export fixture bytes, secret values or real inputs.

## How to read one sample

The collector pulls a frame from its injected source once per second. Start a
new instance before collecting prehistory. An accepted sample returns a complete
in-memory set. Discard previous results and the whole session after refusal.
A new instance must rebuild coverage. Preserve the injected set of observed
request IDs across instances. An adapter must independently carry forward
invalidations across restarts. This set is a simulation of continuity only. After a request is invalidated require
new authorization and a fresh ID. B cannot enforce durable replay protection.
Package A owns signatures, revocation, replay state, locking and execution.
No signature or marker file is read by the core. The status adapter in tests
uses A's marker checks on synthetic files. A used ID is expected only while
continuing the same admitted transaction. Pending may persist before the
one-way transition through used to active. The synthetic observer samples
every second even when the engine waits two seconds between reads.

| A reader input | Content |
|---|---|
| platform.json | Root, stack, SHA-256 of host bytes followed by engine bytes, timestamp and fingerprints for networks, volumes, API, schema, edge and authentication |
| off-host-inventory.json | Same general binding, independent main SHA, last complete check time and ordered nonempty sender IDs |
| activity.json | Exact nested request, timestamp, matching main and sender IDs, coverage start and oldest watermark, counters, delivery switches and runtime flags |
| isolation.json | Exact request and timestamp with independent deny, live lease and off-host quiet proofs |
| smoke.json | Exact request, probe time, actual digest, sign-in, authenticated page, API and schema compatibility |

The first two contain no request. Request-bound reports require matching owner payload
bytes and window hash. No result opens a window. A's facts and transaction
readers are exercised unchanged. The integration harness substitutes HTTP,
Docker, observed time, trust ownership and successful signature checks. The
separate A suite exercises real local signature checks with synthetic keys.
Image provenance and all live services remain unverified.

## Discovery and coverage

The repository custodian supplies complete classified workflow graphs at each
revision, including reusable and indirect references and all secret classes.
Inspect every workflow at main and the actual revisions of waiting, running,
queued and retryable work, including other branches. The sender custodian owns
a separate registry covering host jobs, developer hooks and third parties.
Revision-sensitive sender IDs differ from delivery target names. Resolve main
before and after discovery. Scan every 20 seconds and on changes. Partial
pagination, implicit empty results, ambiguous references, missing access, lookup failures and changes
invalidate the sample immediately. A successful prior scan cannot hide failure.
Tree, job and registry snapshots must be complete in the same clock second.
A real remote scan may exceed this bound. Require separate evidence of a
consistent snapshot and latency before any live integration. The consumer
allows main age 0–60 seconds. All evidence must be 0–5 seconds old.

## Measurement contracts

Each cell below requires an independent, attributed attempt stream. The remote
sender owner, host operations owner and application owner respectively supply
the three columns. Each reports exact integer counts and complete event lists
per second, including attempts that fail or are blocked. Counts must equal
event list lengths. A quiet second requires positive liveness and complete
coverage. Unknown or unavailable instrumentation never counts as zero.

| Counter and unit | Off-host | Host | Containers |
|---|---|---|---|
| gateway session or reconnect | Endpoint session audit | Service session audit | Per-workload session audit |
| rest request attempt | Sender HTTP audit | Native HTTP audit | Client HTTP audit |
| webhook invocation | Remote client audit | Timer invocation | Workload client audit |
| proxy forwarding attempt | Remote proxy | Host forwarding log | Egress gateway |
| blocked denial | Remote enforcement | Host enforcement | Workload enforcement |
| enqueue work item | Remote dispatch journal | Spool append | Outbox creation |
| retry scheduled or attempted | Scheduler retries | Service retries | Worker retries |
| claim or reclaim | Sender claim journal | Dispatcher leases | Worker claim events |
| send attempt | Remote dispatch | Native dispatch | Adapter dispatch |

Require monotonic sequence, unchanged source generation and policy, complete
one-second heartbeats, bounded lag and nonregressing watermarks. Reject gaps,
duplicates, resets, outstanding delivery work, connected gateways, active cards,
human capper, threads or alerts, polling and enabled targets. All switches must
be explicitly killed, including any extra route. Missing defaults fail.
An independent enforcement owner must attest deny policy, lease and external
silence for the same coverage. Monitoring must remain available. No test traffic
to Discord is permitted, including denied attempts.

For W = max(300 seconds, longest independently observed interval), cover at
least W before admission and keep 2W + 900 seconds remaining at admission.
Apply both signed and host bounds. A 7,200-second window fits W up to 3,150
with rolling history or 2,100 from a cold start before overhead. Allow margin.
Do not shorten retry, reclaim or slow sender intervals to obtain a pass.

Guard issuers must be distinct from interval and event sources. The lease must
remain valid beyond the five-second freshness period. The synthetic frame
checks distinct issuer labels only. Authenticating independent sources remains
a live prerequisite. Queue backlog and delayed jobs share one outstanding
flag and require complete upstream coverage.

The probe owner must observe the routed instance and start time continuously
at roughly one cycle per second, potentially 7,200 cycles per window. A reads
smoke once after local health, with no retry. A missing or negative probe withholds only smoke, leaving the evidence
needed for restoration. No smoke is issued for reconciliation or the broken
split before rollback. After rollback, the restored digest must pass smoke.
A stale probe or a mismatched generation, digest or instance also withholds
only smoke. An explicit {"running": false} is tolerated only during an active
replacement, with no smoke. Unexpected running digests refuse the session.
The lack of a grace
period remains a timing constraint for a real rollout. No approval exists here for a live smoke identity or probes.

## Limits and escalation

The trusted administrator key and Docker administrators can defeat host
protections. Keep the restricted request interface separate. No safety claim
applies against those privileged actors. Live operation needs separate source
instrumentation including application and worker changes, a scoped GitHub
reader, independent containment and lease, a smoke-only identity, protected
storage, publication and a separate installation and observation review.

Withholding new evidence cannot retract a file already read by A. A may still
see a previously complete report during its five-second freshness interval.
Single-file renames alone cannot establish coherent multi-file reads. Require
a separately proven invalidation mechanism and deny that survives observer
loss before live use. Escalate any required reader or timing change to a
separate Package A review. No fallback allows a release.
