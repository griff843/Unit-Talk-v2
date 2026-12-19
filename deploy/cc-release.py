"""Discord-off CC transaction. Only the host adapter has mutation capability."""
import fcntl
import json
import os
import re
import tempfile
from contextlib import contextmanager

TARGETS = {"official-picks", "best-bets", "game-threads", "strategy-room",
           "trader-insights", "exclusive-insights"}
COUNTERS = {"gateway", "rest", "webhook", "proxy", "blocked", "enqueue",
            "retry", "claim", "send"}
SOURCES = {"runner", "host", "containers"}
DIGEST = r"sha256:[a-f0-9]{64}"


class Hold(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Hold(reason)


def validate(req):
    require(req.keys() == {"id", "mode", "operation", "sha", "prior", "target"}, "request keys")
    require(req["mode"] == "discord-off" and req["operation"] in ("deploy", "rollback"),
            "invalid mode or operation")
    for key, pattern in (("id", r"[1-9][0-9]*-[1-9][0-9]*"), ("sha", r"[a-f0-9]{40}"),
                         ("target", DIGEST), ("prior", DIGEST)):
        require(re.fullmatch(pattern, req[key]), "invalid " + key)
    require(req["prior"] != req["target"], "identical digests")


def write(path, value):
    """Persist before continuing, including across a host restart."""
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as tmp:
        json.dump(value, tmp, sort_keys=True)
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, path)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


@contextmanager
def locked(root):
    path = root / ".unit-talk-writer.lock"
    with path.open("a+") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        def check():
            require(os.path.samestat(os.fstat(stream.fileno()), path.stat()), "lost lock")
            for marker in (".unit-talk-full-writer", ".unit-talk-deploy-inflight"):
                require(not (root / marker).exists(), "other writer")
        check()
        yield check


def verify_off(report, now, since, window):
    # Independent, cumulative telemetry. A quiet sample cannot clear an earlier gap.
    require(type(report["start"]) is int and report["start"] <= since - window
            and type(report["end"]) is int and 0 <= now - report["end"] <= 5,
            "incomplete observation window")
    for key in ("continuous", "all_routes_inventoried", "all_switches_read"):
        require(report[key] is True, key)
    for key in ("human_capper", "cards", "threads", "alerts", "gateway_connected"):
        require(report[key] is False, key)
    require(report["enabled"] == [] and report["polling"] == [], "targets enabled")
    switches = report["switches"]
    require(TARGETS <= switches.keys() and set(report["routes"]) == switches.keys()
            and all(v is True for v in switches.values()), "switch inventory")
    require(report["sources"].keys() == SOURCES, "missing telemetry source")
    for counts in report["sources"].values():
        require(counts.keys() == COUNTERS and all(type(n) is int and n == 0
                                                for n in counts.values()), "activity")


def run(host, req):
    validate(req)
    root = host.root
    state = root / ".cc-release"
    with locked(root) as check:
        require(not state.is_symlink(), "invalid state directory")
        state.mkdir(mode=0o700, exist_ok=True)
        journal = state / "pending.json"
        current = state / "current.json"
        receipt = state / (req["id"] + ".json")
        require(not journal.exists(), "unresolved transaction")
        require(not receipt.exists(), "already attempted")
        record = dict(request=req, outcome="preflight")
        write(receipt, record)
        try:
            transact(host, req, record, current, journal, check)
        except BaseException as exc:
            record["error"] = str(exc) if isinstance(exc, Hold) else type(exc).__name__
            if journal.exists():
                record["outcome"] = "unresolved"
            elif record["outcome"] != "restored":
                record["outcome"] = "refused"
            raise
        finally:
            write(receipt, record)


def transact(host, req, record, current, journal, check):
    prior, target = req["prior"], req["target"]
    if current.exists():
        live = json.loads(current.read_text())
        require(live["actual"] == prior, "release drift")
        if req["operation"] == "rollback":
            require(live["previous"] == target, "rollback not pinned")
    else:
        require(req["operation"] == "deploy", "missing rollback history")
    approval = host.approval()
    require(type(approval["expires"]) is int and approval["request"] == req and approval["compatible"] is True
            and approval["provenance"] is True and approval["cc_only"] is True,
            "unapproved build or compatibility")
    interval = approval["longest_interval"]
    require(type(interval) is int and interval > 0, "unknown interval")
    window = max(300, interval)
    started = host.now()
    baseline = host.inventory()
    require(baseline == approval["inventory"], "unexpected baseline")
    record.update(start=started, inventory=baseline, window=window)

    def fence(expected):
        check()
        require(host.approval() == approval and host.now() < approval["expires"], "authorization")
        require(host.inventory() == baseline, "non-CC drift")
        require(host.actual() == expected, "unexpected running digest")
        host.isolated(req)
        check()

    def gate(expected):
        report = host.telemetry(req)
        require(report["end"] >= record.get("last_verified", 0), "observation regressed")
        verify_off(report, host.now(), started, window)
        fence(expected)
        require(0 <= host.now() - report["end"] <= 5, "observation expired")
        record.update(last_verified=report["end"], start_of_coverage=report["start"],
                      zero_counts=report["sources"], killed=sorted(report["switches"]))
        return report["end"]

    def observe(expected):
        gate(expected)
        host.smoke(expected)
        deadline = host.now() + window
        while gate(expected) < deadline:
            host.wait()
        host.smoke(expected)
        record["observed_until"] = gate(expected)

    gate(prior)
    host.smoke(prior)
    for image in (prior, target):
        gate(prior)
        host.pin(image)
    gate(prior)
    record["outcome"] = "pending"
    write(journal, record)
    try:
        gate(prior)
        host.replace(target)
        observe(target)
    except Exception as cause:
        record["activation_error"] = type(cause).__name__
        # No blind retry. Unknown digest, isolation or lock means manual reconciliation.
        if approval["allow_restore"] is True:
            fence(target)
            record["outcome"] = "restoring"
            write(journal, record)
            fence(target)
            host.replace(prior)
            observe(prior)
            record.update(actual=prior, outcome="restored")
            write(journal, record)
            journal.unlink()
        raise
    record.update(actual=target, previous=prior, outcome="success")
    write(current, record)
    journal.unlink()
