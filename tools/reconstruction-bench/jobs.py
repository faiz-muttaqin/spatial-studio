#!/usr/bin/env python3
"""Run a reconstruction as an isolated job, and check that concurrent jobs and cancellation behave.

usage: LAB=/path/to/lab jobs.py run SCENE OUT.glb [--wall SECONDS] [-- pipeline.py options]
       LAB=/path/to/lab jobs.py check OUT.jsonl      isolation, concurrency and cancellation checks
       jobs.py reap                                  remove containers whose runner has died

A benchmark harness, not a production worker. It uses the layout tools/import-isolation-gate tested for model
imports: one container per job with no network, a read-only root, no capabilities, a non-root user, PID and
memory limits, and only that job's input mounted, read-only. Two things follow from the worker README there:
the wall-time limit is enforced inside the container, so it holds if the runner dies, and the job has no
writable host path. The GLB comes back over stdout under a size cap and is renamed into place only when the
job exited 0 and the bytes are a whole GLB.

Needs Docker and the recon-lab:light image. `check` also needs the arc_* scenes and runs/rt/promptda-int8.onnx.
"""
import argparse
import json
import os
import shutil
import signal
import statistics
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
LABEL = "recon-bench-job"
IMAGE = os.environ.get("IMAGE", "recon-lab:light")
MIB = 1024 * 1024

ENTRY = r"""
limit=$1; shift
timeout -s KILL "$limit" "$@"
rc=$?
sed -n 's/^oom_kill /oom_kill /p' /sys/fs/cgroup/memory.events >&2 2>/dev/null
echo "peak $(cat /sys/fs/cgroup/memory.peak 2>/dev/null)" >&2
[ $rc = 0 ] || exit $rc
[ -f /tmp/out.glb ] && cat /tmp/out.glb
exit 0
"""


def pipeline_command(options):
    return ["sh", "-c", 'python -B /bench/pipeline.py /in/scene /tmp/out.glb "$@" 1>&2', "pipeline", *options]


def whole_glb(data):
    return len(data) >= 20 and data[:4] == b"glTF" and struct.unpack("<I", data[8:12])[0] == len(data)


class Job:
    def __init__(self, out, scene=None, command=None, wall=600, memory="1g", cores="1-3", threads=3, model=None, output_cap=64 * MIB):
        self.out, self.wall, self.output_cap = Path(out), wall, output_cap
        self.name = f"recon-job-{uuid.uuid4().hex[:12]}"
        args = ["docker", "run", "--name", self.name, "--rm", "--init",
                "--label", f"{LABEL}=1", "--label", f"{LABEL}-runner={os.getpid()}",
                "--network", "none", "--ipc", "none", "--read-only", "--user", "65534:65534",
                "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "256",
                "--memory", memory, "--memory-swap", memory, "--cpuset-cpus", cores, "--cpu-shares", "128", "--oom-score-adj", "800",
                "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=384m,mode=1777",
                "-e", "HOME=/tmp", "-e", f"OMP_NUM_THREADS={threads}", "-v", f"{HERE / 'bench'}:/bench:ro"]
        if scene:
            args += ["-v", f"{Path(scene).resolve()}:/in/scene:ro"]
        if model:
            args += ["-v", f"{Path(model).resolve()}:/in/model.onnx:ro"]
        self.args = [*args, IMAGE, "sh", "-c", ENTRY, "job", str(wall), *command]
        self.stages, self.tail, self.peak_mb, self.oom_kills = [], [], None, 0
        self.status = None
        self._why = None
        self._seen = threading.Condition()

    def start(self):
        self.t0 = time.time()
        self.proc = subprocess.Popen(self.args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.data = bytearray()
        self.threads = [threading.Thread(target=self._stdout), threading.Thread(target=self._stderr)]
        for t in self.threads:
            t.start()
        return self

    def _stdout(self):
        over = False
        while chunk := self.proc.stdout.read(64 * 1024):
            if over:
                continue
            if len(self.data) + len(chunk) > self.output_cap:
                over = True
                self.data.clear()
                self.stop("output_too_large")
            else:
                self.data += chunk

    def _stderr(self):
        for raw in self.proc.stderr:
            line = raw.decode(errors="replace").rstrip()
            if line.startswith("stage ") and line.count(" ") == 1:
                with self._seen:
                    self.stages.append(line.split()[1])
                    self._seen.notify_all()
            elif line.startswith("peak "):
                value = line.split()[-1]
                self.peak_mb = round(int(value) / MIB) if value.isdigit() else None
            elif line.startswith("oom_kill "):
                self.oom_kills = int(line.split()[1])
            else:
                self.tail = [*self.tail[-7:], line[:300]]

    def wait_for_stage(self, name, timeout=240):
        with self._seen:
            return self._seen.wait_for(lambda: name in self.stages or self.proc.poll() is not None, timeout) and name in self.stages

    def stop(self, why):
        # Not waited for: `docker kill` blocks until the attached output is drained, and draining is our job.
        self._why = self._why or why
        killer = subprocess.Popen(["docker", "kill", self.name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        threading.Thread(target=killer.wait).start()

    def cancel(self):
        self.stop("cancelled")

    def wait(self):
        try:
            code = self.proc.wait(timeout=self.wall + 60)
        except subprocess.TimeoutExpired:
            self.stop("runner_timeout")
            code = self.proc.wait(timeout=30)
        for t in self.threads:
            t.join(timeout=30)
        self.seconds = round(time.time() - self.t0, 2)
        data = bytes(self.data)
        if self._why:
            self.status = self._why
        elif self.oom_kills:
            self.status = "oom"
        elif code == 137 and self.seconds >= self.wall - 0.5:
            self.status = "timeout"
        elif code != 0:
            self.status = "failed"
        elif not whole_glb(data):
            self.status = "invalid_output"
        else:
            staged = self.out.with_name(f".{self.out.name}.{self.name}")
            staged.write_bytes(data)
            os.replace(staged, self.out)
            self.status = "ok"
        return self

    def result(self):
        return dict(status=self.status, seconds=self.seconds, peak_mb=self.peak_mb, stages=self.stages,
                    published=self.out.exists(), log=None if self.status == "ok" else " | ".join(self.tail[-3:]))


def labelled():
    out = subprocess.run(["docker", "ps", "-a", "--filter", f"label={LABEL}", "--format", '{{.Names}} {{.Label "' + LABEL + '-runner"}}'],
                         capture_output=True, text=True, check=True).stdout
    return [line.split() for line in out.splitlines() if line.strip()]


def reap():
    removed = []
    for name, *runner in labelled():
        if not runner or not Path(f"/proc/{runner[0]}").exists():
            subprocess.run(["docker", "rm", "-f", name], capture_output=True)
            removed.append(name)
    return removed


def gone(name, timeout=30):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if not subprocess.run(["docker", "ps", "-a", "-q", "--filter", f"name=^{name}$"], capture_output=True, text=True).stdout.strip():
            return round(time.time() - t0, 2)
        time.sleep(0.2)
    return None


def provenance_of(path):
    data = path.read_bytes()
    n = struct.unpack("<I", data[12:16])[0]
    return json.loads(data[20 : 20 + n])["scenes"][0]["extras"]["provenance"]


class Probe:
    """Latency of a local health URL while the checks run, so a disturbance to a service on the host is visible."""

    def __init__(self, url):
        self.url, self.samples, self.failures = url, [], 0
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._loop)

    def _loop(self):
        while not self._stop.is_set():
            t0 = time.time()
            try:
                with urllib.request.urlopen(self.url, timeout=10) as r:
                    r.read()
                self.samples.append(1000 * (time.time() - t0))
            except OSError:
                self.failures += 1
            self._stop.wait(0.5)

    def __enter__(self):
        if self.url:
            self._thread.start()
        return self

    def __exit__(self, *_):
        self._stop.set()
        if self.url:
            self._thread.join()

    def summary(self):
        s = sorted(self.samples)
        if not s:
            return dict(requests=0, failures=self.failures)
        return dict(requests=len(s), failures=self.failures, p50_ms=round(statistics.median(s)), p95_ms=round(s[int(0.95 * (len(s) - 1))]), max_ms=round(s[-1]))


def check(out_path):
    lab = Path(os.environ["LAB"]).resolve()
    model = lab / "runs/rt/promptda-int8.onnx"
    homes = ["45261179", "42898818", "48018367"]
    work = Path(tempfile.mkdtemp(prefix="jobs-check-", dir=lab / "runs"))
    rows, failed = [], 0
    probe_url = os.environ.get("PROBE_URL")

    def record(name, passed, **details):
        nonlocal failed
        failed += not passed
        rows.append(dict(check=name, passed=bool(passed), **details))
        print(f"{'ok  ' if passed else 'FAIL'} {name}  {json.dumps(details)[:400]}", flush=True)

    def outputs():
        return sorted(p.name for p in (work / "out").iterdir())

    def pipeline(home, out, options=("--fill", "nearest"), **kw):
        return Job(work / "out" / out, scene=work / "scenes" / home, command=pipeline_command(options), **kw)

    def probe_job(code, **kw):
        return Job(work / "out" / "probe.glb", scene=work / "scenes" / homes[0], command=["python", "-B", "-c", code], **kw)

    try:
        (work / "out").mkdir()
        for h in homes:
            src, dst = lab / "scenes" / f"arc_{h}", work / "scenes" / h
            shutil.copytree(src, dst, symlinks=False, ignore=shutil.ignore_patterns("gt"))
        with Probe(probe_url) as idle:
            time.sleep(10 if probe_url else 0)

        code = r"""
import json, os
def writable(p):
    try:
        open(p + '/.probe', 'w').close(); return True
    except OSError:
        return False
status = dict(l.split(':', 1) for l in open('/proc/self/status'))
raise SystemExit(json.dumps(dict(uid=os.getuid(), cap_eff=status['CapEff'].strip(), no_new_privs=status['NoNewPrivs'].strip(),
    interfaces=sorted(os.listdir('/sys/class/net')), root_writable=writable('/'), input_writable=writable('/in/scene'),
    inputs=sorted(os.listdir('/in')))))
"""
        j = probe_job(code, wall=60).start().wait()
        seen = next((json.loads(x) for x in j.tail if x.startswith("{")), {})
        want = dict(uid=65534, cap_eff="0000000000000000", no_new_privs="1", interfaces=["lo"], root_writable=False, input_writable=False, inputs=["scene"])
        record("sandbox", seen == want, observed=seen)

        j = probe_job("import sys\nfor _ in range(96): sys.stdout.buffer.write(b'x' * (1 << 20))", wall=60, output_cap=8 * MIB).start().wait()
        record("output over the cap is refused", j.status == "output_too_large" and not outputs(), **j.result())

        j = probe_job("open('/tmp/out.glb', 'wb').write(b'glTF but not really')", wall=60).start().wait()
        record("exit 0 with a broken GLB publishes nothing", j.status == "invalid_output" and not outputs(), **j.result())

        j = probe_job("import time; time.sleep(600)", wall=5).start().wait()
        record("wall limit", j.status == "timeout" and j.seconds < 20 and gone(j.name) is not None, **j.result())

        solo = {}
        t0 = time.time()
        for h in homes:
            j = pipeline(h, f"solo-{h}.glb").start().wait()
            record(f"one job alone ({h})", j.status == "ok", **j.result())
            if j.status == "ok":
                solo[h] = provenance_of(j.out)
        sequential = round(time.time() - t0, 1)

        for n, layout in ((2, [("1-3", 3)] * 2), (3, [("1", 1), ("2", 1), ("3", 1)])):
            with Probe(probe_url) as during:
                t0 = time.time()
                jobs = [pipeline(h, f"par{n}-{h}.glb", cores=c, threads=t).start() for h, (c, t) in zip(homes, layout)]
                for j in jobs:
                    j.wait()
                wall = round(time.time() - t0, 1)
            same = all(j.status == "ok" and provenance_of(j.out).keys() == solo[h].keys()
                       and all(abs(provenance_of(j.out)[k]["areaM2"] - solo[h][k]["areaM2"]) <= 0.02 * solo[h][k]["areaM2"] + 0.01 for k in solo[h])
                       for h, j in zip(homes, jobs))
            record(f"{n} jobs at once give the same results as alone", same, wall_s=wall, jobs=[j.result() for j in jobs],
                   sequential_wall_s_for_3=sequential)
            if probe_url:
                s = during.summary()
                record(f"host service kept answering while {n} jobs ran", s["failures"] == 0 and s["requests"] > 0, idle=idle.summary(), during=s)

        victim = pipeline(homes[0], "victim.glb", memory="96m").start()
        neighbour = pipeline(homes[1], "neighbour.glb").start()
        victim.wait()
        neighbour.wait()
        record("a job that runs out of memory publishes nothing", victim.status == "oom" and not victim.out.exists(), **victim.result())
        record("the job beside it is unaffected", neighbour.status == "ok" and provenance_of(neighbour.out).keys() == solo[homes[1]].keys(), **neighbour.result())

        for stage, delay in (("depth-model", 4.0), ("fuse", 0.8), ("export", 2.0)):
            options = ("--fill", "promptda", "--model", "/in/model.onnx")
            j = pipeline(homes[2], f"cancel-{stage}.glb", options=options, model=model).start()
            reached = j.wait_for_stage(stage)
            time.sleep(delay)
            running = j.stages[-1] if j.stages else None
            t0 = time.time()
            j.cancel()
            j.wait()
            took = gone(j.name)
            leftovers = [x for x in outputs() if stage in x]
            record(f"cancel during {stage}", reached and running == stage and j.status == "cancelled" and took is not None and not leftovers,
                   cancelled_in=running, seconds_to_gone=round(time.time() - t0, 2), leftover_files=leftovers)

        def orphan(wall):
            code = f"import sys; sys.path.insert(0, {str(HERE)!r}); import jobs, time\n" \
                   f"j = jobs.Job({str(work / 'out' / 'orphan.glb')!r}, command=['python', '-B', '-c', 'import time; time.sleep(600)'], wall={wall}).start()\n" \
                   "print(j.name, flush=True); j.wait()"
            runner = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True)
            name = runner.stdout.readline().strip()
            for _ in range(50):
                if any(n_ == name for n_, *_ in labelled()):
                    break
                time.sleep(0.2)
            runner.send_signal(signal.SIGKILL)
            runner.wait()
            return name

        name = orphan(wall=300)
        survived = any(n_ == name for n_, *_ in labelled())
        removed = reap()
        record("a killed runner leaves a container, and reap removes it", survived and name in removed and gone(name) is not None, survived_the_runner=survived, reaped=name in removed)

        name = orphan(wall=10)
        t0 = time.time()
        took = gone(name, timeout=40)
        record("with no reap, the wall limit ends an orphan by itself", took is not None and not (work / "out" / "orphan.glb").exists(), seconds=took and round(time.time() - t0, 1))

        record("nothing left behind", not labelled() and not [x for x in outputs() if x.startswith(".")], containers=[n_ for n_, *_ in labelled()])
    finally:
        for name, *runner in labelled():
            if runner and runner[0] == str(os.getpid()):
                subprocess.run(["docker", "rm", "-f", name], capture_output=True)
        shutil.rmtree(work, ignore_errors=True)
    Path(out_path).write_text("".join(json.dumps(r) + "\n" for r in rows))
    print(f"{len(rows) - failed}/{len(rows)} checks passed")
    return 1 if failed else 0


if __name__ == "__main__":
    a = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = a.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("scene")
    r.add_argument("out")
    r.add_argument("--wall", type=int, default=600)
    r.add_argument("options", nargs="*")
    c = sub.add_parser("check")
    c.add_argument("out")
    sub.add_parser("reap")
    o = a.parse_args()
    if o.cmd == "run":
        job = Job(o.out, scene=o.scene, command=pipeline_command(o.options), wall=o.wall)
        signal.signal(signal.SIGINT, lambda *_: job.cancel())
        signal.signal(signal.SIGTERM, lambda *_: job.cancel())
        job.start().wait()
        print(json.dumps(job.result()))
        sys.exit(0 if job.status == "ok" else 1)
    elif o.cmd == "check":
        sys.exit(check(o.out))
    else:
        print(json.dumps(reap()))
