"""Run a command inside its container and append one JSON record: status, time, memory, CPU, last JSON line.

usage: measure.py RESULTS.jsonl TIMEOUT_S key=value... -- COMMAND...
`steal_pct` (CPU the hypervisor took) and `other_cores` (CPU other processes on the host used meanwhile)
show which timings are trustworthy. `cgroup_peak_mb` is the container's memory.peak: everything charged to it,
page cache included, which is what a memory limit acts on. `peak_rss_mb` is the largest single process. Failures are recorded like successes: timeout, killed (out of memory) and error exits keep their log tail.
"""
import json
import os
import resource
import subprocess
import sys
import time
from pathlib import Path


def cg(name):
    try:
        return Path("/sys/fs/cgroup", name).read_text()
    except OSError:
        return ""


def oom():
    return next((int(x.split()[1]) for x in cg("memory.events").splitlines() if x.startswith("oom_kill ")), 0)


def host():
    """Host-wide busy, stolen and total CPU seconds; /proc/stat is not namespaced."""
    v = [int(x) / os.sysconf("SC_CLK_TCK") for x in Path("/proc/stat").read_text().splitlines()[0].split()[1:9]]
    return sum(v[:3]) + sum(v[5:7]), v[7], sum(v)


def peak_and_cpu():
    """Peak memory and CPU seconds of the whole cgroup, i.e. of the container, where the kernel exposes them."""
    peak = cg("memory.peak").strip()
    usage = next((int(x.split()[1]) for x in cg("cpu.stat").splitlines() if x.startswith("usage_usec ")), None)
    return (round(int(peak) / 2**20) if peak.isdigit() else None), (usage / 1e6 if usage is not None else None)


split = sys.argv.index("--")
out, limit, tags, cmd = sys.argv[1], float(sys.argv[2]), sys.argv[3:split], sys.argv[split + 1 :]
rec = dict(t.split("=", 1) for t in tags)
before, h0, t0, (_, cpu0) = oom(), host(), time.time(), peak_and_cpu()
try:
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=limit)
    code, text, err = p.returncode, p.stdout, p.stderr
except subprocess.TimeoutExpired as e:
    code, text, err = "timeout", (e.stdout or b"").decode(), (e.stderr or b"").decode()
wall = time.time() - t0
u = resource.getrusage(resource.RUSAGE_CHILDREN)
peak, cpu1 = peak_and_cpu()
busy, steal, total = (b - a for a, b in zip(h0, host()))
rec |= dict(status="ok" if code == 0 else "timeout" if code == "timeout" else "oom" if oom() > before else "error",
            exit=code, wall_s=round(wall, 2), cpu_s=round(u.ru_utime + u.ru_stime, 2),
            cpu_cores=round((u.ru_utime + u.ru_stime) / max(wall, 1e-6), 2), peak_rss_mb=round(u.ru_maxrss / 1024),
            steal_pct=round(100 * steal / max(total, 1e-6), 1), other_cores=round(max(0, busy - u.ru_utime - u.ru_stime) / max(wall, 1e-6), 2))
if peak is not None:
    rec["cgroup_peak_mb"] = peak
if cpu0 is not None and cpu1 is not None:
    rec["cgroup_cpu_s"] = round(cpu1 - cpu0, 2)
for line in reversed(text.strip().splitlines()):
    if line.startswith("{"):
        rec["out"] = json.loads(line)
        break
if code != 0:
    rec["log"] = (text + err)[-600:]
with open(out, "a") as f:
    f.write(json.dumps(rec) + "\n")
print(json.dumps(rec))
