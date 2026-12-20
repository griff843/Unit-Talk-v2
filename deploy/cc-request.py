"""Local draft/pack utility. Only reads the explicitly named input files."""
import argparse
import base64
import json
import runpy
from pathlib import Path

policy = runpy.run_path(str(Path(__file__).with_name("cc-release.py")))
require = policy["require"]


def draft(facts, inputs):
    require(facts.keys() == {"helper", "stack", "root", "live", "inventory",
                             "main_sha", "off_host_routes", "restart_inventory"}, "facts fields")
    fields = {"id", "operation", "sha", "target", "not_before", "not_after",
              "longest_interval", "compatible", "cc_only", "allow_restore", "allow_restarts"}
    recovery = inputs["operation"] == "reconcile"
    if recovery:
        fields.update({"retire_attempt", "writer_quiescent", "reconcile_actual", "prior"})
    require(inputs.keys() == fields, "explicit operator fields required")
    data = dict(facts)
    live = data.pop("live")
    relaxed = data.pop("restart_inventory")
    if inputs["allow_restarts"] is True:
        require(inputs["operation"] in ("rollback", "reconcile"), "restart scope")
        data["inventory"] = relaxed
    request = dict(mode="discord-off", prior=inputs["prior"] if recovery else live)
    for name in ("id", "operation", "target", "sha"):
        request[name] = inputs[name]
    if recovery:
        require(inputs["reconcile_actual"] == live, "live digest")
    data.update({k: v for k, v in inputs.items() if k not in request})
    data.update(schema="cc-release-request/v1", request=request)
    policy["validate_payload"](data)
    return data


def pack(payload, signature, manifest=None, bundle=None):
    data = policy["parse"](payload)
    policy["validate_payload"](data)
    parts = dict(payload=payload, signature=signature)
    if data["request"]["operation"] in ("deploy", "advance"):
        parts.update(manifest=manifest, bundle=bundle)
    else:
        require(manifest is None and bundle is None, "unexpected image evidence")
    require(all(parts.values()), "missing input")
    return dict(action="release", **{k: base64.b64encode(v).decode() for k, v in parts.items()})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(required=True, dest="action")
    builder = commands.add_parser("draft")
    builder.add_argument("facts", type=Path)
    builder.add_argument("inputs", type=Path)
    packer = commands.add_parser("pack")
    packer.add_argument("payload", type=Path)
    packer.add_argument("signature", type=Path)
    packer.add_argument("--manifest", type=Path)
    packer.add_argument("--bundle", type=Path)
    args = parser.parse_args()
    if args.action == "draft":
        result = draft(policy["parse"](args.facts.read_bytes()), policy["parse"](args.inputs.read_bytes()))
    else:
        result = pack(args.payload.read_bytes(), args.signature.read_bytes(),
                      args.manifest.read_bytes() if args.manifest else None,
                      args.bundle.read_bytes() if args.bundle else None)
    output = json.dumps(result, sort_keys=True, indent=2)
    require(len(output) + 1 <= policy["LIMIT"], "oversized request")
    print(output)
