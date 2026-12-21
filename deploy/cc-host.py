"""Installed, restricted host command. Accept JSON on stdin, never shell arguments.

Provision separately with a forced command, fixed working directory and trusted
root-owned policy/observer files. Neither CI nor the deploy user issues evidence.
"""
import base64
import hashlib
import re
import http.client
import json
import os
import runpy
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ENGINE = Path(__file__).with_name("cc-release.py")
policy = runpy.run_path(str(ENGINE))
require = policy["require"]
IMAGE = "ghcr.io/griff843/unit-talk-v2/command-center@"
CONTROL = Path("/run/unit-talk-cc")
COMPOSE = ["docker", "compose", "-f", "docker-compose.yml", "--profile", "command-center"]


def sha(data):
    return hashlib.sha256(data).hexdigest()


CONFIG = Path("/etc/unit-talk-cc")
STORE = Path("/var/lib/unit-talk-cc")
GH = "/usr/local/lib/unit-talk-cc/gh-2.108.0"
REPO = "griff843/Unit-Talk-v2"
KEY = b"sk-ssh-ed25519@openssh.com"
NAMESPACE = "unit-talk-cc-release"


def trusted(path, directory=False):
    info = path.lstat()
    require(info.st_uid == 0 and not info.st_mode & 0o022 and
            (stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode), "untrusted file")


def read(directory, name):
    trusted(directory, True)
    trusted(directory / name)
    return (directory / name).read_bytes()


def evidence(name):
    return policy["parse"](read(CONTROL, name))


def marker(identifier, kind, create=False):
    require(re.fullmatch("[1-9][0-9]*-[1-9][0-9]*", identifier), "request ID")
    trusted(STORE, True)
    require(not STORE.resolve().is_relative_to(Path.cwd().resolve()), "ID store inside deployment")
    path = STORE / (kind + "-" + identifier)
    if not create:
        try:
            path.lstat()
        except FileNotFoundError:
            return
        require(False, "revoked")
    try:
        with path.open("xb") as stream:
            os.fsync(stream.fileno())
    except FileExistsError:
        require(kind == "revoked", "already used")
    fd = os.open(STORE, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def field(buf):
    size = int.from_bytes(buf[:4], "big")
    require(len(buf) >= 4 + size, "truncated SSH field")
    return buf[4:4+size], buf[4+size:]


def verify_signature(payload, signature):
    signers = read(CONFIG, "allowed_signers")
    lines = [line.split() for line in signers.splitlines() if line.strip()]
    require(len(lines) == 1 and len(lines[0]) >= 3 and lines[0][:2] == [b"owner", KEY],
            "one owner security key required")
    public_key = lines[0][2]
    with tempfile.TemporaryDirectory() as tmp:
        keyfile, sigfile = Path(tmp) / "allowed", Path(tmp) / "signature"
        keyfile.write_bytes(signers)
        sigfile.write_bytes(signature)
        subprocess.run(["/usr/bin/ssh-keygen", "-Y", "verify", "-I", "owner", "-n", NAMESPACE,
                        "-f", str(keyfile), "-s", str(sigfile)], input=payload,
                       env={}, capture_output=True, timeout=5, check=True)

    # SSHSIG v1 wraps a public key, namespace, reserved field, hash and signature.
    lines = signature.splitlines()
    require(lines[0] == b"-----BEGIN SSH SIGNATURE-----" and
            lines[-1] == b"-----END SSH SIGNATURE-----", "signature armor")
    blob = base64.b64decode(b"".join(lines[1:-1]), validate=True)
    require(blob[:10] == b"SSHSIG\x00\x00\x00\x01", "signature version")
    key, rest = field(blob[10:])
    namespace, rest = field(rest)
    reserved, rest = field(rest)
    algorithm, rest = field(rest)
    signed, rest = field(rest)
    require(key == base64.b64decode(public_key, validate=True)
            and namespace == NAMESPACE.encode() and not reserved and not rest
            and algorithm in (b"sha256", b"sha512"), "signature binding")
    kind, body = field(signed)
    value, flags = field(body)
    require(kind == KEY and len(value) == 64 and len(flags) == 5
            and flags[0] & 5 == 5, "authenticator presence and verification required")


def provenance(req, manifest, bundle):
    require("sha256:" + sha(manifest) == req["target"] and bundle, "manifest or bundle")
    trusted(Path(GH).parent, True)
    trusted(Path(GH))
    with tempfile.TemporaryDirectory() as tmp:
        artifact = Path(tmp) / "manifest"
        artifact.write_bytes(manifest)
        proof = Path(tmp) / "bundle.json"
        proof.write_bytes(bundle)
        root = Path(tmp) / "trusted_root.jsonl"
        root.write_bytes(read(CONFIG, "trusted_root.jsonl"))
        env = {"HOME": tmp, "GH_NO_UPDATE_NOTIFIER": "1", "PATH": "/usr/bin:/bin"}
        version = subprocess.run([GH, "--version"], env=env, capture_output=True, timeout=5,
                                 check=True).stdout.split()
        require(version[:3] == [b"gh", b"version", b"2.108.0"], "verifier version")
        subprocess.run([GH, "attestation", "verify", str(artifact), "--bundle", str(proof),
                        "--custom-trusted-root", str(root), "--repo", REPO,
                        "--signer-workflow", REPO + "/.github/workflows/cc-image.yml",
                        "--source-ref", "refs/heads/main", "--source-digest", req["sha"],
                        "--signer-digest", req["sha"], "--deny-self-hosted-runners",
                        "--predicate-type", "https://slsa.dev/provenance/v1"],
                       env=env, capture_output=True, timeout=30, check=True)


def network_inventory(networks, allow_restarts):
    # Keep membership, network IDs, aliases, static IPAM and driver settings.
    # Docker regenerates the endpoint and lease addresses on reconnect.
    if not allow_restarts:
        return networks
    volatile = {"EndpointID", "IPAddress", "IPPrefixLen", "Gateway", "MacAddress",
                "GlobalIPv6Address", "GlobalIPv6PrefixLen", "IPv6Gateway"}
    return {name: {k: v for k, v in data.items() if k not in volatile}
            for name, data in networks.items()}


class Host:
    def __init__(self):
        self.root = Path.cwd()
        self.stack = (self.root / ".unit-talk-release").read_text().strip()
        require(len(self.stack) == 40 and all(c in "0123456789abcdef" for c in self.stack),
                "unknown stack release")
        self.version = sha(Path(__file__).read_bytes() + ENGINE.read_bytes())

    def command(self, *args):
        return subprocess.run(args, check=True, capture_output=True, text=True, timeout=150,
                              env={"PATH": "/usr/bin:/bin", "HOME": str(Path.home()),
                                   "UNIT_TALK_IMAGE_TAG": self.stack}).stdout.strip()

    def general(self, name):
        data = evidence(name)
        require(data["stack"] == self.stack and data["root"] == str(self.root)
                and data["helper"] == self.version and type(data["timestamp"]) is int
                and 0 <= self.now() - data["timestamp"] <= 5 and "request" not in data,
                "stale or unrelated general observation")
        return data

    def routes(self):
        data = self.general("off-host-inventory.json")
        policy["validate_routes"](data)
        require(type(data["main_checked_at"]) is int
                and 0 <= self.now() - data["main_checked_at"] <= 60, "stale main")
        return {k: data[k] for k in ("main_sha", "off_host_routes")}

    def facts(self):
        routes = self.routes()
        live = self.actual()
        inventory = self.inventory()
        restart_inventory = self.inventory(allow_restarts=True)
        require(self.routes() == routes, "inventory moved during facts")
        return dict(helper=self.version, stack=self.stack, root=str(self.root),
                    inventory=inventory, restart_inventory=restart_inventory, live=live, **routes)

    def approval(self):
        verify_signature(self.payload, self.signature)
        data = policy["parse"](self.payload)
        policy["validate_payload"](data)
        require(data["helper"] == self.version and data["stack"] == self.stack
                and data["root"] == str(self.root) and
                (self.root / ".unit-talk-release").read_text().strip() == self.stack, "host binding")
        window = evidence("window.json")
        require(window.keys() == {"payload_sha256", "opens", "closes"}
                and window["payload_sha256"] == sha(self.payload)
                and read(CONTROL, "payload.json") == self.payload
                and type(window["opens"]) is int and type(window["closes"]) is int
                and 0 < window["closes"] - window["opens"] <= 7200, "window")
        self.end = min(window["closes"], data["not_after"])
        require(max(window["opens"], data["not_before"]) <= self.now() < self.end, "outside window")
        marker(data["request"]["id"], "revoked")
        return data

    def consume(self, req):
        data = self.approval()
        require(self.end - self.now() >= 2 * max(300, data["longest_interval"]) + 900,
                "insufficient time")
        marker(req["id"], "used", True)

    def observed(self, req, name):
        data = evidence(name)
        require(data["request"] == req and type(data["timestamp"]) is int and 0 <= self.now() - data["timestamp"] <= 5,
                "stale observation")
        return data

    def isolated(self, req):
        guard = self.observed(req, "isolation.json")
        require(guard["independent_deny"] is True and guard["lease_held"] is True
                and guard["off_host_quiet"] is True, "isolation lost")
        observed = self.routes()
        activity = self.observed(req, "activity.json")
        data = policy["parse"](self.payload)
        require(all(data[k] == activity[k] == value for k, value in observed.items()),
                "off-host inventory changed")

    def telemetry(self, req):
        return self.observed(req, "activity.json")

    def inventory(self, *, allow_restarts=False):
        # Compare actual container identities as well as resolved host inputs.
        ids = self.command(*COMPOSE, "--profile", "command-center-public",
                           "ps", "--all", "--quiet").split()
        require(ids, "no services")
        services = {}
        for container in json.loads(self.command("docker", "inspect", *ids)):
            config = container["Config"]
            service = config["Labels"]["com.docker.compose.service"]
            if service != "command-center":
                services[container["Id"]] = [service, container["Image"],
                    None if allow_restarts else container["State"]["StartedAt"], sha(json.dumps(
                        [config, container["HostConfig"], container["Mounts"],
                         network_inventory(container["NetworkSettings"]["Networks"], allow_restarts)],
                        sort_keys=True).encode())]
        require("api" in {v[0] for v in services.values()}, "missing API")
        files = {str(p): sha(p.read_bytes()) for pattern in
                 (".unit-talk-release", ".env*", "docker-compose.yml", "Caddyfile",
                  "caddy-sites/*", "command-center-auth/*")
                 for p in self.root.glob(pattern) if p.is_file()}
        # Observer fingerprints network/volume definitions, auth, schema and edge.
        facts = self.general("platform.json")
        require(0 <= self.now() - facts["timestamp"] <= 5 and facts["stack"] == self.stack
                and all(isinstance(facts[k], str) and facts[k].strip() for k in
                        ("networks", "volumes", "api", "schema", "edge", "auth")),
                "platform observation")
        return sha(json.dumps([services, files, {key: facts[key] for key in
                   ("networks", "volumes", "api", "schema", "edge", "auth")}],
                   sort_keys=True).encode())

    def instance(self):
        cid = self.command(*COMPOSE, "ps", "--all", "-q", "command-center")
        require(cid and len(cid.split()) == 1, "ambiguous CC")
        status = json.loads(self.command("docker", "inspect", "-f", "{{json .State}}", cid))
        require(type(status["Running"]) is bool and status["StartedAt"], "unknown CC state")
        return cid, status["StartedAt"], status["Running"]

    def actual(self):
        cid = self.command(*COMPOSE, "ps", "--all", "-q", "command-center")
        require(cid and len(cid.split()) == 1, "ambiguous CC")
        image = self.command("docker", "inspect", "-f", "{{.Image}}", cid)
        refs = json.loads(self.command("docker", "image", "inspect",
                                       "-f", "{{json .RepoDigests}}", image))
        values = [ref[len(IMAGE):] for ref in refs if ref.startswith(IMAGE)]
        require(len(values) == 1, "ambiguous image")
        return values[0]

    def check_stack_image(self, digest):
        tag = IMAGE.rstrip("@") + ":" + self.stack
        refs = json.loads(self.command("docker", "image", "inspect",
                                       "-f", "{{json .RepoDigests}}", tag))
        require([ref for ref in refs if ref.startswith(IMAGE)] == [IMAGE + digest],
                "stack image mismatch")

    def pin(self, digest):
        # Require pre-staging. No registry pulls or implicit builds at activation.
        self.command("docker", "image", "inspect", IMAGE + digest)
        self.command("docker", "tag", IMAGE + digest, "unit-talk-cc-retain:" + digest[7:])

    def replace(self, digest):
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json") as override:
            json.dump({"services": {"command-center": {"image": IMAGE + digest}}}, override)
            override.flush()
            self.command(*COMPOSE, "-f", override.name, "up", "-d", "--no-deps",
                         "--no-build", "--pull", "never", "--wait", "--wait-timeout", "90",
                         "command-center")

    def smoke(self, digest):
        conn = http.client.HTTPConnection("127.0.0.1", 4300, timeout=5)
        try:
            conn.request("GET", "/api/health")
            res = conn.getresponse()
            require(res.status == 200 and json.loads(res.read(2048)) ==
                    {"ok": True, "service": "command-center"}, "CC health")
        finally:
            conn.close()
        # Independent, digest-bound read-only edge and compatibility probes.
        report = self.observed(self.approval()["request"], "smoke.json")
        require(report["digest"] == digest and all(report[k] is True for k in
                ("signin", "page", "api_compatible", "schema_compatible")), "smoke")

    @staticmethod
    def now():
        return int(time.time())

    @staticmethod
    def wait():
        time.sleep(2)


def dispatch(raw):
    message = policy["parse"](raw)
    action = message["action"]
    if action == "revoke":
        require(message.keys() == {"action", "id"}, "revocation fields")
        marker(message["id"], "revoked", True)
        return {"revoked": message["id"]}
    if action == "facts":
        require(message.keys() == {"action"}, "facts fields")
        return Host().facts()
    require(action == "release", "action")
    host = Host()
    host.payload = base64.b64decode(message["payload"], validate=True)
    host.signature = base64.b64decode(message["signature"], validate=True)
    req = host.approval()["request"]
    fields = {"action", "payload", "signature"}
    if req["operation"] in ("deploy", "advance"):
        fields.update({"manifest", "bundle"})
        require(message.keys() == fields, "image fields")
        provenance(req, base64.b64decode(message["manifest"], validate=True),
                   base64.b64decode(message["bundle"], validate=True))
    require(message.keys() == fields, "release fields")
    policy["run"](host, req)
    return {"verified": req}


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(json.dumps(dispatch(sys.stdin.buffer.read(policy["LIMIT"] + 1)), sort_keys=True))
    except BaseException as error:
        print("CC HOLD", type(error).__name__, file=sys.stderr)
        sys.exit(1)
