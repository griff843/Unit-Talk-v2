"""Synthetic-only contract tests. Run through cc-collector.test.ts with python3 -I -B."""
import copy
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch


def deny(event, args):
    if event.startswith(("socket.", "subprocess.", "os.exec", "os.spawn", "os.system",
                         "os.fork", "os.posix_spawn")):
        raise RuntimeError("external I/O prohibited")


sys.addaudithook(deny)
os.umask(0o077)
host_api = runpy.run_path("deploy/cc-host.py")
Host = host_api["Host"]
api = Host.general.__globals__
A = api["policy"]
B = runpy.run_path("deploy/cc-collector.py")
Refusal = B["Refusal"]
Hold = A["Hold"]
sha = "a" * 40
stack = "b" * 40
original, target, newer = ["sha256:" + x * 64 for x in "abc"]
program = dict(host=Path("deploy/cc-host.py").read_bytes(),
               engine=Path("deploy/cc-release.py").read_bytes())
helper = hashlib.sha256(program["host"] + program["engine"]).hexdigest()
cases = []


def record(name):
    assert name not in cases
    cases.append(name)


def rejected(name, call, exception=Refusal, reason=None):
    try:
        call()
    except exception as exc:
        if reason is not None:
            assert str(exc) == reason, (name, str(exc), reason)
        if exception is Refusal:
            assert exc.__context__ is None and "private" not in str(exc)
        record(name)
        return
    raise AssertionError("accepted " + name)


class Simulation:
    def __init__(self, interval=300):
        self.time = 10000
        self.interval = interval
        self.root = "/fixture"
        self.revision = sha
        self.calls = 0
        self.jobs = dict(complete=True, items=[])
        self.nodes = {
            "manual": dict(resolved=True, classes=["other"], calls=["reusable"]),
            "reusable": dict(resolved=True, classes=["discord"], calls=[]),
            "schedule": dict(resolved=True, classes=["alert"], calls=[]),
        }
        self.register = dict(revision="r1", complete=True, host=["timer"],
                             external=["vendor"], developer=["hook"])
        self.live = dict(digest=original, instance="first", started=1)
        self.inventory = "0" * 64
        self.change = lambda frame: None
        self.binding = B["discover"](self, self.time)
        self.binding.pop("main_checked_at")
        self.sessions = set()
        self.collector = B["Collector"](lambda: self.time, self, A, self.sessions)

    def main(self):
        self.calls += 1
        return self.revision

    def runs(self):
        return dict(observed_at=self.time, **self.jobs)

    def tree(self, revision):
        return dict(observed_at=self.time, sha=revision, workflows=self.nodes, complete=True)

    def registry(self):
        return dict(observed_at=self.time, **self.register)

    def frame(self):
        now = self.time
        switches = {key: True for key in A["TARGETS"] | {"extra"}}
        coverage = B["fingerprint"]([self.binding, sorted(switches)])
        frame = dict(**program, generation="boot", complete=True, timestamp=now,
                     changed=False, stack=stack, root=self.root, inventory=self.inventory,
                     platform={k: "v1" for k in ("networks", "volumes", "api", "schema", "edge", "auth")},
                     switches=switches, routes=sorted(switches), continuous=True,
                     all_routes_inventoried=True, all_switches_read=True, enabled=[], polling=[],
                     human_capper=False, cards=False, threads=False, alerts=False,
                     gateway_connected=False, monitoring=True, outstanding=False,
                     policy="p1", interval_source="timers", live=self.live, streams={}, guards={},
                     intervals={k: self.interval for k in
                                A["SOURCES"] | set(self.binding["off_host_routes"])},
                     smoke=dict(timestamp=now, live=dict(self.live), generation="boot",
                                signin=True, page=True, api_compatible=True, schema_compatible=True))
        for source in A["SOURCES"]:
            cells = {k: dict(through=now, complete=True, count=0, events=[])
                     for k in A["COUNTERS"]}
            frame["streams"][source] = dict(identity=source, generation="boot", seq=now,
                                             heartbeat=now, watermark=now, complete=True, cells=cells)
        for key in ("independent_deny", "lease_held", "off_host_quiet"):
            frame["guards"][key] = dict(issuer=key, policy="p1", coverage=coverage,
                                        timestamp=now, generation="boot", value=True, expires=now+8)
        self.change(frame)
        return frame

    def tick(self, op=None):
        result = self.collector.sample(op)
        self.time += 1
        return result

    def history(self, seconds=300):
        for _ in range(seconds):
            self.tick()
        return self

    def operation(self, number=1, mode="deploy", destination=target, **fields):
        req = dict(id=f"{number}-1", operation=mode, mode="discord-off", sha=sha,
                   prior=self.live["digest"], target=destination)
        data = dict(request=req, schema="cc-release-request/v1", helper=helper, stack=stack,
                    root=self.root, inventory=self.inventory, **self.binding,
                    longest_interval=self.interval, not_before=self.time,
                    not_after=self.time+7200, compatible=True, cc_only=True,
                    allow_restore=True, allow_restarts=False)
        data.update(fields)
        raw = json.dumps(data).encode()
        return dict(request=req, payload=raw, owner_bytes=raw,
                    status=dict(id=req["id"], used=False, active=False, revoked=False, invalidated=False),
                    window=dict(payload_sha256=hashlib.sha256(raw).hexdigest(),
                                opens=self.time, closes=self.time+7200))


def matrix():
    for source in sorted(A["SOURCES"]):
        for key in sorted(A["COUNTERS"]):
            for fault in ("missing", "stale", "null", "bool", "negative", "text",
                          "positive", "hidden", "incomplete"):
                def change(frame):
                    cells = frame["streams"][source]["cells"]
                    cell = cells[key]
                    if fault == "missing":
                        del cells[key]
                    elif fault == "stale":
                        cell["through"] -= 1
                    elif fault == "incomplete":
                        cell["complete"] = False
                    elif fault in ("positive", "hidden"):
                        cell.update(count=int(fault == "positive"), events=[dict(id="attempt", type=sorted(B["EVENTS"][key])[0])])
                    else:
                        cell["count"] = {"null": None, "bool": False, "negative": -1, "text": "0"}[fault]
                sim = Simulation()
                sim.change = change
                reason = {"positive": "activity detected", "hidden": "event mismatch",
                          "missing": "missing measurement"}.get(fault, "counter coverage")
                rejected(f"{source}/{key}/{fault}", sim.tick, reason=reason)
    assert len(cases) == 27 * 9


def discovery():
    sim = Simulation()
    sim.history(21)
    assert sim.calls == 6 and len(sim.binding["off_host_routes"]) == 5
    record("two main reads per complete scan at zero and twenty")
    for state in ("queued", "running", "waiting", "retryable"):
        sim = Simulation()
        sim.jobs["items"].append(dict(state=state, sha=stack, workflow="manual"))
        rejected("other branch indirect sender " + state, sim.tick)
    for kind in ("partial", "secret", "dynamic", "missing", "registry", "moving",
                 "mismatch", "empty", "403", "429", "timeout", "changed-main", "changed-routes"):
        sim = Simulation().history(20)
        last = sim.collector.last_scan
        if kind == "partial":
            sim.jobs["complete"] = False
        elif kind == "secret":
            sim.nodes["manual"]["classes"] = ["unknown"]
        elif kind == "dynamic":
            sim.nodes["manual"]["resolved"] = False
        elif kind == "missing":
            sim.nodes.pop("reusable")
        elif kind == "registry":
            sim.register["complete"] = False
        elif kind == "moving":
            sim.main = iter((sha, stack)).__next__
        elif kind == "mismatch":
            sim.tree = lambda _: dict(observed_at=sim.time, sha=stack, complete=True, workflows=sim.nodes)
        elif kind == "empty":
            sim.nodes.clear()
        elif kind == "changed-main":
            sim.revision = stack
        elif kind == "changed-routes":
            sim.register["external"].append("new")
        else:
            def failed():
                raise OSError(kind + " private")
            sim.runs = failed
        rejected(kind, sim.tick, reason="discovery drift" if kind.startswith("changed-") else None)
        if not kind.startswith("changed-"):
            assert sim.collector.last_scan == last
        rejected(kind + " cannot reuse", sim.tick)

def withheld(name, sim, op):
    assert set(sim.tick(op)) == {"platform.json", "off-host-inventory.json",
                                 "isolation.json", "activity.json"}
    record(name)


def faults():
    warm = Simulation().history()
    # Copy independent, fully observed prehistories. Rebind the injected clock.
    def fork():
        sim = copy.deepcopy(warm, {id(A): A})
        sim.collector.clock = lambda: sim.time
        return sim

    policy = "Package A policy refusal"
    sticky = "discard refused session"
    for field in ("continuous", "all_routes_inventoried", "all_switches_read", "monitoring",
                  "human_capper", "cards", "threads", "alerts", "gateway_connected",
                  "outstanding", "complete"):
        sim = fork()
        sim.change = lambda f: f.update({field: not f[field]})
        reason = {"monitoring": "pending work", "outstanding": "pending work",
                  "complete": "partial generation"}.get(field, policy)
        rejected(field, lambda: sim.tick(sim.operation()), reason=reason)
    for field in ("enabled", "polling"):
        sim = fork()
        sim.change = lambda f: f.update({field: ["extra"]})
        rejected(field, lambda: sim.tick(sim.operation()), reason=policy)
    for field in ("independent_deny", "lease_held", "off_host_quiet"):
        for key, value in (("value", False), ("issuer", "writer"), ("coverage", "other"),
                           ("policy", "old"), ("expires", warm.time+5), ("timestamp", 0), ("generation", "old")):
            sim = fork()
            sim.change = lambda f: f["guards"][field].update({key: value})
            rejected(field + "/" + key, lambda: sim.tick(sim.operation()),
                     reason="dependent guard" if key == "issuer" else "isolation unavailable")
    mutations = {
        "missing switch": lambda f: f["switches"].pop("game-threads"),
        "extra switch enabled": lambda f: f["switches"].update(extra=False),
        "unlisted route": lambda f: f["routes"].append("unknown"),
        "source missing": lambda f: f["streams"].pop("host"),
        "interval missing": lambda f: f["intervals"].pop("host"),
        "unknown interval": lambda f: f["intervals"].update(host=None),
        "wrong generation": lambda f: f.update(generation="restart"),
        "discontinuous": lambda f: f["streams"]["host"].update(seq=3),
        "duplicate": lambda f: f["streams"]["host"].update(seq=f["timestamp"]-1),
        "watermark": lambda f: f["streams"]["host"].update(watermark=f["timestamp"]-2),
        "missing heartbeat": lambda f: f["streams"]["host"].update(heartbeat=0),
        "restarted": lambda f: f["streams"]["host"].update(generation="restart"),
        "mixed generation": lambda f: f["smoke"].update(generation="next"),
        "old instance": lambda f: f["smoke"]["live"].update(instance="old"),
        "wrong digest": lambda f: f["smoke"]["live"].update(digest=newer),
        "late probe": lambda f: f["smoke"].update(timestamp=f["timestamp"]-6),
        "platform drift": lambda f: f["platform"].update(edge="v2"),
        "wrong platform": lambda f: f["platform"].update(api=""),
    }
    for key in ("signin", "page", "api_compatible", "schema_compatible"):
        sim = fork()
        sim.change = lambda f: f["smoke"].update({key: False})
        assert set(sim.tick(sim.operation())) == {"platform.json", "off-host-inventory.json",
                                                 "isolation.json", "activity.json"}
        record("withhold only smoke " + key)
    for name, fn in mutations.items():
        sim = fork()
        sim.change = fn
        if name in {"old instance", "wrong digest", "mixed generation", "late probe"}:
            withheld(name, sim, sim.operation())
            continue
        reason = {
            "missing switch": policy, "extra switch enabled": policy,
            "unlisted route": "inventory drift", "source missing": "source inventory",
            "interval missing": "unknown interval", "unknown interval": "unknown interval",
            "wrong generation": "inventory drift", "discontinuous": "discontinuous stream",
            "duplicate": "discontinuous stream", "watermark": "discontinuous stream",
            "missing heartbeat": "source liveness", "restarted": "source liveness",
            "platform drift": "inventory drift", "wrong platform": "missing platform observation",
        }[name]
        rejected(name, lambda: sim.tick(sim.operation()), reason=reason)
        sim.change = lambda _: None
        rejected(name + " sticky", sim.tick, reason=sticky)

    for field, value in (("helper", "b"*64), ("inventory", "b"*64), ("root", "/other"),
                         ("stack", sha), ("main_sha", stack), ("off_host_routes", ["lie"]),
                         ("allow_restarts", True), ("cc_only", False), ("compatible", False), ("longest_interval", 299),
                         ("not_before", warm.time+1), ("not_after", warm.time+1499)):
        sim = fork()
        reason = {"allow_restarts": "restart scope", "not_before": "closed window",
                  "not_after": "insufficient time"}.get(field, "request mismatch")
        rejected("payload " + field, lambda: sim.tick(sim.operation(**{field: value})), reason=reason)
    for name, mutate in {
        "changed bytes": lambda op: op.update(payload=op["payload"]+b" "),
        "bad hash": lambda op: op["window"].update(payload_sha256="0"*64),
        "expired": lambda op: op["window"].update(closes=sim.time),
        "oversized": lambda op: op["window"].update(closes=sim.time+7201),
        "revoked": lambda op: op["status"].update(revoked=True),
        "replay": lambda op: op["status"].update(used=True),
        "unknown status": lambda op: op.pop("status"),
        "wrong operation": lambda op: op["request"].update(operation="advance"),
    }.items():
        sim = fork()
        op = sim.operation()
        mutate(op)
        reason = {"changed bytes": "window binding", "bad hash": "window binding",
                  "expired": "closed window", "oversized": "closed window",
                  "revoked": "unknown or revoked", "replay": "spent request",
                  "unknown status": "unavailable or malformed input", "wrong operation": "request mismatch"}
        rejected(name, lambda: sim.tick(op), reason=reason[name])
    for name, fn in {
        "substituted prior": lambda f: f["live"].update(digest=target),
        "old owner bytes": lambda f: f.update(host=b"other"),
    }.items():
        sim = fork()
        sim.change = fn
        rejected(name, lambda: sim.tick(sim.operation()),
                 reason="prior mismatch" if name == "substituted prior" else "inventory drift")
    for delta in (-1, 1):
        sim = fork()
        sim.time += delta
        rejected("clock " + str(delta), sim.tick, reason="heartbeat gap")
    for age in (0, 5, 6, -1):
        sim = fork()
        sim.change = lambda f: f["smoke"].update(timestamp=sim.time-age)
        if 0 <= age <= 5:
            assert sim.tick(sim.operation())["smoke.json"]["timestamp"] == warm.time-age
            record("age " + str(age))
        else:
            withheld("age " + str(age), sim, sim.operation())
    for interval, cold, valid in ((3150, False, True), (3151, False, False),
                                  (2100, True, True), (2101, True, False)):
        sim = Simulation(interval).history(interval)
        op = sim.operation()
        if cold:
            op["window"].update(opens=10000, closes=17200)
        name = f"W={interval}"
        if valid:
            assert len(sim.tick(op)) == 5
            record(name)
        else:
            rejected(name, lambda: sim.tick(op), reason="insufficient time")
    sim = Simulation().history(299)
    rejected("insufficient prehistory", lambda: sim.tick(sim.operation()), reason=policy)
    sim = fork()
    op = sim.operation()
    sim.tick(op)
    op["status"].update(active=True, used=True)
    sim.change = lambda f: f["guards"]["lease_held"].update(value=False)
    rejected("lease loss within freshness", lambda: sim.tick(op), reason="isolation unavailable")
    sim.change = lambda _: None
    rejected("lease loss sticky", lambda: sim.tick(op), reason=sticky)


class Reader(Host):
    """Use real Package A readers over a private synthetic filesystem."""
    def __init__(self, folder):
        self.root = folder / "deployment"
        self.root.mkdir()
        self.stack, self.version = stack, helper
        (self.root / ".unit-talk-release").write_text(stack)
        self.control = folder / "control"
        self.control.mkdir()
        store = folder / "store"
        store.mkdir()
        api.update(CONTROL=self.control, STORE=store, CONFIG=folder)
        self.sim = Simulation()
        self.sim.root = str(self.root)
        self.replaced = []
        self.now = lambda: self.sim.time
        self.pending_fault = None
        self.op = None
        self.active = False

    def command(self, *args):
        if "ps" in args:
            return "api-id" if args[-1] != "command-center" else "cc-id"
        if args[:2] == ("docker", "inspect"):
            if "-f" in args:
                return "cc-image"
            api_config = dict(Labels={"com.docker.compose.service": "api"})
            return json.dumps([dict(Id="api-id", Image="api-image", State=dict(StartedAt="1"),
                                    Config=api_config, HostConfig={}, Mounts=[],
                                    NetworkSettings=dict(Networks={}))])
        if args[:3] == ("docker", "image", "inspect"):
            value = original if args[-1].endswith(stack) else self.sim.live["digest"]
            return json.dumps([api["IMAGE"] + value])
        raise AssertionError("unexpected command")

    def instance(self):
        return self.sim.live["instance"], self.sim.live["started"], True

    def pin(self, image):
        assert image in (original, target, newer)

    def emit(self, name, data):
        file = self.control / name
        tmp = file.with_suffix(".tmp")
        tmp.write_bytes(data if type(data) is bytes else json.dumps(data).encode())
        tmp.replace(file)

    def marked(self, kind):
        try:
            api["marker"](self.op["request"]["id"], kind)
        except Hold as exc:
            assert str(exc) == "revoked"
            return True
        return False

    def publish(self):
        if self.op:
            self.op["status"].update(used=self.marked("used"), revoked=self.marked("revoked"),
                                     active=self.active)
        try:
            batch = self.sim.collector.sample(self.op)
            for key in ("activity", "isolation", "smoke"):
                if key + ".json" not in batch:
                    (self.control / (key + ".json")).unlink(missing_ok=True)
            for name, data in batch.items():
                self.emit(name, data)
        except Exception:
            for name in ("platform", "off-host-inventory", "activity", "isolation", "smoke"):
                (self.control / (name + ".json")).unlink(missing_ok=True)
            raise

    def wait(self):
        for _ in range(2):
            self.sim.time += 1
            self.publish()

    def consume(self, req):
        super().consume(req)
        self.active = True

    def replace(self, digest):
        self.replaced.append(digest)
        self.sim.live = dict(digest=digest, instance="instance-" + str(len(self.replaced)),
                             started=self.now()+1)
        self.wait()
        if self.pending_fault:
            error, self.pending_fault = self.pending_fault, None
            raise error

    def prepare(self, number, mode="deploy", destination=target, **fields):
        self.active = False
        self.op = None
        self.sim.collector = B["Collector"](self.now, self.sim, A, self.sim.sessions)
        self.sim.time += 1
        self.publish()
        facts = self.facts()
        assert facts["live"] == self.actual() and facts["helper"] == helper
        self.sim.inventory = facts["inventory"]
        self.sim.collector = B["Collector"](self.now, self.sim, A, self.sim.sessions)
        self.sim.time += 1
        self.sim.history()
        self.op = self.sim.operation(number, mode, destination, **fields)
        self.payload = self.op["payload"]
        self.signature = b"fixture"
        self.emit("payload.json", self.payload)
        self.emit("window.json", self.op["window"])
        self.publish()

    def run(self):
        A["run"](self, self.op["request"])

    def outcome(self):
        receipt = self.root / ".cc-release" / (self.op["request"]["id"] + ".json")
        return json.loads(receipt.read_bytes())["outcome"]


class Health:
    def __init__(self, address, port, timeout):
        assert (address, port, timeout) == ("127.0.0.1", 4300, 5)

    def request(self, method, path):
        assert (method, path) == ("GET", "/api/health")

    def getresponse(self):
        stream = io.BytesIO(b'{"ok":true,"service":"command-center"}')
        stream.status = 200
        return stream

    def close(self):
        pass


def integration():
    with TemporaryDirectory() as path:
        folder = Path(path)
        lstat = Path.lstat

        def simulated_uid(file):
            assert file.is_relative_to(folder)
            info = lstat(file)
            return os.stat_result((*info[:4], 0, *info[5:]))

        with patch.object(Path, "lstat", simulated_uid), patch.object(api["http"].client,
                                                                      "HTTPConnection", Health):
            reader = Reader(folder)
            readers(reader)
            # No process or real signature needed for the engine scenarios. The
            # original signature verifier is separately exercised by A's suite.
            def fixture_check(payload, sig):
                assert payload == reader.payload and sig == b"fixture"
            with patch.dict(api, verify_signature=fixture_check):
                transactions(reader)


def readers(reader):
    reader.publish()
    assert len(list(reader.control.iterdir())) == 2
    assert reader.facts()["off_host_routes"] == reader.sim.binding["off_host_routes"]
    record("facts without request")
    rejected("missing signature envelope", lambda: api["verify_signature"](b"", b""), FileNotFoundError)
    (api["CONFIG"] / "allowed_signers").write_bytes(b"invalid")
    rejected("invalid signer", lambda: api["verify_signature"](b"x", b"bad"), Hold)
    f = reader.control / "platform.json"
    f.chmod(0o666)
    rejected("writable file", reader.facts, Hold)
    f.chmod(0o600)
    reader.control.chmod(0o777)
    rejected("writable directory", reader.facts, Hold)
    reader.control.chmod(0o700)
    saved = f.with_suffix(".saved")
    f.rename(saved)
    f.symlink_to(saved)
    rejected("symlink", reader.facts, Hold)
    f.unlink()
    rejected("interrupted publication", reader.facts, FileNotFoundError)
    saved.rename(f)
    with patch.object(Path, "lstat", lambda path: os.stat_result((0o100600, 1, 1, 1, 9, 0, 1, 1, 1, 1))):
        rejected("wrong owner", reader.facts, Hold)
    inventory = "off-host-inventory.json"
    routes = api["evidence"](inventory)
    for age in (0, 60, 61, -1):
        reader.emit(inventory, dict(routes, main_checked_at=reader.now()-age))
        if 0 <= age <= 60:
            reader.routes()
            record("main age " + str(age))
        else:
            rejected("main age " + str(age), reader.routes, Hold)
    reader.emit(inventory, routes)
    actual = reader.actual

    def move():
        reader.emit(inventory, dict(routes, main_sha=stack))
        return actual()

    with patch.object(reader, "actual", move):
        rejected("discovery moved during facts", reader.facts, Hold)
    reader.emit(inventory, routes)
    reader.sim.time += 5
    reader.facts()
    record("old files readable for five seconds")
    reader.sim.time += 1
    rejected("observer loss expires", reader.facts, Hold)


def transactions(reader):
    reader.prepare(1)
    activity = api["evidence"]("activity.json")
    reader.emit("activity.json", dict(activity, main_sha=stack))
    rejected("mixed inventory and activity", lambda: reader.isolated(reader.op["request"]), Hold)
    reader.emit("activity.json", activity)
    reader.run()
    assert reader.outcome() == "success"
    record("deploy")
    rejected("replay", reader.run, Hold)
    reader.prepare(2, "advance", newer)
    reader.run()
    assert reader.outcome() == "success"
    record("advance")
    def broken_split(frame):
        if frame["live"]["digest"] == newer:
            del frame["smoke"]
    reader.sim.change = broken_split
    reader.prepare(3, "rollback", original)
    assert not (reader.control / "smoke.json").exists()
    record("rollback starts despite broken split")
    reader.sim.change = lambda _: None
    reader.wait()
    assert not (reader.control / "smoke.json").exists()
    record("healthy old split still withheld")

    reader.run()
    assert reader.outcome() == "rejoined"
    record("rollback to original")
    reader.sim.change = lambda _: None
    reader.prepare(4)
    reader.pending_fault = RuntimeError("synthetic post-replacement failure")
    rejected("restore after fault", reader.run, RuntimeError)
    assert reader.outcome() == "restored" and reader.actual() == original
    for number, failure in ((40, "signin"), (41, "unready"), (42, "stale"),
                            (43, "previous instance"), (44, "gap")):
        def broken_target(frame):
            if frame["live"]["digest"] == target:
                if failure == "signin":
                    frame["smoke"]["signin"] = False
                elif failure == "stale":
                    frame["smoke"]["timestamp"] -= 6
                elif failure == "previous instance":
                    frame["smoke"]["live"].update(instance="old", digest=original)
                elif failure == "gap" and frame["timestamp"] == frame["live"]["started"]:
                    frame["live"] = {"running": False}
                else:
                    frame.pop("smoke")
        reader.sim.change = broken_target
        reader.prepare(number)
        rejected("missing target smoke " + failure, reader.run, FileNotFoundError)
        assert reader.outcome() == "restored" and reader.actual() == original
        record("restore after " + failure)
    reader.sim.change = lambda _: None
    reader.prepare(5)
    reader.pending_fault = KeyboardInterrupt()
    rejected("interruption", reader.run, KeyboardInterrupt)
    assert reader.outcome() == "unresolved"
    reader.sim.change = lambda frame: frame.pop("smoke")
    reader.prepare(6, "reconcile", original, reconcile_actual=target,
                   retire_attempt="5-1", writer_quiescent=True)
    assert not (reader.control / "smoke.json").exists()
    record("reconciliation omits smoke")
    before = list(reader.replaced)
    reader.run()
    assert reader.outcome() == "reconciled" and before == reader.replaced
    record("reconcile without replacement")
    reader.sim.change = lambda _: None
    reader.prepare(7, "rollback", original)
    api["dispatch"](b'{"action":"revoke","id":"7-1"}')
    rejected("revoked by A", reader.run, Hold)
    rejected("revocation withdraws outputs", reader.wait)
    assert not (reader.control / "activity.json").exists()
    assert not (reader.control / "isolation.json").exists()
    rejected("no network", lambda: api["http"].client.socket.socket(), RuntimeError)


def boundaries():
    for name, events in (("duplicate ID", [dict(id="1", type="request")]*2),
                         ("wrong event", [dict(id="1", type="open")])):
        cell = dict(events=events, count=len(events), through=10, complete=True)
        rejected(name, lambda: B["measure_cell"]("rest", cell, 10), reason="invalid event")
    sim = Simulation()
    sim.tick()
    sim.register.update(revision="r2")
    sim.change = lambda f: f.update(changed=True)
    rejected("registry revision", sim.tick, reason="discovery drift")
    sim = Simulation()
    sim.jobs.update(items=[dict(state="queued", sha="other", workflow="manual")])
    rejected("bad job revision", sim.tick, reason="invalid job revision")
    sim = Simulation()
    sim.change = lambda f: f.update(timestamp=1)
    rejected("frame timestamp", sim.tick, reason="partial generation")
    sim = Simulation()
    sim.tick()
    sim.change = lambda f: setattr(sim, "time", sim.time+1)
    rejected("overrun", sim.tick, reason="sample overrun")
    sim = Simulation().history()
    op = sim.operation()
    sim.tick(op)
    op["status"].update(active=True, used=True)
    sim.live.update(digest=newer)
    rejected("unapproved running digest", lambda: sim.tick(op), reason="unexpected digest")
    sim = Simulation().history()
    sim.live.update(digest=target)
    op = sim.operation(6, "reconcile", original, reconcile_actual=target,
                       retire_attempt="5-1", writer_quiescent=True)
    sim.live.update(digest=newer)
    rejected("reconcile mismatch", lambda: sim.tick(op), reason="reconciliation drift")
    sim = Simulation().history()
    sim.change = lambda f: f.update(live={"running": False})
    rejected("missing before activation", lambda: sim.tick(sim.operation()), reason="missing running instance")

    for kind, events in B["EVENTS"].items():
        for event in events:
            cell = dict(events=[dict(id="dispatch-1", type=event)], count=1,
                        through=10, complete=True)
            rejected(kind + "/" + event, lambda: B["measure_cell"](kind, cell, 10),
                     reason="activity detected")

    for name, reason, fn in [
        ("tree partial", "incomplete or stale discovery",
         lambda s: setattr(s, "tree", lambda _: dict(complete=False))),
        ("job state", "unknown job", lambda s: s.jobs.update(items=[dict(state="unknown")])),
        ("duplicate sender", "sender inventory", lambda s: s.register.update(host=["a", "a"])),
        ("empty classification", "unclassified workflow",
         lambda s: s.nodes["manual"].update(classes=[])),
        ("empty registry", "unverified empty registry", lambda s: s.register.update(host=[])),
    ]:
        sim = Simulation()
        fn(sim)
        rejected(name, sim.tick, reason=reason)
    for source in ("tree", "registry", "runs"):
        sim = Simulation()
        original_call = getattr(sim, source)
        setattr(sim, source, lambda *args: dict(original_call(*args), observed_at=sim.time-1))
        rejected("stale " + source, sim.tick, reason="incomplete or stale discovery")
    sim = Simulation()
    sim.nodes["manual"].update(classes=[], verified_none=True)
    sim.register.update(host=[], verified_none=dict(host=True))
    sim.binding = B["discover"](sim, sim.time)
    sim.binding.pop("main_checked_at")
    sim.tick()
    record("explicit verified empty sources")
    sim = Simulation()
    sim.jobs["items"].append(dict(state="waiting", sha=stack, workflow="manual"))
    tree = sim.tree
    fetched = []

    def harmless(revision):
        fetched.append(revision)
        if revision == sha:
            return tree(revision)
        return dict(tree(revision), workflows={"manual": dict(classes=["other"], calls=[], resolved=True)})

    sim.tree = harmless
    sim.tick()
    assert fetched == [sha, stack]
    record("harmless job at own revision")
    sim.change = lambda f: f.update(changed=True)
    sim.revision = stack
    rejected("rescan on change", sim.tick, reason="discovery drift")

    for key, value in (("identity", "imposter"), ("complete", False)):
        sim = Simulation()
        sim.change = lambda f: f["streams"]["host"].update({key: value})
        rejected("stream " + key, sim.tick, reason="source liveness")
    sim = Simulation()
    sim.change = lambda f: f.update(interval_source="lease_held")
    rejected("interval provenance", sim.tick, reason="dependent guard")

    def lag(frame, age):
        stream = frame["streams"]["host"]
        stream["watermark"] -= age
        for cell in stream["cells"].values():
            cell["through"] -= age

    sim = Simulation()
    sim.change = lambda f: lag(f, 1)
    rejected("first coverage", sim.tick, reason="incomplete initial sample")
    sim = Simulation().history()
    op = sim.operation()
    for age in range(6):
        sim.change = lambda f: lag(f, age)
        assert sim.tick(op)["activity.json"]["end"] == 10300
    record("oldest source lag up to five")
    sim.change = lambda f: lag(f, 6)
    rejected("six seconds lag", lambda: sim.tick(op), reason="stale observation")
    sim = Simulation().history()
    sim.change = lambda f: lag(f, 2)
    rejected("regressing coverage", sim.tick, reason="discontinuous stream")

    for case, reason in [
        ("future opening", "closed window"), ("other ID", "request mismatch"),
        ("owner bytes", "window binding"), ("old instance time", None),
        ("invalidated", "invalidated"), ("window changes", "transaction changed"),
        ("payload changes", "transaction changed"), ("dropped", "lost request"),
        ("regression", "phase regression"), ("active without used", "unknown phase")
    ]:
        sim = Simulation().history()
        op = sim.operation()
        if case == "future opening":
            op["window"]["opens"] += 1
        elif case == "other ID":
            op["request"]["id"] = "45-2"
        elif case == "owner bytes":
            op["owner_bytes"] += b" "
        elif case == "old instance time":
            sim.live["started"] = sim.time
            sim.change = lambda f: f["smoke"].update(timestamp=sim.time-1)
            withheld(case, sim, op)
            continue
        elif case == "invalidated":
            op["status"]["invalidated"] = True
        elif case == "active without used":
            op["status"]["active"] = True
        else:
            sim.tick(op)
            if case == "window changes":
                op["window"]["closes"] -= 1
            elif case == "payload changes":
                op = sim.operation(allow_restore=False)
            elif case == "dropped":
                op = None
            else:
                op["status"]["used"] = True
                sim.tick(op)
                op["status"]["used"] = False
        rejected(case, lambda: sim.tick(op), reason=reason)

    sim = Simulation().history()
    op = sim.operation()
    for used, active in [(False, False), (False, False), (True, False), (True, True)]:
        op["status"].update(used=used, active=active)
        sim.tick(op)
    record("pending through active")
    sim.change = lambda f: f["guards"]["lease_held"].update(value=False)
    rejected("session loss", lambda: sim.tick(op), reason="isolation unavailable")
    sim.change = lambda _: None
    sim.collector = B["Collector"](lambda: sim.time, sim, A, sim.sessions)
    sim.history()
    op["status"].update(used=False, active=False)
    rejected("restart cannot reuse request", lambda: sim.tick(op), reason="spent request")

groups = {"matrix": matrix, "discovery": discovery, "faults": faults, "integration": integration, "boundaries": boundaries}
groups[sys.argv[1]]()
print(json.dumps(cases))
