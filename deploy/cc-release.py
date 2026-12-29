"""Discord-off CC transaction. Only the host adapter has mutation capability."""
import fcntl
import json
import os
import re
import subprocess
import tempfile
from contextlib import contextmanager

TARGETS = {"official-picks", "best-bets", "game-threads", "strategy-room",
           "trader-insights", "exclusive-insights"}
COUNTERS = {"gateway", "rest", "webhook", "proxy", "blocked", "enqueue",
            "retry", "claim", "send"}
SOURCES = {"off-host", "host", "containers"}
DIGEST = r"sha256:[a-f0-9]{64}"


class Hold(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Hold(reason)


def validate(req):
    require(req.keys() == {"id", "mode", "operation", "sha", "prior", "target"}, "request keys")
    require(req["mode"] == "discord-off" and req["operation"] in ("deploy", "advance", "rollback", "reconcile"),
            "invalid mode or operation")
    for key, pattern in (("id", r"[1-9][0-9]*-[1-9][0-9]*"), ("sha", r"[a-f0-9]{40}"),
                         ("target", DIGEST), ("prior", DIGEST)):
        require(re.fullmatch(pattern, req[key]), "invalid " + key)
    require(req["prior"] != req["target"], "identical digests")


LIMIT = 256 * 1024


def parse(raw):
    def strict(items):
        obj = dict(items)
        require(len(obj) == len(items), "duplicate key")
        return obj
    require(len(raw) <= LIMIT, "oversized object")
    value = json.loads(raw.decode("utf-8"), object_pairs_hook=strict)
    require(isinstance(value, dict), "expected object")
    return value


def validate_routes(data):
    routes = data["off_host_routes"]
    require(re.fullmatch("[0-9a-f]{40}", data["main_sha"]) and isinstance(routes, list)
            and routes and all(isinstance(r, str) and r.strip() for r in routes)
            and len(set(routes)) == len(routes), "off-host inventory")


def validate_payload(data):
    req = data["request"]
    validate(req)
    fields = {"schema", "request", "helper", "stack", "root", "inventory", "main_sha",
              "off_host_routes", "longest_interval", "not_before", "not_after",
              "allow_restarts", "allow_restore", "compatible", "cc_only"}
    if req["operation"] == "reconcile":
        fields.update({"reconcile_actual", "retire_attempt", "writer_quiescent"})
        require(data["writer_quiescent"] is True and data["reconcile_actual"] in
                (req["prior"], req["target"]) and re.fullmatch(r"[1-9][0-9]*-[1-9][0-9]*",
                data["retire_attempt"]), "reconciliation inputs")
    require(data.keys() == fields and data["schema"] == "cc-release-request/v1", "payload fields")
    validate_routes(data)
    require(all(type(data[k]) is bool for k in ("allow_restarts", "allow_restore", "compatible", "cc_only"))
            and all(type(data[k]) is int for k in ("longest_interval", "not_before", "not_after"))
            and data["longest_interval"] > 0 and data["not_before"] < data["not_after"]
            and re.fullmatch("[a-f0-9]{64}", data["helper"])
            and re.fullmatch("[a-f0-9]{64}", data["inventory"])
            and re.fullmatch("[a-f0-9]{40}", data["stack"])
            and isinstance(data["root"], str) and data["root"].startswith("/"), "payload values")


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
    # Linux flock works on a read-only descriptor. Never require the other
    # account to write the lock, even under the host helper's private umask.
    require(not path.is_symlink(), "invalid lock")
    try:
        with path.open("x") as created:
            os.fchmod(created.fileno(), 0o644)
    except FileExistsError:
        pass
    with path.open("r") as stream:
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
    approval = host.approval()
    require(approval["request"] == req and approval["compatible"] is True
            and approval["cc_only"] is True, "unapproved build or compatibility")
    host.consume(req)
    with locked(root) as check:
        require(not state.is_symlink(), "invalid state directory")
        # Other writers need stat access to the two markers, never directory
        # listing or receipt contents. chmod explicitly overrides umask 077.
        state.mkdir(mode=0o711, exist_ok=True)
        state.chmod(0o711)
        journal = state / "pending.json"
        current = state / "current.json"
        receipt = state / (req["id"] + ".json")
        require(journal.exists() == (req["operation"] == "reconcile"), "unexpected journal state")
        require(not receipt.exists(), "already attempted")
        record = dict(request=req, outcome="preflight")
        write(receipt, record)
        try:
            transact(host, req, record, current, journal, check, approval)
        except BaseException as exc:
            record["error"] = str(exc) if isinstance(exc, Hold) else type(exc).__name__
            if journal.exists():
                record["outcome"] = "unresolved"
            elif record["outcome"] != "restored":
                record["outcome"] = "refused"
            raise
        finally:
            write(receipt, record)


def transact(host, req, record, current, journal, check, approval):
    prior, target = req["prior"], req["target"]
    reconcile = req["operation"] == "reconcile"
    interrupted = json.loads(journal.read_text()) if reconcile else None
    current_present = current.exists()
    live = json.loads(current.read_text()) if current_present else None
    advancing = req["operation"] == "advance"
    interrupted_advance = False
    if reconcile:
        previous = interrupted["request"]
        validate(previous)
        require(previous["operation"] in ("deploy", "advance", "rollback")
                and previous["sha"] == req["sha"], "invalid journal")
        interrupted_advance = previous["operation"] == "advance"
        pair = (previous["prior"], previous["target"])
        if previous["operation"] == "deploy":
            pair = pair[::-1]
        require(pair == (prior, target), "unrelated transaction")
        if interrupted_advance:
            require(live is not None and live["previous"] == interrupted["previous"]
                    and live["actual"] in pair, "conflicting advance")
        elif live is not None:
            require((live["actual"], live["previous"]) == pair, "conflicting split")
    elif current_present:
        require(live["actual"] == prior, "release drift")
        if advancing:
            require(live["outcome"] == "success" and target != live["previous"], "invalid advance")
        else:
            require(req["operation"] == "rollback" and live["previous"] == target
                    and live["request"]["sha"] == req["sha"], "rollback not pinned")
            record["split"] = live
    else:
        require(req["operation"] == "deploy", "missing rollback history")
    interval = approval["longest_interval"]
    require(type(interval) is int and interval > 0, "unknown interval")
    window = max(300, interval)
    started = host.now()
    # Only a new, explicitly scoped approval can tolerate service restarts.
    # IDs, images, configuration, networks and platform facts stay bound.
    inventory = host.inventory
    if req["operation"] in ("rollback", "reconcile") and approval.get("allow_restarts") is True:
        def inventory():
            return host.inventory(allow_restarts=True)
        record["allow_restarts"] = True
    baseline = inventory()
    require(baseline == approval["inventory"], "unexpected baseline")
    record.update(start=started, inventory=baseline, window=window)

    def fence(expected):
        check()
        require(host.approval() == approval and host.now() < approval["not_after"], "authorization")
        require(inventory() == baseline, "non-CC drift")
        require(host.actual() == expected, "unexpected running digest")
        host.isolated(req)
        check()
        require(host.approval() == approval, "authorization changed")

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

    if reconcile:
        # Independently attest settled engine state after an interruption.
        # Never use this path to start, stop, pull or replace a container.
        expected = approval["reconcile_actual"]
        require(expected in (prior, target) and previous["id"] != req["id"]
                and approval["retire_attempt"] == previous["id"]
                and approval["writer_quiescent"] is True, "unapproved reconciliation")
        instance = host.instance()
        require(instance[2] is True, "stack image stopped")
        deadline = host.now() + window
        while True:
            host.check_stack_image(interrupted["previous"] if interrupted_advance else target)
            require(host.instance() == instance, "stack image restarted")
            if gate(expected) >= deadline:
                break
            host.wait()
        require(current.exists() == current_present and
                (not current_present or json.loads(current.read_text()) == live) and
                json.loads(journal.read_text()) == interrupted, "release state changed")
        fence(expected)
        record.update(outcome="reconciled", actual=expected, retired=previous["id"],
                      health_verified=False)
        write(current.parent / (req["id"] + ".json"), record)
        if interrupted_advance:
            if expected == target:
                write(current, dict(record, previous=interrupted["previous"], outcome="split-unverified"))
            else:
                require(live["actual"] == prior, "changed advance history")
        elif expected == prior:
            # Interrupted activation reached the split. Retain its fence
            # and rollback history. Only the pending marker may be retired.
            write(current, dict(record, previous=target, outcome="split-unverified"))
        elif current_present:
            current.unlink()
        journal.unlink()
        return

    # Preserve one reversible split. The only way back is an independently
    # authorized pinned rollback to the stack image, verified again at exit.
    rejoining = req["operation"] == "rollback"
    stack_digest = live["previous"] if advancing else (target if rejoining else prior)
    record["previous"] = stack_digest
    host.check_stack_image(stack_digest)
    gate(prior)
    if not rejoining:
        host.smoke(prior)
    for image in ((stack_digest, prior, target) if advancing else (prior, target)):
        gate(prior)
        host.pin(image)
    gate(prior)
    prior_instance = host.instance()
    record["outcome"] = "pending"
    write(journal, record)
    try:
        gate(prior)
    except BaseException:
        # No replacement issued. Only resolve our own journal under the same
        # lock with positive evidence that the original service is intact.
        check()
        require(host.actual() == prior and inventory() == baseline
                and host.instance() == prior_instance, "uncertain prior")
        require(json.loads(journal.read_text()) == record, "journal changed")
        check()
        journal.unlink()
        raise
    try:
        host.replace(target)
        observe(target)
        host.check_stack_image(stack_digest)
        gate(target)
    except Exception as cause:
        record["activation_error"] = type(cause).__name__
        # No blind retry. Unknown digest, isolation or lock means manual reconciliation.
        if isinstance(cause, subprocess.CalledProcessError) and host.actual() == prior:
            # Compose can fail before touching CC. Do not infer that from
            # digest alone. Require the same running container and start time.
            gate(prior)
            require(prior_instance[2] and host.instance() == prior_instance, "prior instance changed")
            gate(prior)
            journal.unlink()
            raise
        # Never automatically put a potentially broken split image back
        # after a rollback. An unverified result stays fenced.
        if not rejoining and approval["allow_restore"] is True:
            fence(target)
            record["outcome"] = "restoring"
            write(journal, record)
            fence(target)
            host.replace(prior)
            observe(prior)
            host.check_stack_image(stack_digest)
            gate(prior)
            record.update(actual=prior, outcome="restored")
            write(journal, record)
            journal.unlink()
        raise
    record.update(actual=target, outcome="success")
    if rejoining:
        host.check_stack_image(target)
        gate(target)
        record["outcome"] = "rejoined"
        write(journal, record)
        current.unlink()
    else:
        write(current, record)
    journal.unlink()
