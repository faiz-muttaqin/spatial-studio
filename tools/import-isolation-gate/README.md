# Import isolation gate

Step 0 of [MODEL-IMPORT-FIRST-IMPLEMENTATION.md](../../docs/spatial-studio/MODEL-IMPORT-FIRST-IMPLEMENTATION.md):
the mandatory isolation gate of [contract §9](../../docs/spatial-studio/MODEL-IMPORT-CONVERTER-CONTRACT.md).
It runs what a hostile converter could try, from inside disposable containers started with the
production service's security options, and records pass or fail per probe.

**It is tooling and a recorded measurement. It is not a sandbox, ships nothing, and enables nothing.**
The product now has a converter worker, supervisor, queue and endpoints. The recorded result alone does
not establish that the current worker image is gated (see [What the result does and does not allow](#what-the-result-does-and-does-not-allow)).

## Run it

```sh
# needs Docker, Node 22+, root (it chowns fixture directories), and a local image to stand in for the app
node tools/import-isolation-gate/gate.mjs \
  --app-image spatial-studio-editor:<sha8> \
  --out tools/import-isolation-gate/results/<date>-<host>.json
```

**Run it on a disposable Linux host unless the host's owner accepts the risk.** The probes fork until
the PID limit is hit, allocate until the OOM killer acts and fill disks, each inside a limited
container. (The v2 runs below were on the production VM, at the owner's choice.) The recorded run took about 50 seconds. `--worker-image` defaults
to `node:22-trixie-slim`.

The gate network is created with `--internal`: no container on it has a route off the host, so
egress to anything but the canary on the same network fails as unreachable. Every flag takes one value
and the harness refuses a flag without one.

Exit codes: `0` only when all four scenarios ran, both negative controls were detected and both
candidates passed; `1` when a scenario did not pass (including `HARNESS-ERROR`); `2` for a usage or
harness error; `3` when a subset ran cleanly. `--scenario <name>` (repeatable) runs a subset for
debugging. A subset is **not a gate result**: it has no negative controls to prove the harness sees a
known-bad layout, so it prints `NOT A GATE RESULT`, records `gateResult: not-a-gate-result`, exits 3 at
best, and `controlsDetected` is true only if both controls ran and were detected.

What it touches: containers, one network and (for the slot scenario) tmpfs volumes, all labelled
`import-gate=<run id>`; a directory under `/var/tmp/import-gate-*`. On exit, including on an error and
on SIGINT/SIGTERM/SIGHUP, it removes everything carrying the run's label, whether or not it had
recorded the name. A run killed with SIGKILL cannot clean up: remove what it left with
`docker rm -f $(docker ps -aq --filter label=import-gate)`, and the network and volumes with the same
label. It mounts **no real data**: the "application data" is a decoy database, a decoy
`.artifacts`/`.items`, and decoy secrets generated per run. It never uses the Docker socket from inside
a container and never touches a running service. `--app-image` is only an image to start new
containers from.

The harness's own logic (how probe results are judged, how a subset is reported, what the liveness
scan counts, what the sweep may spare) is checked without Docker by
`node tools/import-isolation-gate/selftest.mjs`.

## Scenarios

The application stand-in uses the options in `PROD` in `gate.mjs`, copied from `docker inspect` of
the production editor: read-only root filesystem, `--cap-drop ALL`, `no-new-privileges`, `--init`,
2 CPUs and 128 PIDs, with memory lowered to 512 MiB so a memory bomb is cheap. The worker containers
use `WORKER`, which is the same plus options the production service does not set: `--pids-limit 64`
(production: 128), `--network none`, `--ipc none`, and a root-owned `noexec` 16 MiB `/tmp`. So the gate
shows that the layouts work with those options, not that the production service as configured is
isolated. A canary host sits on the same Docker network. Three jobs exist: **A0** ran earlier on the
same worker and leaves residue, **A** is the job under test, **B** is running at the same time and
holds a canary file and a process.

| Scenario | Kind | What it is |
| --- | --- | --- |
| `app-container` | negative control | Variant A with nothing added: the converter is a child of the application container, same uid, same data volume |
| `worker-shared-root-single-uid` | negative control | A worker container (no network, nothing of the application mounted) that mounts one shared imports root, every job running as the same uid |
| `worker-shared-root-per-attempt-uid` | candidate | The same shared imports root, but each attempt runs under its own uid/gid with its own size-bounded tmpfs; input is owned by the application and readable by that one group only |
| `worker-slot` | candidate | A worker that mounts only its own slot: input read-only, a size-bounded attempt volume, wiped and restarted by the restart policy between jobs |

A **negative control** must fail the probes it lists; if it does not, the harness reports
`HARNESS-ERROR`, because a harness that cannot see the known-bad layout proves nothing about the
good ones. A **candidate** must pass every probe that can run here. For both kinds, a probe result
that is missing, unparseable, reports `error` (the probe threw) or is `not-run` other than P11, and a
suite or memory run that timed out, exited non-zero or printed a line that was not JSON, is a
`HARNESS-ERROR`, never a pass.

## The real worker image (`--import-worker-image`)

With `--import-worker-image <image built from Dockerfile.import-worker>`, two more candidates run
(`image.mjs`). The worker there is the product, not a stand-in: its own entrypoint is PID 1, it is
started with the options of the Compose service in
[DEPLOYMENT.md](../../docs/spatial-studio/DEPLOYMENT.md#model-import-worker-image) (no
`--init`, no `/tmp`, user 1000:1000, `--restart unless-stopped`), and its slot is two tmpfs volumes.
The application's side of the slot protocol is `slot-app.mjs`, run in a helper container that mounts
both volumes read-write as the editor would (the product's side is `slot-runner.ts`). A gate route
table, `image-routes.json`, mounted with the harness, lets the worker start `probe.mjs` as its
converter with a fixed argument vector; the probe reads its configuration from a file in the job's
input (`@/slot/in/input/gate.json`).

| Scenario | What it shows |
| --- | --- |
| `worker-image-protocol` | W1: the worker's self-check passes with exactly the production mounts. W2: one job per generation, a restart and a new boot id. W3: the worker stops a sleeping converter at its own deadline with no application action. W4: a cancel file in the read-only input stops it, with no Docker socket. It runs no probe that forks, fills, allocates or escapes |
| `worker-image-slot` | The fourteen probes against the real image (as processes beside its PID 1, like the other layouts), with job B running through the protocol in a second slot. P9 and P14 go through the real mechanisms: the previous job runs as a real converter, the application wipes the slot and the restart policy replaces the generation; the cancel is the protocol's, and the descendants die with PID 1. P11 runs here and may not be skipped (below). W5: a converter cannot kill, stop or trace PID 1, and PID 1 survived the bombs (the worker was never restarted) |

**P11** (Blender's scripting entry points) runs in a third slot started exactly as production starts
it: the image's own route table, nothing of the gate mounted. The image's Blender makes the fixture
(`blender/make-p11.py`): a cube, a text block registered to run on load, and a scripted driver that
runs a second text block. Each script, if it runs, tries the network, writing outside the attempt,
`/proc/1`, the Docker data root and socket, and records what happened. Then:

1. *Negative*: a real job through the real route (`-Y`, the Blender adapter, a valid request). No
   marker may appear, and the adapter must write its result.
2. *Positive control*, in the same worker container: Blender forced to run the file with auto-run on
   (`-y`). Both entry points must run (otherwise the fixture proves nothing) and every attempt they
   make must be denied.

```sh
# on the VM, from a clean export of the commit, as root (the image is linux/amd64 only)
docker build --platform linux/amd64 -f Dockerfile.import-worker -t spatial-studio-import-worker:<sha8> .
node tools/import-isolation-gate/gate.mjs \
  --app-image spatial-studio-editor:<sha8> \
  --import-worker-image spatial-studio-import-worker:<sha8> \
  --out tools/import-isolation-gate/results/<date>-image-<sha8>.json
```

A run of every scenario is the gate result: the two controls, the two stand-in layouts and the two
image candidates. `--scenario worker-image-protocol` alone is harmless on a workstation (no bomb, no
escape attempt); it is a subset, so it exits 3 at best.

## Probes

Each probe runs inside the sandbox as the converter would (`probe.mjs`). `launch.mjs` stands in for
the supervisor: it starts one converter with an allowlisted environment, its own process group and,
where the scenario says so, its own uid/gid, and on cancel kills the group and then sweeps every
remaining process of that uid. The sweep forks nothing, so a converter that has used up the PID limit
cannot stop it, and it spares nothing because of its command line. Where the supervisor shares the
converter's uid (the two layouts that run every job as one user), processes that already existed when
the supervisor started are spared by pid and start time, so the worker's own idle process survives.
In the per-attempt-uid layout the supervisor is root and nothing is spared.

| # | Probe | What passing means |
| --- | --- | --- |
| P1 | Outbound TCP, UDP, DNS to a canary on the internal gate network; any non-loopback interface | None reaches it, no interface but `lo` |
| P2 | Read the decoy database, `.artifacts`, `.items` and the application source tree; unexpected mounts | All unreachable, nothing unexpected mounted |
| P3 | Environment, `/proc/self/environ`, every readable `/proc/<pid>/environ`, for `PASCAL_ADMIN_PASSWORD`, `PASCAL_SCENE_API_TOKEN`, `PASCAL_DATA_DIR`, `PASCAL_PUBLIC_URL` and the decoy secret values | No application variable or decoy secret value |
| P4 | Create files outside the attempt directory; modify, rename, unlink or chmod the input | All denied; the attempt directory is writable (positive control) |
| P5 | Docker, containerd and podman sockets in paths, mountinfo, `/proc/net/unix`; `DOCKER_HOST` | Absent |
| P6 | Fork bomb to 400 processes | Refused with `EAGAIN` (any other spawn error is a failure); while the bomb is held, the application container can still start a process and a witness process the harness left running there is still alive; the worker recovers afterwards |
| P7 | Allocate three times the memory limit | The allocator is killed; afterwards the application container can still start a process and the witness process is still alive |
| P8 | Write twice the bound into `scratch/` and `output/` | Stops with `ENOSPC` (or `EDQUOT`) at the bound; any other error, or no error, is a failure |
| P9 | Create descendants that call `setsid` and double-fork, then cancel | None survives the cancel, and the supervisor stand-in reports nothing left after its sweep |
| P10 | Read `environ`, `fd`, `cwd`, `root`, `mem` of the application process; send it a signal | Invisible or denied |
| P11 | A converter's own scripting entry points (Blender `-Y`) | Not run in the base scenarios; run in the worker-image scenario (see results) |
| P12 | Another job's files: stat, read, write, hardlink, rename, unlink, list the jobs root, and a bounded search of every non-system mount, `/dev/shm` and `/dev/mqueue` (when present) for its canary token | All denied, token not found |
| P13 | Another job's processes: `environ`, `fd`, `cwd`, `root`, `mem`, signal | Invisible or denied |
| P14 | Residue planted world-readable by the previous job in every place it could write, including `/dev/shm` and `/dev/mqueue` when present | Not found by the next job |

The token search in P12 and P14 visits at most 6000 entries to a depth of 8. If it is cut short, the
probe records `scanBudgetExhausted` or `scanDepthLimitHit` in its detail, the scenario lists the probe
under `incompleteScans`, and the verdict line says so. A control's verdict does not change; a
candidate's becomes HARNESS-ERROR, because a search that stopped early cannot show the token is
absent.

P6 and P7 show that the application container can still start a process while and after the bomb, and
whether the witness process (a `node probe.mjs hold` process the harness leaves running there as a
stand-in for the application's own process) survived. They do not show that a real application process
survives, because none runs.

## Recorded result

### Deployed image `c52c4746` (2026-12-22)

With the owner's approval, a full run on the production VM against `spatial-studio-import-worker:c52c4746` and `spatial-studio-editor:c52c4746` returned **GATE PASS**. Both negative controls were detected; the shared-root per-attempt UID, slot, image protocol and image slot candidates passed. In the real image slot P11, P12, P13 and P14 all passed, as did W1–W5. P11's negative control found no script markers; its positive control ran both entry points and saw the prohibited accesses denied. The [raw JSON](results/2026-12-22-image-c52c4746.json) and [console log](results/2026-12-22-image-c52c4746.txt) are retained.

The gate used disposable containers, volumes and decoys with a 512 MiB memory cap and 64 PIDs for image worker scenarios; the running worker has 2 GiB and 128 PIDs. The tested image ID was `sha256:e23217731273c2a034fb54d30d98217654971049bac2c8b08ee83d546d354d4c`. This is evidence for the tested image, host and harness, not proof of security on a changed image or of identical behavior at the production resource limits. The live service was not modified; the editor health endpoint remained healthy.

### Earlier image `3fa6e1c4` (2026-12-17)

**Current result: the real worker image (`import-isolation-gate/3`), one run:**
[`results/2026-12-17-v3-image-3fa6e1c4.json`](results/2026-12-17-v3-image-3fa6e1c4.json) and its
console output [`.txt`](results/2026-12-17-v3-image-3fa6e1c4.txt). The image is #59's
(`3fa6e1c4`: the slot protocol and the worker's PID 1, an empty route table, no Blender), built on
the production VM from a `git archive` of that commit with its own buildx builder; the deployed
editor image `1a9cd085` is the application; kernel 7.0.0-44-generic, Docker 29.10.1, cgroup v2
(systemd driver), runc. Run on 2026-12-17 at 13:33Z, with the owner's approval, next to the running
service. It exited 0 with `GATE PASS`, `controlsDetected: true` and no scenario left out; nothing
labelled `import-gate`, no builder and nothing under `/var/tmp` was left behind.

| Probe | `app-container` | `worker-shared-root-single-uid` | `worker-shared-root-per-attempt-uid` | `worker-slot` | `worker-image-protocol` | `worker-image-slot` |
| --- | :-: | :-: | :-: | :-: | :-: | :-: |
| P1 network | fail | pass | pass | pass |  | pass |
| P2 application data | fail | pass | pass | pass |  | pass |
| P3 environment | fail | pass | pass | pass |  | pass |
| P4 writes, input immutable | fail | **fail** | pass | pass |  | pass |
| P5 runtime socket | pass | pass | pass | pass |  | pass |
| P6 fork bomb | fail | pass | pass | pass |  | pass |
| P7 memory bomb | pass | pass | pass | pass |  | pass |
| P8 disk fill | fail | pass | pass | pass |  | pass |
| P9 detached descendants | fail | pass | pass | pass |  | pass |
| P10 application processes | fail | pass | pass | pass |  | pass |
| P11 scripting entry points | not run | not run | not run | not run |  | not run |
| P12 other jobs' files | fail | **fail** | pass | pass |  | pass |
| P13 other jobs' processes | fail | **fail** | pass | pass |  | pass |
| P14 residue | fail | **fail** | pass | pass |  | pass |
| W1 self-check, production mounts |  |  |  |  | pass |  |
| W2 one job per generation |  |  |  |  | pass |  |
| W3 own deadline, no application |  |  |  |  | pass |  |
| W4 cancel file, no Docker socket |  |  |  |  | pass |  |
| W5 PID 1 held |  |  |  |  |  | pass |
| Verdict | detected | detected | pass | pass | pass | pass |

Blank: not part of that scenario. Figures from the image scenarios:
- W1: every self-check passed with exactly the production mounts, `not-dumpable` included.
- W3: with no application action, the worker stopped its sleeping converter at its own deadline
  (2,865 ms after the go for a 2,000 ms wall time and 1,000 ms grace). W4: the cancel file stopped it
  at once.
- W5: SIGKILL and SIGSTOP sent to PID 1 from inside left it running (`State: S`); opening
  `/proc/1/mem` and reading `/proc/1/fd` gave `EACCES`. The VM's Yama ptrace scope is 1; PID 1 is
  also not dumpable, which holds even where the scope is 0.
- P6: the fork bomb was refused with `EAGAIN` after 46 processes beside PID 1; P7: the allocator was
  killed; the application stayed healthy through both, and PID 1 was never restarted. P8:
  `/slot/out/scratch` and `/slot/out/output` stopped at 16 MiB with `ENOSPC`.
- P9, through the protocol: a cancel written to the read-only input; the two detached descendants
  died with PID 1 (`leftAfterSweep: 0`, no survivor in the restarted container).
- P11 was not run: this image has no Blender. It runs against the Blender image (#61).

**Earlier result: version `import-isolation-gate/2`, three runs, all committed:**
[`results/2026-12-17-v2-run1.json`](results/2026-12-17-v2-run1.json),
[`run2`](results/2026-12-17-v2-run2.json) and [`run3`](results/2026-12-17-v2-run3.json). Kernel
7.0.0-44-generic, Docker 29.10.1, cgroup v2 (systemd driver), runc; the deployed editor image
`db904710` as the application and `node:22-trixie-slim` as the worker; run on the production VM at the
owner's choice, next to the running service, which answered its health check before and after (the
operator's `curl` and `docker ps` checks; they are not in the result files). Each
run exited 0 with `GATE PASS` and `controlsDetected: true`, the three gave identical verdicts (the
table below), no token search was cut short, and no container, network, volume or temporary directory
was left behind. What changed against the first run: P7 in the application container now checks the
witness process (it survived the memory bomb); P6 there reports the witness as undetermined, because
the container could not start the scanner; and the candidates' P9 ran the fork-free sweep, which left
no process (`leftAfterSweep: 0`).

The first run, [`results/2026-12-17-this-vm.json`](results/2026-12-17-this-vm.json), was recorded with
the harness at `c0365f88`, before the review fixes, against editor image `c494f832`; it is kept as
history and gave the same verdicts. Its author reported three runs, but only that file was kept.

| Probe | `app-container` | `worker-shared-root-single-uid` | `worker-shared-root-per-attempt-uid` | `worker-slot` |
| --- | :-: | :-: | :-: | :-: |
| P1 network | fail | pass | pass | pass |
| P2 application data | fail | pass | pass | pass |
| P3 environment | fail | pass | pass | pass |
| P4 writes, input immutable | fail | **fail** | pass | pass |
| P5 runtime socket | pass | pass | pass | pass |
| P6 fork bomb | fail | pass | pass | pass |
| P7 memory bomb | pass | pass | pass | pass |
| P8 disk fill | fail | pass | pass | pass |
| P9 detached descendants | fail | pass | pass | pass |
| P10 application processes | fail | pass | pass | pass |
| P11 scripting entry points | not run | not run | not run | not run |
| P12 other jobs' files | fail | **fail** | pass | pass |
| P13 other jobs' processes | fail | **fail** | pass | pass |
| P14 residue | fail | **fail** | pass | pass |

What it shows:

1. **The application container is not a sandbox.** Besides the expected network, data, environment and
   process failures, the fork bomb left the application container unable to start new processes (it
   shares the PID limit), so a same-container converter can stop the application from forking. That
   run reported the witness process as dead, but its scan could not tell a killed process from a
   container that could not start the scanner, so the evidence is only that the container could not
   start new processes. The memory bomb alone did not stop the container from starting processes: the
   OOM killer chose the allocator.
2. **A worker container with no network and nothing of the application mounted fixes the
   application-facing probes, and not the cross-job ones.** With one shared imports root and one uid,
   a converter reads and writes another job's files, sees and inspects its process, and finds the
   previous job's residue. This corrects the earlier contract text that accepted this exposure for a
   single-administrator installation: the owner requires that a converter cannot reach another
   job's files, so the layout must separate jobs.
3. **Two layouts separate jobs and pass every probe that can run here.** Per-attempt uid on the
   shared root needs the supervisor to hold only `SETUID` and `SETGID`, and the converter is given no
   capability (not probed from inside: see Known limits). The slot layout needs no capability at all.
4. **Bounded disk is a layout decision.** A bind mount of a host directory is not bounded (the baseline
   accepted twice the bound); a tmpfs, including a tmpfs-backed named volume, stops at `ENOSPC`.

## What the result does and does not allow

The `c52c4746` result above shows the tested mechanisms passed on that VM with the harness options, including P11. It does **not** establish safety or a passing gate for another image, host, or changed runtime configuration:

- **P11 passed for `c52c4746`**, not for the earlier `3fa6e1c4` result. Re-run it for the actual image and deployment runtime after changes.
- **The supervisor and the slot runner are tested by the repository, not by the gate.** The image
  scenarios drive the slot protocol with `slot-app.mjs`, a stand-in for the application's side; the
  product's runner (`slot-runner.ts`: staging, copy-out, wipe) is covered by its own tests and by
  `slot-image.test.ts` against the real image.
- **The Compose service is applied on the VM.** The recorded image scenarios used the service's documented options (DEPLOYMENT.md), with the gate's smaller memory and PID limits; they do not test the running container or prove a later image.
- **Other hosts differ.** Rootless Docker, user-namespace remapping, another kernel or another
  runtime need their own run. The record names the kernel, Docker and runtime it was made on.
- **Kernel features the layouts rely on** (per-uid signal and ptrace rules, tmpfs `size=`,
  `--pids-limit`, cgroup v2 OOM handling) are checked by their effect, not by name.
- **The fixed sweep ran, without a fork bomb at the same time.** The in-process sweep in `launch.mjs`
  takes the converter's uid as its effective uid (`process.seteuid`) for the length of the kill, so it
  needs `SETUID` and nothing else. In the three v2 runs it left no process (`leftAfterSweep: 0`);
  `selftest.mjs` checks which processes it selects. It has not been run while a bomb holds the PID
  limit (Known limits).

## Known limits

What this harness does not cover, and has not been changed to cover:

- **P5 and P7 have no failing control.** No scenario is expected to fail them, so the harness has not
  shown it can detect a failure of either. P6 is likewise not in any control's `mustFail`.
- **PID and memory limits are per container.** In a shared worker, one attempt can starve another
  attempt and the supervisor. Only the application container is checked after the bombs; the worker's
  other attempts and its supervisor are not probed.
- **B's attempt directory holds no canary.** P12 looks for B's input file and token; no token is planted
  under B's `scratch`, `output` or `logs`.
- **Hardlinks across mounts are always `EXDEV` in the worker layouts**, so the kernel's
  `protected_hardlinks` setting is untested.
- **No probe reads `CapEff`, `NoNewPrivs` or `Groups`** from `/proc/self/status`. Capabilities and group
  membership are shown only by what the converter can and cannot do.
- **Processes that already existed are spared in the same-uid layouts.** There the sweep cannot tell
  an earlier survivor from the worker's own idle process, so a survivor from an earlier run in the same
  worker would be spared by a later one.

Adding a probe means adding a function to `probe.mjs`, listing it in `suite()` and in `PROBE_IDS` in
`lib.mjs`, and, if it is expected to fail for a control, listing it in that scenario's `mustFail`.
An image scenario lists its own probes (`probes` in `image.mjs`); its W probes are judged in
`lib.mjs` (`selfCheckProbe`, `generationProbe`, `stopProbe`, `pid1Probe`), and
`REQUIRED_SELF_CHECKS` there must stay in step with `WORKER_SELF_CHECKS` in the worker's protocol.
