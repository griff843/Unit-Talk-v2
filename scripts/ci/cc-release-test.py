"""In-memory observer and engine fixture. Nothing in this process may use the network."""
import json
import os
import subprocess
import runpy
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

def deny(event, _args):
    if event.startswith(("socket.", "subprocess.", "os.system")):
        raise RuntimeError("external IO in fixture")


os.umask(0o077)
sys.addaudithook(deny)
adapter = runpy.run_path("deploy/cc-host.py")
engine = adapter["policy"]
before, after = ("sha256:" + c * 64 for c in "ab")
req = dict(id="42-1", operation="deploy", sha="f" * 40, target=after, prior=before,
           mode="discord-off")


class Fixture:
    def __init__(self, root, case):
        self.root = root
        self.case = case
        self.time = 1000
        self.live = before
        self.pins = []
        self.calls = []

    def approval(self):
        request = dict(req)
        if self.case == "changed-approval":
            request["sha"] = "d" * 40
        recovery = self.case.startswith("recover-")
        attempt = "42-1" if self.case.startswith("interrupted-") else "43-1"
        return dict(request=request, retire_attempt="44-1" if self.case == "recover-wrong" else attempt,
                    reconcile_actual=after if self.case.startswith("interrupted-split") else before,
                    writer_quiescent=self.case != "recover-busy",
                    allow_restarts=recovery and self.case != "recover-unapproved-restart", compatible=self.case != "incompatible",
                    provenance=True, cc_only=True, allow_restore=self.case != "unauthorized",
                    inventory="restarted" if self.case == "fresh-restart" and req["operation"] == "rollback" else "baseline",
                    expires=999 if self.case == "expired" else 9999, longest_interval=310)

    def now(self):
        return self.time

    def wait(self):
        self.time += 10
        if self.case == "cancel":
            raise KeyboardInterrupt()

    def instance(self):
        if req["operation"] == "reconcile":
            return ("stack", 1000, self.case != "recover-stopped")
        return ("other" if self.case == "compose-changed" and self.calls else "id", 1000, True)

    def inventory(self, *, allow_restarts=False):
        if req["operation"] == "reconcile" and self.case in {"recover-restart", "recover-unapproved-restart"}:
            return "baseline" if allow_restarts else "changing start time"
        if req["operation"] == "reconcile" and self.case == "recover-drift":
            return "changed image"
        if self.case in {"fresh-restart", "unapproved-restart"} and req["operation"] == "rollback":
            return "restarted"
        return "drift" if self.case == "drift" and self.calls else "baseline"

    def actual(self):
        if self.case == "disconnect" and self.calls:
            raise ConnectionError()
        return self.live

    def isolated(self, request):
        if self.case == "deny-lost" and self.calls:
            raise RuntimeError("lost independent deny")

    def telemetry(self, request):
        if req["operation"] == "reconcile" and self.case == "recover-gap":
            raise RuntimeError("observation lost")
        if self.case.startswith("pre-") and (self.root / ".cc-release/pending.json").exists():
            if self.case == "pre-drift":
                self.live = after
            raise KeyboardInterrupt() if self.case == "pre-cancel" else RuntimeError()
        switches = dict.fromkeys(engine["TARGETS"], True)
        report = dict(start=650, end=self.time, continuous=True, all_routes_inventoried=True,
                      all_switches_read=True, human_capper=False, cards=False, threads=False,
                      alerts=False, gateway_connected=False, enabled=[], polling=[],
                      switches=switches, routes=list(switches),
                      sources={s: dict.fromkeys(engine["COUNTERS"], 0)
                               for s in engine["SOURCES"]})
        if self.case.startswith("counter-"):
            report["sources"]["containers"][self.case[8:]] = 1
        elif self.case == "unknown-target":
            report["routes"].append("unmapped")
        elif self.case == "gateway":
            report["gateway_connected"] = True
        elif self.case == "missing":
            del switches["official-picks"]
        elif self.case == "stale":
            report["end"] -= 8
        elif self.case == "partial":
            report["start"] = 700
        elif self.case == "delivery":
            report["human_capper"] = True
        elif self.case == "webhook":
            report["sources"]["runner"]["webhook"] = 1
        elif self.case == "late-gap" and self.calls:
            report["continuous"] = False
        return report

    def check_stack_image(self, digest):
        if self.case == "stack-drift" and self.calls:
            raise engine["Hold"]("unrelated stack")
        assert digest == before

    def pin(self, image):
        if self.case == "pull":
            raise FileNotFoundError()
        self.pins.append(image)

    def replace(self, digest):
        assert self.pins[-2:] == [req["prior"], req["target"]]
        self.calls.append(digest)
        if self.case in {"interrupted-prior", "interrupted-split", "interrupted-split-rollback"} and req["operation"] == "deploy":
            if self.case.startswith("interrupted-split"):
                self.live = after
            raise KeyboardInterrupt()
        if self.case in {"compose-unchanged", "compose-changed"}:
            raise subprocess.CalledProcessError(1, "compose")
        if self.case == "compose-timeout":
            raise subprocess.TimeoutExpired("compose", 1)
        if self.case == "failed-restore" and digest == before:
            raise RuntimeError("restore failed")
        self.live = digest
        if self.case == "startup" and digest == after:
            raise RuntimeError("startup failed")
        if self.case == "lost-lock":
            (self.root / ".unit-talk-writer.lock").unlink()

    def smoke(self, digest):
        assert self.live == digest
        if self.case == "interrupted-api" and self.calls:
            raise RuntimeError("API down during deploy")
        if self.case.startswith("recover-") and req["operation"] != "deploy":
            raise RuntimeError("API down")
        if req["operation"] == "rollback" and (self.case == "bad-target" or
                (self.case == "unhealthy-split" and digest == after)):
            raise RuntimeError("unhealthy")
        if self.case in {"smoke", "failed-restore", "unauthorized"} and digest == after:
            raise RuntimeError("unhealthy")


def host_contract(root, case):
    """Run real host checks with synthetic observer, Docker and HTTP transports."""
    clock = Fixture(root, case)
    events = []
    host = adapter["Host"].__new__(adapter["Host"])
    host.root, host.stack, host.version = root, "0" * 40, "1" * 64
    host.now, host.wait = clock.now, clock.wait
    bindings = host.approval.__globals__

    endpoint = dict(NetworkID="network", EndpointID="one", IPAddress="1", Aliases=["api"])

    def command(*args):
        if args[:2] == ("docker", "inspect"):
            if "{{json .State}}" in args:
                return json.dumps(dict(Running=True, StartedAt="origin"))
            if "-f" in args:
                return "image-id"
            return json.dumps([dict(Id="api-id", Image="api-version", State={"StartedAt": "origin"},
                                   Config={"Labels": {"com.docker.compose.service": "api"}},
                                   HostConfig={}, Mounts=[], NetworkSettings={"Networks": {"app": endpoint}})])
        if "ps" in args:
            return "cc-id" if "command-center" == args[-1] else "api-id"
        if args[:3] == ("docker", "image", "inspect"):
            return json.dumps([adapter["IMAGE"] + clock.live])
        if args[:2] == ("docker", "tag"):
            return ""
        if "up" in args:
            override = json.loads(Path(args[args.index("up") - 1]).read_text())
            clock.live = override["services"]["command-center"]["image"].split("@")[1]
            events.append(clock.live[7])
            return ""
        raise AssertionError("unexpected command")

    class Health:
        status = 200

        def __init__(self, address, port, timeout):
            assert (address, port) == ("127.0.0.1", 4300)

        def request(self, method, path):
            assert (method, path) == ("GET", "/api/health")

        def getresponse(self):
            return self

        def read(self, size):
            return b'{"ok":true,"service":"command-center"}'

        def close(self):
            pass

    def report(name):
        base = dict(timestamp=clock.now(), request=req)
        if name == "platform.json":
            return dict(base, stack=host.stack, networks="net", volumes="vol", api="api",
                        schema="schema", edge="edge", auth="auth")
        if name == "approval.json":
            return dict(clock.approval(), helper=host.version, stack=host.stack,
                        root=str(root), inventory=expected)
        if name == "isolation.json":
            return dict(base, independent_deny=True, lease_held=True, job_active=True)
        if name == "activity.json":
            return dict(base, **clock.telemetry(req))
        if name == "smoke.json":
            return dict(base, digest=clock.live, signin=not (case == "edge" and clock.live == after),
                        page=True, api_compatible=True, schema_compatible=True)
        raise AssertionError("unexpected evidence source")

    bindings["evidence"] = report
    bindings["http"].client.HTTPConnection = Health
    host.command = command
    expected = host.inventory()
    if case == "network":
        stable = host.inventory(allow_restarts=True)
        endpoint.update(EndpointID="two", IPAddress="2", MacAddress="changed")
        assert expected != host.inventory()
        assert stable == host.inventory(allow_restarts=True)
        for key in ("NetworkID", "Aliases", "IPAMConfig", "DriverOpts"):
            old = endpoint.copy()
            endpoint[key] = "drift"
            assert stable != host.inventory(allow_restarts=True)
            endpoint.clear()
            endpoint.update(old)
        return dict(result="ok")
    try:
        engine["run"](host, req)
    except engine["Hold"]:
        pass
    receipt = json.loads((root / ".cc-release" / "42-1.json").read_text())
    return dict(calls=events, receipt=receipt["outcome"])


def exercise(case, root):
    if case in ("adapter", "edge", "network"):
        return host_contract(root, case)
    if case == "host":
        # Exercise the real argument builder. Read the short-lived override
        # while it exists, without spawning a process or loading a live file.
        host = adapter["Host"].__new__(adapter["Host"])
        commands = []

        def capture(*args):
            override = None
            if "up" in args:
                override = json.loads(Path(args[args.index("up") - 1]).read_text())
            commands.append([list(args), override])
        host.command = capture
        for digest in (before, after):
            host.pin(digest)
        host.replace(after)
        host.replace(before)
        return commands
    host = Fixture(root, case)
    if case == "hold":
        req["mode"] = "hold"
    if case == "bad-sha":
        req["sha"] = "main"
    if case == "wrong-digest":
        host.live = after
    if case == "pending":
        (root / ".cc-release").mkdir()
        (root / ".cc-release" / "pending.json").write_text("{}")
    if case == "full-writer":
        (root / ".unit-talk-full-writer").mkdir()
    try:
        if case.startswith("interrupted-"):
            try:
                engine["run"](host, req)
            except KeyboardInterrupt:
                assert case != "interrupted-api"
            except RuntimeError as exc:
                assert case == "interrupted-api" and str(exc) == "API down during deploy"
                assert host.calls == [after, before]
            req.update(operation="reconcile", id="43-1", prior=after, target=before)
            engine["run"](host, req)
            if case == "interrupted-split-rollback":
                req.update(operation="rollback", id="44-1")
                engine["run"](host, req)
        elif case == "busy":
            with engine["locked"](root):
                engine["run"](host, req)
        else:
            engine["run"](host, req)
        if case.startswith("recover-"):
            req.update(operation="rollback", id="43-1", prior=after, target=before)
            try:
                engine["run"](host, req)
            except RuntimeError as error:
                assert str(error) == "API down"
            else:
                raise AssertionError("unhealthy rollback passed")
            assert host.calls == [after, before]
            if case == "recover-interrupted":
                (root / ".cc-release/current.json").unlink()
            if case == "recover-wrong-image":
                host.live = after
            req.update(operation="reconcile", id="44-1")
            engine["run"](host, req)
        if case == "repeat":
            engine["run"](host, req)
        if case == "stacked":
            req.update(id="44-1", prior=after, target="sha256:" + "c" * 64)
            engine["run"](host, req)
        if case in {"rollback", "wrong-history", "stack-drift", "unhealthy-split", "fresh-restart", "unapproved-restart", "bad-target"}:
            req.update(operation="rollback", id="43-1", prior=after, target=before)
            if case == "wrong-history":
                req["target"] = "sha256:" + "d" * 64
            engine["run"](host, req)
        outcome = "ok"
    except (Exception, KeyboardInterrupt) as exc:
        outcome = type(exc).__name__
    folder = root / ".cc-release"
    if folder.exists() and case != "pending":
        assert folder.stat().st_mode & 0o777 == 0o711
        assert all(p.stat().st_mode & 0o077 == 0 for p in folder.glob("*.json"))
    if case not in {"lost-lock", "bad-sha", "hold"}:
        assert (root / ".unit-talk-writer.lock").stat().st_mode & 0o004
    receipt = folder / (req["id"] + ".json")
    current = folder / "current.json"
    return dict(result=outcome, calls=[v[7] for v in host.calls],
                pending=(folder / "pending.json").exists(), time=host.time,
                receipt=json.loads(receipt.read_text())["outcome"] if receipt.exists() else None,
                actual=json.loads(current.read_text())["actual"][7] if current.exists() else None)


with TemporaryDirectory() as directory:
    print(json.dumps(exercise(sys.argv[1], Path(directory))))
