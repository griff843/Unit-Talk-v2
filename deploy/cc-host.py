"""Installed, restricted host command. Accept JSON on stdin, never shell arguments.

Provision separately with a forced command, fixed working directory and trusted
root-owned policy/observer files. Neither CI nor the deploy user issues evidence.
"""
import hashlib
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


def evidence(name):
    # No writable, symlinked or caller-selected evidence provider.
    for path in (CONTROL, CONTROL / name):
        info = path.lstat()
        require(info.st_uid == 0 and not info.st_mode & 0o022 and
                (stat.S_ISDIR(info.st_mode) if path == CONTROL else stat.S_ISREG(info.st_mode)),
                "untrusted evidence")
    return json.loads(path.read_bytes())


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

    def approval(self):
        approval = evidence("approval.json")
        require(approval["helper"] == self.version and approval["stack"] == self.stack
                and approval["root"] == str(self.root), "host binding")
        return approval

    def observed(self, req, name):
        data = evidence(name)
        require(data["request"] == req and 0 <= self.now() - data["timestamp"] <= 5,
                "stale observation")
        return data

    def isolated(self, req):
        guard = self.observed(req, "isolation.json")
        require(guard["independent_deny"] is True and guard["lease_held"] is True
                and guard["job_active"] is True, "isolation or job lost")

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
        facts = evidence("platform.json")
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


if __name__ == "__main__":
    os.umask(0o077)
    try:
        request = json.load(sys.stdin)
        policy["run"](Host(), request)
        print(json.dumps({"verified": request}, sort_keys=True))
    except BaseException as error:
        print("CC HOLD", type(error).__name__, file=sys.stderr)
        sys.exit(1)
