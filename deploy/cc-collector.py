"""Offline Command Center evidence reduction. No transport, publication or signing.

One instance represents one continuous observation period and at most one
transaction. Discard a refused instance. Never use its previous output.
"""
from hashlib import sha256
import json
import re


class Refusal(Exception):
    """Only fixed reason codes may cross the observation boundary."""


def check(condition, reason):
    if not condition:
        raise Refusal(reason)


def integer(value):
    return type(value) is int and value >= 0


def fresh(now, timestamp, limit=5):
    check(integer(timestamp) and 0 <= now - timestamp <= limit, "stale observation")


def identifier(value):
    check(isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9._/@:-]{1,240}", value),
          "unknown identity")
    return value


def fingerprint(data):
    return sha256(json.dumps(data, sort_keys=True, allow_nan=False,
                             separators=(",", ":")).encode()).hexdigest()


def observed(response, now):
    check(response["complete"] is True and integer(response["observed_at"])
          and response["observed_at"] == now, "incomplete or stale discovery")


EVENTS = {
    "gateway": {"open", "existing", "reconnect"},
    "rest": {"request"}, "webhook": {"invoke"}, "proxy": {"forward"},
    "blocked": {"denied"}, "enqueue": {"queued"},
    "retry": {"scheduled", "attempted"}, "claim": {"claimed", "stale-reclaim"},
    "send": {"dispatch", "failed"},
}


def measure_cell(kind, cell, watermark):
    events, count = cell["events"], cell["count"]
    check(integer(count) and integer(cell["through"]) and cell["through"] == watermark
          and cell["complete"] is True and type(events) is list, "counter coverage")
    ids = set()
    for event in events:
        identity = identifier(event["id"])
        check(identity not in ids and event["type"] in EVENTS[kind], "invalid event")
        ids.add(identity)
    check(count == len(ids), "event mismatch")
    # Count attempts regardless of delivery outcome. One event invalidates
    # the entire period, so cumulative totals can only remain zero.
    check(not ids, "activity detected")
    return len(ids)


def discover(source, now):
    """The adapter provides classified trees, never secret values or request data."""
    main = source.main()
    check(re.fullmatch("[a-f0-9]{40}", main), "invalid main")
    jobs = source.runs()
    observed(jobs, now)
    check(type(jobs["items"]) is list, "partial jobs")
    roots = [(main, None)]
    for job in jobs["items"]:
        check(job["state"] in {"queued", "running", "waiting", "retryable"},
              "unknown job")
        check(re.fullmatch("[a-f0-9]{40}", job["sha"]), "invalid job revision")
        roots.append((job["sha"], identifier(job["workflow"])))

    routes = set()
    trees = {}
    outstanding = False
    for revision, entry in roots:
        if revision not in trees:
            tree = source.tree(revision)
            observed(tree, now)
            check(tree["sha"] == revision,
                  "partial workflow tree")
            trees[revision] = tree["workflows"]
        workflows = trees[revision]
        check(type(workflows) is dict and workflows, "empty workflow tree")
        pending = [entry] if entry else list(workflows)
        seen = set()
        while pending:
            name = identifier(pending.pop())
            if name in seen:
                continue
            seen.add(name)
            node = workflows[name]
            check(node["resolved"] is True and type(node["calls"]) is list
                  and type(node["classes"]) is list, "unresolved workflow")
            check(node["classes"] or node.get("verified_none") is True, "unclassified workflow")
            pending.extend(node["calls"])
            for kind in node["classes"]:
                check(kind in {"discord", "alert", "other"}, "unclassified reference")
                if kind != "other":
                    routes.add("workflow:" + fingerprint([revision, name, kind]))
                    outstanding |= entry is not None

    registry = source.registry()
    observed(registry, now)
    identifier(registry["revision"])
    for group in ("host", "developer", "external"):
        senders = registry[group]
        check(type(senders) is list and len(set(senders)) == len(senders), "sender inventory")
        check(senders or registry.get("verified_none", {}).get(group) is True,
              "unverified empty registry")
        for sender in senders:
            routes.add(group + ":" + fingerprint([identifier(registry["revision"]),
                                                  identifier(sender)]))
    check(routes and source.main() == main, "unstable inventory")
    check(not outstanding, "outstanding delivery work")
    return dict(main_sha=main, main_checked_at=now, off_host_routes=sorted(routes))


class Collector:
    """Pull exactly one complete sample per second, including before admission."""

    def __init__(self, clock, source, policy, sessions):
        self.sessions = sessions  # injected observation tombstones, never A's ID store
        self.phase = 0
        self.clock = clock
        self.source = source
        self.policy = policy  # Package A's unchanged parse/validation functions
        self.last_scan = None
        self.last_tick = None
        self.last_end = None
        self.cursors = {}
        self.binding = None
        self.payload = None
        self.seen_target = False
        self.refused = False

    def sample(self, operation=None):
        check(not self.refused, "discard refused session")
        self.refused = True
        try:
            result = self._sample(operation)
            # No mutable state shared with the adapter or previous readers.
            result = {name: self.policy["parse"](json.dumps(value, allow_nan=False).encode())
                      for name, value in result.items()}
        except Refusal as failure:
            reason = str(failure)
        except self.policy["Hold"]:
            reason = "Package A policy refusal"
        except Exception:
            reason = "unavailable or malformed input"
        else:
            self.refused = False
            return result
        # Outside the handler so even __context__ cannot expose adapter errors.
        raise Refusal(reason)

    def _sample(self, operation):
        now = self.clock()
        check(integer(now), "clock")
        if self.last_tick is None:
            self.start = now
        else:
            check(now == self.last_tick + 1, "heartbeat gap")
        frame = self.source.frame()
        generation = identifier(frame["generation"])
        check(frame["complete"] is True and integer(frame["timestamp"]) and frame["timestamp"] == now,
              "partial generation")
        if self.last_scan is None or now - self.last_scan >= 20 or frame["changed"] is True:
            candidate = discover(self.source, now)
            if self.last_scan is not None:
                check(self.routes["main_sha"] == candidate["main_sha"]
                      and self.routes["off_host_routes"] == candidate["off_host_routes"],
                      "discovery drift")
            self.routes = candidate
            self.last_scan = now
        check(type(frame["changed"]) is bool, "unknown change state")
        fresh(now, self.last_scan, 60)
        route_set = {k: self.routes[k] for k in ("main_sha", "off_host_routes")}
        general = dict(root=frame["root"], stack=frame["stack"],
                       helper=sha256(frame["host"] + frame["engine"]).hexdigest())
        check(re.fullmatch("[a-f0-9]{40}", general["stack"]) and
              general["root"].startswith("/") and frame["host"] and frame["engine"],
              "platform identity")
        platform = {}
        for key in ("networks", "volumes", "api", "schema", "edge", "auth"):
            value = frame["platform"][key]
            check(isinstance(value, str) and value.strip(), "missing platform observation")
            platform[key] = fingerprint(value)
        switches = frame["switches"]
        targets = frame["routes"]
        check(type(targets) is list and len(set(targets)) == len(targets)
              and all(identifier(t) for t in targets), "target inventory")
        intervals = frame["intervals"]
        coverage = set(route_set["off_host_routes"]) | set(self.policy["SOURCES"])
        check(intervals.keys() == coverage and all(integer(t) and t > 0 for t in intervals.values()),
              "unknown interval")
        interval_source = identifier(frame["interval_source"])
        longest = max(intervals.values())
        epoch = fingerprint([generation, general, platform, route_set, intervals, interval_source,
                             sorted(targets), frame["inventory"], frame["policy"]])
        if self.binding is None:
            self.binding = epoch
        check(self.binding == epoch, "inventory drift")

        reports = {
            "platform.json": dict(general, timestamp=now, **platform),
            "off-host-inventory.json": dict(general, timestamp=now, **self.routes),
        }
        counts, end = self.measure(frame, now)
        activity = dict(start=self.start, end=end, switches=switches, routes=targets,
                        sources=counts, **route_set)
        for key in ("continuous", "all_routes_inventoried", "all_switches_read",
                    "human_capper", "cards", "threads", "alerts", "gateway_connected",
                    "enabled", "polling"):
            activity[key] = frame[key]
        # Apply A's target and activity rules even during prehistory.
        self.policy["verify_off"](activity, now, self.start, 0)
        guard = {}
        issuers = {interval_source, *self.policy["SOURCES"]}
        for key in ("independent_deny", "lease_held", "off_host_quiet"):
            proof = frame["guards"][key]
            issuer = identifier(proof["issuer"])
            check(issuer == key and issuer not in issuers, "dependent guard")
            issuers.add(issuer)
            check(proof["value"] is True
                  and proof["generation"] == generation and integer(proof["timestamp"])
                  and proof["timestamp"] == now
                  and proof["policy"] == identifier(frame["policy"])
                  and proof["coverage"] == fingerprint([route_set, sorted(targets)])
                  and integer(proof["expires"]) and proof["expires"] > now + 5,
                  "isolation unavailable")
            guard[key] = True
        check(frame["monitoring"] is True and frame["outstanding"] is False, "pending work")
        if operation is None:
            check(self.payload is None, "lost request")
        else:
            req = self.bind(operation, now, general, route_set, frame, longest)
            self.policy["verify_off"](activity, now, self.admitted, max(300, longest))
            reports["activity.json"] = dict(activity, request=req, timestamp=now)
            reports["isolation.json"] = dict(guard, request=req, timestamp=now)
            # A deliberately skips health on a broken split before rollback
            # and throughout reconciliation. Never leave an old smoke report.
            digest = frame["live"].get("digest")
            if digest is not None and req["operation"] != "reconcile":
                if digest == req["target"]:
                    self.seen_target = True
                if req["operation"] != "rollback" or self.seen_target:
                    report = self.smoke(frame, req, now)
                    if report is not None:
                        reports["smoke.json"] = report
        check(self.clock() == now, "sample overrun")
        self.last_tick = now
        return reports

    def measure(self, frame, now):
        streams = frame["streams"]
        check(streams.keys() == self.policy["SOURCES"], "source inventory")
        end = now
        totals = {}
        for name, stream in streams.items():
            check(stream["identity"] == name and stream["generation"] == frame["generation"]
                  and integer(stream["heartbeat"]) and stream["heartbeat"] == now and stream["complete"] is True,
                  "source liveness")
            watermark = stream["watermark"]
            fresh(now, watermark)
            end = min(end, watermark)
            seq = stream["seq"]
            check(integer(seq), "sequence")
            if name in self.cursors:
                previous, through = self.cursors[name]
                check(seq == previous + 1 and watermark >= through, "discontinuous stream")
            else:
                check(watermark == self.start, "incomplete initial sample")
            self.cursors[name] = seq, watermark
            cells = stream["cells"]
            check(cells.keys() == self.policy["COUNTERS"], "missing measurement")
            totals[name] = {k: measure_cell(k, cell, watermark) for k, cell in cells.items()}
        check(self.last_end is None or end >= self.last_end, "watermark regression")
        self.last_end = end
        return totals, end

    def bind(self, operation, now, general, routes, frame, longest):
        raw = operation["payload"]
        window = operation["window"]
        check(type(raw) is bytes and raw == operation["owner_bytes"]
              and window.keys() == {"opens", "closes", "payload_sha256"}
              and sha256(raw).hexdigest() == window["payload_sha256"], "window binding")
        data = self.policy["parse"](raw)
        self.policy["validate_payload"](data)
        req = data["request"]
        check(type(operation["owner_bytes"]) is bytes and req == operation["request"] and data["compatible"] and data["cc_only"]
              and data["inventory"] == frame["inventory"]
              and data["longest_interval"] == longest
              and all(data[k] == v for k, v in (general | routes).items()), "request mismatch")
        opens, closes = window["opens"], window["closes"]
        check(integer(opens) and integer(closes) and 0 < closes - opens <= 7200
              and max(opens, data["not_before"]) <= now < min(closes, data["not_after"]),
              "closed window")
        check(not data["allow_restarts"] or req["operation"] in ("rollback", "reconcile"),
              "restart scope")
        status = operation["status"]
        check(status["id"] == req["id"] and status["revoked"] is False,
              "unknown or revoked")
        check(status["invalidated"] is False, "invalidated")
        check(type(status["used"]) is bool and type(status["active"]) is bool
              and (not status["active"] or status["used"]), "unknown phase")
        phase = int(status["used"]) + int(status["active"])
        check(phase >= self.phase, "phase regression")
        if self.payload is None:
            check(phase == 0 and req["id"] not in self.sessions, "spent request")
            self.sessions.add(req["id"])
        live = frame["live"]
        if live.keys() == {"running"} and live["running"] is False:
            check(phase == 2 and req["operation"] != "reconcile", "missing running instance")
        else:
            check(live.get("running", True) is True and identifier(live["instance"])
                  and integer(live["started"]) and live["started"] <= now, "invalid running instance")
            if req["operation"] == "reconcile":
                check(live["digest"] == data["reconcile_actual"], "reconciliation drift")
            elif phase < 2:
                check(live["digest"] == req["prior"], "prior mismatch")
            else:
                check(live["digest"] in (req["prior"], req["target"]), "unexpected digest")
        if phase == 0:
            check(min(closes, data["not_after"]) - now >= 2 * max(300, longest) + 900,
                  "insufficient time")
        if self.payload is None:
            self.payload = raw
            self.window = dict(window)
            self.admitted = now
        else:
            check(raw == self.payload and window == self.window, "transaction changed")
        self.phase = phase
        return req

    @staticmethod
    def smoke(frame, req, now):
        probe = frame.get("smoke")
        live = frame["live"]
        if probe is None:
            return None
        timestamp = probe.get("timestamp")
        if not (integer(timestamp) and 0 <= now - timestamp <= 5
                and live["started"] <= timestamp and probe.get("live") == live
                and integer(probe["live"]["started"])
                and probe.get("generation") == frame["generation"]):
            return None
        verdicts = {}
        for key in ("signin", "page", "api_compatible", "schema_compatible"):
            if probe.get(key) is not True:
                return None
            verdicts[key] = True
        return dict(verdicts, request=req, digest=live["digest"], timestamp=probe["timestamp"])
