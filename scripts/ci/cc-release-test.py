"""In-memory observer and engine fixture. Nothing in this process may use the network."""
import json
import runpy
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

def deny(event, _args):
    if event.startswith(("socket.", "subprocess.", "os.system")):
        raise RuntimeError("external IO in fixture")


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
        return dict(request=request, compatible=self.case != "incompatible",
                    provenance=True, cc_only=True, allow_restore=self.case != "unauthorized",
                    inventory="baseline", expires=999 if self.case == "expired" else 9999, longest_interval=310)

    def now(self):
        return self.time

    def wait(self):
        self.time += 10
        if self.case == "cancel":
            raise KeyboardInterrupt()

    def inventory(self):
        return "drift" if self.case == "drift" and self.calls else "baseline"

    def actual(self):
        if self.case == "disconnect" and self.calls:
            raise ConnectionError()
        return self.live

    def isolated(self, request):
        if self.case == "deny-lost" and self.calls:
            raise RuntimeError("lost independent deny")

    def telemetry(self, request):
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

    def pin(self, image):
        if self.case == "pull":
            raise FileNotFoundError()
        self.pins.append(image)

    def replace(self, digest):
        assert self.pins[-2:] == [req["prior"], req["target"]]
        self.calls.append(digest)
        if self.case == "failed-restore" and digest == before:
            raise RuntimeError("restore failed")
        self.live = digest
        if self.case == "startup" and digest == after:
            raise RuntimeError("startup failed")
        if self.case == "lost-lock":
            (self.root / ".unit-talk-writer.lock").unlink()

    def smoke(self, digest):
        assert self.live == digest
        if self.case in {"smoke", "failed-restore", "unauthorized"} and digest == after:
            raise RuntimeError("unhealthy")


def exercise(case, root):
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
        if case == "busy":
            with engine["locked"](root):
                engine["run"](host, req)
        else:
            engine["run"](host, req)
        if case == "repeat":
            engine["run"](host, req)
        if case in {"rollback", "wrong-history"}:
            req.update(operation="rollback", id="43-1", prior=after, target=before)
            if case == "wrong-history":
                req["target"] = "sha256:" + "d" * 64
            engine["run"](host, req)
        outcome = "ok"
    except (Exception, KeyboardInterrupt) as exc:
        outcome = type(exc).__name__
    folder = root / ".cc-release"
    receipt = folder / (req["id"] + ".json")
    current = folder / "current.json"
    return dict(result=outcome, calls=[v[7] for v in host.calls],
                pending=(folder / "pending.json").exists(), time=host.time,
                receipt=json.loads(receipt.read_text())["outcome"] if receipt.exists() else None,
                actual=json.loads(current.read_text())["actual"][7] if current.exists() else None)


with TemporaryDirectory() as directory:
    print(json.dumps(exercise(sys.argv[1], Path(directory))))
