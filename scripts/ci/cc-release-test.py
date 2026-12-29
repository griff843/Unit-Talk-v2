"""In-memory observer and engine fixture. Nothing in this process may use the network."""
import base64
import hashlib
import json
import shutil
import struct
from unittest.mock import patch
import os
import subprocess
import runpy
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

def deny(event, _args):
    if event == "subprocess.Popen" and _args[0] == "node" and _args[1][1:3] == ["-e", SIGN]:
        return
    if event == "subprocess.Popen" and _args[0] == "/usr/bin/ssh-keygen" and _args[1][1:3] == ["-Y", "verify"]:
        return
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

    def consume(self, request):
        pass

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
                    cc_only=True, allow_restore=self.case != "unauthorized",
                    inventory="restarted" if self.case == "fresh-restart" and req["operation"] == "rollback" else "baseline",
                    not_after=999 if self.case == "expired" else 9999, longest_interval=310)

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
            report["sources"]["off-host"]["webhook"] = 1
        elif self.case == "late-gap" and self.calls:
            report["continuous"] = False
        return report

    def check_stack_image(self, digest):
        if self.case == "stack-drift" and req["operation"] == "rollback":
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
            return json.dumps([adapter["IMAGE"] + (before if args[-1].endswith(host.stack) else clock.live)])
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
            return dict(timestamp=clock.now(), root=str(root), helper=host.version, stack=host.stack, networks="net", volumes="vol", api="api",
                        schema="schema", edge="edge", auth="auth")
        if name == "off-host-inventory.json":
            return dict(timestamp=clock.now(), root=str(root), helper=host.version, stack=host.stack,
                        main_checked_at=clock.now(), **routes)
        if name == "isolation.json":
            return dict(base, independent_deny=True, lease_held=True, off_host_quiet=True)
        if name == "activity.json":
            return dict(base, **routes, **clock.telemetry(req))
        if name == "smoke.json":
            return dict(base, digest=clock.live, signin=not (case == "edge" and clock.live == after),
                        page=True, api_compatible=True, schema_compatible=True)
        raise AssertionError("unexpected evidence source")

    bindings["evidence"] = report
    bindings["http"].client.HTTPConnection = Health
    host.command = command
    routes = dict(main_sha="f"*40, off_host_routes=["one"])
    expected = host.inventory()
    host.payload = json.dumps(routes).encode()
    host.approval = lambda: dict(clock.approval(), inventory=expected)
    host.consume = clock.consume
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


def encode(data):
    return json.dumps(data).encode()


# Standard Node crypto supplies ephemeral Ed25519 keys only inside this process.
# Construct the OpenSSH test wire format with synthetic authenticator flags.
SIGN = r"""
const {createHash, generateKeyPairSync, sign} = require('node:crypto');
const {publicKey, privateKey} = generateKeyPairSync('ed25519');
const bytes = Buffer.from;
const join = Buffer.concat;
const digest = (alg, data) => createHash(alg).update(data).digest();
function field(value) {
  const b = bytes(value), len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return join([len, b]);
}
const alg = 'sk-ssh-ed25519@openssh.com', app = 'ssh:fixture';
const key = join([field(alg), field(bytes(publicKey.export({format:'jwk'}).x, 'base64url')), field(app)]);
const flags = bytes([Number(process.argv[1]), 0, 0, 0, 1]);
const body = join([field(process.argv[2]), field(''), field('sha512')]);
const msg = join([bytes('SSHSIG'), body, field(digest('sha512', require('node:fs').readFileSync(0)))]);
const value = sign(null, join([digest('sha256', app), flags, digest('sha256', msg)]), privateKey);
const signature = join([bytes('SSHSIG'), bytes([0,0,0,1]), field(key), body,
                        field(join([field(alg),field(value),flags]))]);
console.log('owner '+alg+' '+key.toString('base64'));
console.log('-----BEGIN SSH SIGNATURE-----\n'+signature.toString('base64')+'\n-----END SSH SIGNATURE-----');
"""


def signed(payload, flags=5, namespace="unit-talk-cc-release"):
    output = subprocess.run(["node", "-e", SIGN, str(flags), namespace], input=payload,
                            capture_output=True, check=True).stdout
    return output.split(b"\n", 1)


def refused(fn, reason=None):
    try:
        fn()
    except (engine["Hold"], OSError, subprocess.CalledProcessError, ValueError, KeyError) as exc:
        if isinstance(reason, str):
            assert isinstance(exc, engine["Hold"]) and str(exc) == reason, (reason, exc)
        elif reason is not None:
            assert isinstance(exc, reason), (reason, exc)
        return
    raise AssertionError("unexpected approval")


def secure(root, case):
    # Only synthetic paths and a simulated UID. Exercise actual mode/type checks.
    api = adapter["dispatch"].__globals__
    tool = runpy.run_path("deploy/cc-request.py")
    tool["draft"].__globals__["policy"] = engine
    conf, store, control = [root.parent / (root.name + s) for s in ("-keys", "-ids", "-obs")]
    for folder in (conf, store, control):
        folder.mkdir()
    api.update(CONFIG=conf, STORE=store, CONTROL=control)
    verifier = conf / "gh"
    verifier.touch()
    api["GH"] = str(verifier)
    (conf / "trusted_root.jsonl").write_bytes(b"synthetic")
    original = Path.lstat
    def stat(path):
        info = original(path)
        if path.is_relative_to(root.parent):
            return os.stat_result((*info[:4], 0, *info[5:]))
        return info
    Path.lstat = stat

    clock = Fixture(root, case)
    clock.time = 1000
    clock.wait = lambda: setattr(clock, "time", clock.time + 155)
    stack = "0" * 40
    (root / ".unit-talk-release").write_text(stack)
    host = adapter["Host"].__new__(adapter["Host"])
    host.root, host.stack, host.version = root, stack, "1" * 64
    host.now, host.wait, host.actual = clock.now, clock.wait, clock.actual
    host.instance = lambda: ("cc", 1, True)
    api["Host"] = lambda: host
    routes = dict(main_sha="d"*40, off_host_routes=["workflow-one", "external"])
    generic = dict(root=str(root), stack=stack, helper=host.version)
    mode = {"missing": False, "bound": False, "error": "", "stack": before}
    def observer(name):
        if mode["missing"]:
            raise FileNotFoundError()
        if name == "window.json":
            return engine["parse"]((control / name).read_bytes())
        now = clock.now()
        if name == "platform.json":
            return dict(generic, timestamp=now)
        if name == "off-host-inventory.json":
            data = dict(generic, **routes, timestamp=now, main_checked_at=now)
            if mode["error"] == "old":
                data["main_checked_at"] -= 61
            if mode["error"] == "unknown":
                del data["main_checked_at"]
            if mode["error"] == "moved":
                data["main_sha"] = "a"*40
            if mode["error"] == "missing-route":
                data["off_host_routes"] = ["external"]
            if mode["error"] == "extra-route":
                data["off_host_routes"] = routes["off_host_routes"] + ["extra"]
            if mode["error"] == "no-inventory":
                raise FileNotFoundError()
            return data
        assert mode["bound"], name
        data = dict(timestamp=now, request=dict(req))
        if mode["error"] == "other":
            data["request"]["id"] = "999-1"
        if name == "isolation.json":
            data.update(independent_deny=True, lease_held=True, off_host_quiet=True)
            if mode["error"] == "absent":
                del data["off_host_quiet"]
            if mode["error"] == "loud":
                data["off_host_quiet"] = False
        elif name == "activity.json":
            data.update(clock.telemetry(req), **routes)
            if mode["error"] == "activity-sha":
                data["main_sha"] = "0"*40
            if mode["error"] == "activity-routes":
                data["off_host_routes"] = ["external"]
            if mode["error"] in engine["SOURCES"]:
                del data["sources"][mode["error"]]
            if mode["error"] == "runner":
                data["sources"]["runner"] = data["sources"].pop("off-host")
        else:
            raise AssertionError(name)
        return data

    api["evidence"] = observer
    host.inventory = lambda **kw: host.general("platform.json")["helper"]
    host.check_stack_image = lambda d: engine["require"](d == mode["stack"], "stack")
    host.pin = clock.pin
    host.smoke = clock.smoke
    def replace(digest):
        clock.replace(digest)
        if mode["error"] == "post-revoke":
            dispatch(encode(dict(action="revoke", id=req["id"])))
        if mode["error"] == "post-expire":
            clock.time += 7201
        if mode["error"] == "interrupt":
            raise KeyboardInterrupt()
        if mode["error"] == "restore" and digest == req["target"]:
            raise RuntimeError("failure")
    host.replace = replace
    dispatch = api["dispatch"]
    facts = dispatch(b'{"action":"facts"}')
    assert facts == dict(generic, inventory=host.version, restart_inventory=host.version, live=before, **routes)
    mode["bound"] = True
    real_run = subprocess.run
    def stub(args, **kwargs):
        if args[0] != str(verifier):
            return real_run(args, **kwargs)
        if args[1] == "--version":
            return subprocess.CompletedProcess(args, 0, b"gh version 2.108.0")
        assert args[1:3] == ["attestation", "verify"]
        assert hashlib.sha256(Path(args[3]).read_bytes()).hexdigest() == req["target"][7:]
        assert Path(args[args.index("--custom-trusted-root")+1]).read_bytes() == b"synthetic"
        expected = json.loads(Path(args[args.index("--bundle")+1]).read_bytes())
        for option, value in expected.items():
            if option not in args or (args[args.index(option)+1] if option != "--deny-self-hosted-runners"
                                      else True) != value:
                raise subprocess.CalledProcessError(1, args)
        return subprocess.CompletedProcess(args, 0)
    subprocess.run = stub

    keys = conf / "allowed_signers"
    win = control / "window.json"
    payload_file = control / "payload.json"
    def prepare(number, operation="deploy", manifest=b"one", target=None, recovery=None, **overrides):
        facts["live"] = clock.live
        inputs = dict(operation=operation, id=str(number)+"-1", sha="f"*40,
                      target=target or "sha256:"+hashlib.sha256(manifest).hexdigest(),
                      not_before=clock.now(), not_after=clock.now()+7200,
                      longest_interval=310, compatible=True, cc_only=True, allow_restore=True,
                      allow_restarts=False)
        inputs.update(overrides)
        if recovery:
            inputs.update(recovery)
        data = tool["draft"](facts, inputs)
        req.update(data["request"])
        raw = encode(data)
        key, sig = signed(raw)
        keys.write_bytes(key+b"\n")
        payload_file.write_bytes(raw)
        win.write_bytes(encode(dict(payload_sha256=hashlib.sha256(raw).hexdigest(),
                                    opens=clock.now(), closes=clock.now()+7200)))
        if operation in ("deploy", "advance"):
            bundle = {"--repo":"griff843/Unit-Talk-v2",
                      "--signer-workflow":"griff843/Unit-Talk-v2/.github/workflows/cc-image.yml",
                      "--source-ref":"refs/heads/main", "--source-digest":req["sha"],
                      "--signer-digest":req["sha"], "--deny-self-hosted-runners":True}
            return tool["pack"](raw, sig, manifest, encode(bundle))
        return tool["pack"](raw, sig)

    packet = prepare(1)
    call = lambda: dispatch(encode(packet))
    pending = root / ".cc-release/pending.json"
    current = root / ".cc-release/current.json"
    if case == "signed":
        raw = payload_file.read_bytes()
        key = keys.read_bytes()
        signature = base64.b64decode(packet["signature"])
        api["verify_signature"](raw, signature)
        refused(lambda: api["verify_signature"](raw + b" ", signature), subprocess.CalledProcessError)
        for flags in (0, 1, 4):
            candidate, sig = signed(raw, flags)
            keys.write_bytes(candidate+b"\n")
            refused(lambda: api["verify_signature"](raw, sig),
                    "authenticator presence and verification required")
        candidate, sig = signed(raw, 5, "wrong")
        keys.write_bytes(candidate+b"\n")
        refused(lambda: api["verify_signature"](raw, sig), subprocess.CalledProcessError)
        refused(call, subprocess.CalledProcessError)
        for bad in [key+key, b"", key.replace(api["KEY"], b"ssh-ed25519")]:
            keys.write_bytes(bad)
            refused(call, "one owner security key required")
        keys.write_bytes(key)
        keys.chmod(0o666)
        refused(call, "untrusted file")
        keys.chmod(0o600)
        refused(lambda: dispatch(b'{"action":"facts","action":"facts"}'), "duplicate key")
        refused(lambda: dispatch(b'{"action":"facts","x":1}'), "facts fields")
        padded = b'{"action":"facts"}'.ljust(262144)
        assert dispatch(padded) == facts
        refused(lambda: dispatch(padded+b" "), "oversized object")
        refused(lambda: dispatch(b'{"action":"release"}'), KeyError)
        refused(lambda: engine["parse"](b'{"a":{"b":1,"b":1}}'), "duplicate key")
        refused(lambda: engine["validate_payload"](dict(json.loads(raw), extra=True)), "payload fields")
        changed = encode(dict(json.loads(raw), allow_restore=False))
        altered = dict(packet, payload=base64.b64encode(changed).decode())
        refused(lambda: dispatch(encode(altered)), subprocess.CalledProcessError)
        for name in ("stack", "helper", "root"):
            wrong = encode(dict(json.loads(raw), **{name: "2"*len(generic[name]) if name != "root" else "/other"}))
            other, sig = signed(wrong)
            keys.write_bytes(other+b"\n")
            refused(lambda: dispatch(encode(tool["pack"](wrong, sig, b"one", b"bundle"))), "host binding")
        keys.write_bytes(key)
        for name in ("signature", "payload", "bundle", "manifest"):
            missing = packet.copy()
            del missing[name]
            refused(lambda: dispatch(encode(missing)), KeyError if name in ("signature", "payload")
                    else "image fields")
        refused(lambda: dispatch(encode(dict(packet, manifest="YQ=="))), "manifest or bundle")
        refused(lambda: dispatch(encode(dict(packet, signature="YQ=="))), subprocess.CalledProcessError)
        bundle = json.loads(base64.b64decode(packet["bundle"]))
        for name in bundle:
            bad = dict(bundle, **{name:"wrong"})
            refused(lambda: dispatch(encode(dict(packet, bundle=base64.b64encode(encode(bad)).decode()))),
                    subprocess.CalledProcessError)
        verifier.unlink()
        refused(call, FileNotFoundError)
        verifier.touch()
        window = json.loads(win.read_bytes())
        win.unlink()
        refused(call, FileNotFoundError)
        for changes, reason in [(dict(opens=1001), "outside window"),
                                (dict(opens=0, closes=999), "outside window"),
                                (dict(closes=8201), "window"),
                                (dict(closes=2519), "insufficient time"),
                                (dict(payload_sha256="0"*64), "window")]:
            win.write_bytes(encode(dict(window, **changes)))
            refused(call, reason)
        win.write_bytes(encode(window))
        payload_file.write_bytes(raw+b" ")
        refused(call, "window")
        payload_file.write_bytes(raw)
        packet = prepare(1, not_before=clock.now()+1)
        refused(call, "outside window")
        packet = prepare(1, not_before=clock.now()-120, not_after=clock.now()-1)
        refused(call, "outside window")
        packet = prepare(1, not_after=clock.now()+1519)
        refused(call, "insufficient time")
        packet = prepare(1)
        with patch.object(Path, "cwd", return_value=root):
            api["STORE"] = root / "wrong-store"
            api["STORE"].mkdir()
            refused(call, "ID store inside deployment")
            api["STORE"] = store
        store.rmdir()
        refused(call, FileNotFoundError)
        store.mkdir()
        store.chmod(0o777)
        refused(call, "untrusted file")
        store.chmod(0o700)
        mode["missing"] = True
        refused(lambda: dispatch(b'{"action":"facts"}'))
        for op in ["deploy", "advance", "rollback", "reconcile"]:
            packet = prepare(1, op, recovery=dict(prior=before, reconcile_actual=before,
                             retire_attempt="5-1", writer_quiescent=True) if op == "reconcile" else None)
            refused(call)
        with engine["locked"](root):
            dispatch(b'{"action":"revoke","id":"1-1"}')
        mode["missing"] = False
        packet = prepare(1)
        refused(call, "revoked")
        assert not clock.calls
        packet = prepare(2)
        call()
        assert (store / "used-2-1").exists()
        refused(call, "already used")
        shutil.rmtree(root / ".cc-release")
        clock.live = before
        refused(call, "already used")
        assert len(clock.calls) == 1
    elif case == "split-guards":
        packet = prepare(1, "advance")
        refused(call)
        assert not clock.calls
        packet = prepare(2)
        call()
        split = clock.live
        for number, target in enumerate([before, split], 3):
            if target == split:
                refused(lambda: prepare(number, "advance", target=target))
            else:
                # Check engine policy independently of the manifest check.
                req.update(id=str(number)+"-1", operation="advance", prior=split, target=target)
                refused(lambda: engine["run"](clock, req))
        packet = prepare(5, "advance", b"drift")
        clock.live = before
        refused(call)
        clock.live = split
        packet = prepare(6, "rollback", target=before)
        req["sha"] = "e"*40
        refused(lambda: engine["run"](clock, req))
        assert clock.calls == [split]
    elif case == "off-host":
        for i, error in enumerate(["old", "unknown", "moved", "missing-route", "extra-route",
                                   "activity-sha", "activity-routes", "no-inventory", "loud", "absent", "other", "runner", *engine["SOURCES"]]):
            mode["error"] = error
            packet = prepare(i+2)
            reasons = {"old": "stale main", "unknown": KeyError, "moved": "off-host inventory changed",
                       "missing-route": "off-host inventory changed", "extra-route": "off-host inventory changed",
                       "activity-sha": "off-host inventory changed", "activity-routes": "off-host inventory changed",
                       "no-inventory": FileNotFoundError, "loud": "isolation lost", "absent": KeyError,
                       "other": "stale observation"}
            refused(call, reasons.get(error, "missing telemetry source"))
            assert not clock.calls
        mode["error"] = ""
        packet = prepare(20)
        def revoke_before(digest):
            dispatch(encode(dict(action="revoke", id=req["id"])))
        host.pin = revoke_before
        refused(call, "revoked")
        assert not clock.calls
    elif case == "evidence-absent":
        mode["bound"] = False
        def no_bound(name):
            if name in ("isolation.json", "activity.json", "smoke.json"):
                raise FileNotFoundError()
            return observer(name)
        api["evidence"] = no_bound
        assert dispatch(b'{"action":"facts"}') == facts
        refused(call)
        assert not clock.calls
    elif case in ("post-revoke", "post-expire"):
        mode["error"] = case
        refused(call, "revoked" if case == "post-revoke" else "outside window")
        assert len(clock.calls) == 1 and pending.exists()
    else:
        first = req["target"]
        call()
        snapshot = current.read_bytes()
        packet = prepare(2, "advance", b"two")
        second = req["target"]
        if case == "advance-restore":
            mode["error"] = "restore"
            try:
                call()
            except RuntimeError:
                pass
            assert clock.calls == [first, second, first] and current.read_bytes() == snapshot
        elif case.startswith("advance-reconcile"):
            mode["error"] = "interrupt"
            try:
                call()
            except KeyboardInterrupt:
                pass
            assert pending.exists()
            if case.endswith("old"):
                clock.live = first
            recovery = dict(prior=first, reconcile_actual=clock.live, retire_attempt="2-1", writer_quiescent=True)
            if clock.live == first:
                packet = prepare(8, "reconcile", target="sha256:"+"8"*64, recovery=recovery)
                refused(call)
                assert pending.exists()
            packet = prepare(9, "reconcile", target=second, recovery=recovery, sha="e"*40)
            refused(call, "invalid journal")
            assert pending.exists()
            packet = prepare(3, "reconcile", target=second, recovery=recovery)
            call()
            assert not pending.exists()
            if clock.live == first:
                assert current.read_bytes() == snapshot
            else:
                assert json.loads(current.read_bytes())["outcome"] == "split-unverified"
                packet = prepare(4, "advance", b"three")
                refused(call)
            assert clock.calls == [first, second]
        else:
            call()
            packet = prepare(3, "advance", b"three")
            call()
            assert json.loads(current.read_bytes())["previous"] == before
            assert clock.pins[-3:] == [before, second, req["target"]]
            packet = prepare(4, "advance", target=before)
            # Cannot present a new attestation as a route back to the stack.
            refused(call)
            packet = prepare(5, "rollback", target=before)
            call()
            assert clock.live == before and not current.exists() and len(clock.calls) == 4
    return dict(result="ok")


def exercise(case, root):
    if case in ("split-guards", "evidence-absent", "signed", "off-host", "post-expire", "post-revoke") or case.startswith("advance"):
        folder = root / "deploy"
        folder.mkdir()
        return secure(folder, case)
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
    if case in {"changed-approval", "incompatible"}:
        assert not (root / ".unit-talk-writer.lock").exists()
    elif case not in {"lost-lock", "bad-sha", "hold"}:
        assert (root / ".unit-talk-writer.lock").stat().st_mode & 0o004
    receipt = folder / (req["id"] + ".json")
    current = folder / "current.json"
    return dict(result=outcome, calls=[v[7] for v in host.calls],
                pending=(folder / "pending.json").exists(), time=host.time,
                receipt=json.loads(receipt.read_text())["outcome"] if receipt.exists() else None,
                actual=json.loads(current.read_text())["actual"][7] if current.exists() else None)


with TemporaryDirectory() as directory:
    print(json.dumps(exercise(sys.argv[1], Path(directory))))
