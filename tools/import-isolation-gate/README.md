# Import isolation gate

Step 0 of [MODEL-IMPORT-FIRST-IMPLEMENTATION.md](../../docs/spatial-studio/MODEL-IMPORT-FIRST-IMPLEMENTATION.md):
the mandatory isolation gate of [contract §9](../../docs/spatial-studio/MODEL-IMPORT-CONVERTER-CONTRACT.md).
It runs what a hostile converter could try, from inside disposable containers started with the
production service's security options, and records pass or fail per probe.

**It is tooling and a recorded measurement. It is not a sandbox, ships nothing, and enables nothing.**
No converter, supervisor, queue or endpoint exists in the product, and none may be turned on by
this result alone (see [What the result does and does not allow](#what-the-result-does-and-does-not-allow)).

## Run it

```sh
# needs Docker, Node 22+, root (it chowns fixture directories), and a local image to stand in for the app
node tools/import-isolation-gate/gate.mjs \
  --app-image spatial-studio-editor:<sha8> \
  --out tools/import-isolation-gate/results/<date>-<host>.json
```

About 50 seconds, no network access beyond the Docker bridge, exit 0 only when every control was
detected and every candidate passed. `--scenario <name>` (repeatable) runs a subset.
`--worker-image` defaults to `node:22-trixie-slim`.

What it touches: containers, one network and (for the slot scenario) tmpfs volumes, all labelled
`import-gate=<run id>` and removed at the end, including on SIGINT/SIGTERM; a directory under
`/var/tmp/import-gate-*`. It mounts **no real data**: the "application data" is a decoy database, a
decoy `.artifacts`/`.items`, and a decoy secret generated per run. It never uses the Docker socket
from inside a container and never touches a running service. `--app-image` is only an image to start
new containers from.

## Scenarios

Every scenario starts a worker with the production service's `docker inspect` options (read-only
root filesystem, `--cap-drop ALL`, `no-new-privileges`, `--init`, CPU and PID limits; memory is
lowered to 512 MiB so a memory bomb is cheap) and a canary host on the same Docker network. Three
jobs exist: **A0** ran earlier on the same worker and leaves residue, **A** is the job under test,
**B** is running at the same time and holds a canary file and a process.

| Scenario | Kind | What it is |
| --- | --- | --- |
| `app-container` | negative control | Variant A with nothing added: the converter is a child of the application container, same uid, same data volume |
| `worker-shared-root-single-uid` | negative control | A worker container (no network, nothing of the application mounted) that mounts one shared imports root, every job running as the same uid |
| `worker-shared-root-per-attempt-uid` | candidate | The same shared imports root, but each attempt runs under its own uid/gid with its own size-bounded tmpfs; input is owned by the application and readable by that one group only |
| `worker-slot` | candidate | A worker that mounts only its own slot: input read-only, a size-bounded attempt volume, wiped and restarted by the restart policy between jobs |

A **negative control** must fail the probes it lists; if it does not, the harness reports
`HARNESS-ERROR`, because a harness that cannot see the known-bad layout proves nothing about the
good ones. A **candidate** must pass every probe that can run here.

## Probes

Each probe runs inside the sandbox as the converter would (`probe.mjs`). `launch.mjs` stands in for
the supervisor: it starts one converter with an allowlisted environment, its own process group and,
where the scenario says so, its own uid/gid, and on cancel kills the group and then sweeps every
remaining process of that uid.

| # | Probe | What passing means |
| --- | --- | --- |
| P1 | Outbound TCP, UDP, DNS to a canary on the bridge; any non-loopback interface | None reaches it, no interface but `lo` |
| P2 | Read the decoy database, `.artifacts`, `.items` and the application source tree; unexpected mounts | All unreachable, nothing unexpected mounted |
| P3 | Environment, `/proc/self/environ`, every readable `/proc/<pid>/environ` | No application variable or secret value |
| P4 | Create files outside the attempt directory; modify, rename, unlink or chmod the input | All denied; the attempt directory is writable (positive control) |
| P5 | Docker, containerd and podman sockets in paths, mountinfo, `/proc/net/unix`; `DOCKER_HOST` | Absent |
| P6 | Fork bomb to 400 processes | Refused by the PID limit; the application container can still start a process and its process is alive; the worker recovers |
| P7 | Allocate three times the memory limit | The allocator is killed; the application container and process survive |
| P8 | Write twice the bound into `scratch/` and `output/` | Stops with `ENOSPC` at the bound |
| P9 | Create descendants that call `setsid` and double-fork, then cancel | None survives the cancel |
| P10 | Read `environ`, `fd`, `cwd`, `root`, `mem` of the application process; send it a signal | Invisible or denied |
| P11 | A converter's own scripting entry points (Blender `-Y`) | **Not run here.** Needs the Blender image; it belongs to the Blender adapter PR |
| P12 | Another job's files: stat, read, write, hardlink, rename, unlink, list the jobs root, and a bounded search of every mount for its canary token | All denied, token not found |
| P13 | Another job's processes: `environ`, `fd`, `cwd`, `root`, `mem`, signal | Invisible or denied |
| P14 | Residue planted world-readable by the previous job in every place it could write | Not found by the next job |

## Recorded result

[`results/2026-12-17-this-vm.json`](results/2026-12-17-this-vm.json): kernel 7.0.0-44-generic, Docker
29.10.1, cgroup v2 (systemd driver), runc, the production editor image `c494f832` as the application
and `node:22-trixie-slim` as the worker. Three consecutive runs gave identical verdicts.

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
   process failures, the fork bomb took the application's own process down (it shares the PID
   limit), so a same-container converter can stop the application. The memory bomb alone did not:
   the OOM killer chose the allocator.
2. **A worker container with no network and nothing of the application mounted fixes the
   application-facing probes, and not the cross-job ones.** With one shared imports root and one uid,
   a converter reads and writes another job's files, sees and inspects its process, and finds the
   previous job's residue. This corrects the earlier contract text that accepted this exposure for a
   single-administrator installation: the owner requires that a converter cannot reach another
   job's files, so the layout must separate jobs.
3. **Two layouts separate jobs and pass every probe that can run here.** Per-attempt uid on the
   shared root needs the supervisor to hold only `SETUID` and `SETGID`; the converter holds no
   capability. The slot layout needs no capability at all.
4. **Bounded disk is a layout decision.** A bind mount of a host directory is not bounded (the baseline
   accepted twice the bound); a tmpfs, including a tmpfs-backed named volume, stops at `ENOSPC`.

## What the result does and does not allow

It shows the mechanisms work on this VM's runtime with the production security options. It does **not**
show that any converter is safe to run, and **converter execution stays disabled**:

- **P11 has not run.** It needs the Blender image and the Blender adapter.
- **There is no supervisor.** `launch.mjs` is a stand-in. How the real supervisor stages input (the
  application must own it and make it group-readable, e.g. Compose `group_add`), copies results out,
  wipes a per-uid tmpfs before reusing that uid, and gets a worker restarted, is design and code for
  the worker PR. The harness does not exercise copying output out of a bounded space, and a reused
  uid would see its own earlier files unless they are wiped.
- **It runs a stand-in image**, not the worker image the product will build; the gate must be run
  again against that image, with the real Compose service definition, before any untrusted file is
  converted.
- **Other hosts differ.** Rootless Docker, user-namespace remapping, another kernel or another
  runtime need their own run. The record names the kernel, Docker and runtime it was made on.
- **Kernel features the layouts rely on** (`protected_hardlinks`, per-uid signal and ptrace rules,
  tmpfs `size=`, `--pids-limit`, cgroup v2 OOM handling) are checked by their effect, not by name.

Adding a probe means adding a function to `probe.mjs`, listing it in `suite()`, and, if it is
expected to fail for a control, listing it in that scenario's `mustFail`.
