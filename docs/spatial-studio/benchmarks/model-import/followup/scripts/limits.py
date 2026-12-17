#!/usr/bin/env python3
"""Asset-size tiers against a disposable editor, and in headless Chromium.

    limits.py server  <work-dir> <results.jsonl>
    limits.py browser <work-dir> <results.jsonl>

`server` derives a throwaway image per tier from a locally built editor image
(EDITOR_IMAGE, default spatial-studio-editor:c494f832), patches the compiled 16 MiB cap and
the Next.js proxy body limit, and runs it with no network, its own data directory and a random
token. It never talks to, or shares storage with, a running deployment. Server memory is
memory.peak of that container's cgroup.
"""

import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASE = os.environ.get("EDITOR_IMAGE", "spatial-studio-editor:c494f832")
MiB = 1024 * 1024
TIERS = [16, 32, 64, 128, 256]
NAME = "followup-tier-editor"
MEMORY = "2g"

PATCH = r"""
const fs = require('fs'), path = require('path')
const cap = process.env.CAP, proxy = process.env.PROXY
let caps = 0, proxies = 0
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) { walk(file); continue }
    if (!/\.(js|json)$/.test(entry.name)) continue
    const before = fs.readFileSync(file, 'utf8')
    let after = before
      .replace(/0x1000000(?=,"\w+",0,function\(\w+\)\{let \w+;if\(\w+\.byteLength<28)/g, () => (caps++, cap))
      .replace(/(\.byteLength<28\|\|\w+\.byteLength>)0x1000000/g, (m, head) => (caps++, head + cap))
      .replace(/("?proxyClientMaxBodySize"?:\s*)17825792/g, (m, head) => (proxies++, head + proxy))
    if (after !== before) fs.writeFileSync(file, after)
  }
}
walk('/app/apps/editor/.next/server')
for (const file of ['/app/apps/editor/server.js', '/app/apps/editor/.next/required-server-files.json']) {
  const before = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, before.replace(/("?proxyClientMaxBodySize"?:\s*)17825792/g, (m, head) => (proxies++, head + proxy)))
}
console.log(JSON.stringify({ caps, proxies }))
if (!caps || !proxies) process.exit(1)
"""


def docker(*args, check=True, timeout=600):
    return subprocess.run(["docker", *args], capture_output=True, text=True, check=check, timeout=timeout)


def tier_image(mib):
    tag = f"spatial-import-followup:editor-{mib}mib"
    with tempfile.TemporaryDirectory() as context:
        Path(context, "patch.cjs").write_text(PATCH)
        Path(context, "Dockerfile").write_text(
            f"FROM {BASE}\nUSER root\nCOPY patch.cjs /tmp/patch.cjs\n"
            f"RUN --network=none CAP={mib * MiB} PROXY={(mib + 1) * MiB} node /tmp/patch.cjs && rm /tmp/patch.cjs\nUSER node\n"
        )
        docker("build", "-q", "-t", tag, context)
    return tag


def cgroup_bytes(container_id, leaf):
    path = Path(f"/sys/fs/cgroup/system.slice/docker-{container_id}.scope/{leaf}")
    return int(path.read_text()) if path.exists() else None


def server_trial(work, image, mib, concurrency):
    data = Path(tempfile.mkdtemp(prefix="followup-editor-data.", dir=work / "out"))
    os.chown(data, 1000, 1000)
    token = secrets.token_hex(24)
    docker("rm", "-f", NAME, check=False)
    cid = docker(
        "run", "-d", "--name", NAME, "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--memory", MEMORY, "--memory-swap", MEMORY, "--oom-score-adj", "900", "--cpus", "2", "--pids-limit", "256",
        "-v", f"{data}:/data", "-e", f"PASCAL_SCENE_API_TOKEN={token}", "-e", "PASCAL_SCENE_API_RATE_LIMIT=0", image,
    ).stdout.strip()
    probe = [
        "run", "--rm", "--network", f"container:{NAME}", "--read-only", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges", "--user", "65534:65534", "--memory", "4g", "--cpus", "1",
        "-e", f"PROBE_TOKEN={token}", "-v", f"{HERE}:/scripts:ro", "-v", f"{work}/fixtures/probes:/in:ro",
        "--entrypoint", "node", BASE, "/scripts/probe_uploads.mjs",
    ]
    try:
        time.sleep(6)
        docker(*probe, "item", "1", "/in/valid-triangle.glb")
        idle = cgroup_bytes(cid, "memory.current")
        files = [f"/in/tier-{mib}MiB.glb"] * concurrency
        done = docker(*probe, "item", str(concurrency), *files, check=False, timeout=400)
        uploads = [json.loads(x) for x in done.stdout.splitlines() if x.startswith("{")]
        state = json.loads(docker("inspect", "-f", "{{json .State}}", NAME).stdout)
        return {
            "experiment": "server-upload", "cap_mib": mib, "concurrency": concurrency, "container_memory_limit": MEMORY,
            "idle_bytes": idle, "peak_bytes": cgroup_bytes(cid, "memory.peak"),
            "server_running_after": state["Running"], "oom_killed": state["OOMKilled"],
            "uploads": [{k: v for k, v in u.items() if k != "body"} for u in uploads],
            "probe_error": f"exit {done.returncode}: {done.stderr[-300:]}" if done.returncode else None,
        }
    finally:
        docker("rm", "-f", NAME, check=False)
        shutil.rmtree(data, ignore_errors=True)


def server(work, sink):
    for mib in TIERS:
        image = tier_image(mib)
        try:
            for concurrency in (1, 2):
                record = server_trial(work, image, mib, concurrency)
                sink.write(json.dumps(record) + "\n")
                sink.flush()
                peak = (record["peak_bytes"] or 0) / MiB
                statuses = [u.get("status", u.get("error")) for u in record["uploads"]]
                seconds = [u["seconds"] for u in record["uploads"]]
                print(f"cap {mib:>3} MiB x{concurrency}  status {statuses}  {seconds}s  peak {peak:7.0f} MiB  oom={record['oom_killed']}", flush=True)
                if record["oom_killed"] or not record["server_running_after"]:
                    break
        finally:
            docker("rmi", "-f", image, check=False)


def browser(work, sink):
    files = [f"probes/tier-{m}MiB.glb" for m in TIERS] + [
        "glb/dense-1m.glb", "../out/opt/dense-1m__gt-draco.glb", "../out/opt/dense-1m__gt-meshopt.glb",
        "../out/opt/dense-1m__gp-simplify50.glb",
        "glb/texture-4k.glb", "../out/opt/texture-4k__gt-webp.glb", "../out/opt/texture-4k__gt-resize1k.glb",
        "../out/opt/texture-4k__gp-ktx2-etc1s.glb",
        "probes/texture-16384.glb", "probes/nodes-200k.glb",
        "../out/bench/dwg/atmos-2007.acadrust-direct/first/ATMOS-DC22S.glb",
        "../out/bench/dwg/atmos-2007.acadrust-direct-0.1mm/first/ATMOS-DC22S.glb",
        "../out/bench/dwg/atmos-2007.ocs-step-occt/first/model.glb",
    ]
    for relative in files:
        path = (work / "fixtures" / relative).resolve()
        label = str(path.relative_to(work))
        started = time.monotonic()
        done = docker(
            "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
            "--user", "65534:65534", "--memory", "3g", "--memory-swap", "3g", "--oom-score-adj", "900", "--cpus", "2",
            "--pids-limit", "512", "--tmpfs", "/tmp:rw,size=512m", "-e", "HOME=/tmp", "-w", "/tools",
            "-v", f"{work}/fixtures/bin/measure:/measure:ro", "-v", f"{HERE}/browser_load.mjs:/tools/browser_load.mjs:ro",
            "-v", f"{path}:/in/{path.name}:ro", "spatial-import-followup:browser",
            "/measure", "180", "node", "browser_load.mjs", "viewer", path.name, check=False, timeout=300,
        )
        record = {"experiment": "browser-load", "path": label, "bytes": path.stat().st_size,
                  "container_memory_limit": "3g", "docker_wall_s": round(time.monotonic() - started, 1)}
        for line in done.stdout.splitlines():
            if line.startswith('{"measure":1'):
                m = json.loads(line)
                record["peak_bytes"] = m["cgroup_peak_bytes"]
                record["timed_out"] = m["timed_out"]
            elif line.startswith('{"mode"'):
                record.update({k: v for k, v in json.loads(line).items() if k != "file"})
        sink.write(json.dumps(record) + "\n")
        sink.flush()
        state = f"parse {record.get('parse_ms')} ms  frame {record.get('first_frame_ms')} ms  tris {record.get('triangles')}" if record.get("ok") else f"FAILED {record.get('error')}"
        print(f"{label:<72} {record['bytes'] / MiB:7.1f} MiB  peak {(record.get('peak_bytes') or 0) / MiB:6.0f} MiB  {state}", flush=True)


if __name__ == "__main__":
    mode, work, results = sys.argv[1], Path(sys.argv[2]).resolve(), Path(sys.argv[3])
    with open(results, "w") as sink:
        {"server": server, "browser": browser}[mode](work, sink)
