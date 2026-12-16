# Disposable import lifecycle laboratory

These are **research fixtures, not production code or security controls**. The fixed `lab-only-token`, public `/stats`, simplified headers, direct disk paths, ZIP extractor, queue, capability and reconciliation models intentionally omit required production defenses. Never point the client at a real server; it restricts targets to selected localhost lab ports. Tests create, stop and remove Docker containers with fixed `spatial-import-*` names and delete `data`/`next-data` under the lab root. Use a dedicated host, check names/ports are free, and place the marker only in a new throwaway directory. No user data or real credentials.

## Environment and raw data

Recorded 2026-12-16 on Linux 7.0.0-44 x86_64, Nginx 1.28.3, host Node 24.19.0; direct server, SQLite queue and publication tests used the existing local image `spatial-studio-editor:c494f832`, Node 22.23.4. Direct server ran as UID 65534, read-only root, `--cap-drop ALL --security-opt no-new-privileges --pids-limit 128 --cpus 2 --memory 512m`, disk-backed bind mount, `/tmp` tmpfs 64 MiB; it did not run the production app. A local host client generated sparse zero fixtures (not real assets); no converter or browser model quality was measured. Nginx/Next/TLS trials used a separate disposable fixture, Next 16.4.6 with Node 22.23.2 and Ubuntu-based `spatial-import-eval:numpy`; the latter is below the supported Node floor. Nginx ran outside the app cgroup. A subsequent Alpine/Node 22.23.4 Next build attempt failed due to a missing musl SWC binary in the copied glibc dependency tree; see [alpine-build-failure.json](results/alpine-build-failure.json). The trial CA and TLS key were ephemeral and are not checked in. There is no evidence here for real client networks, production performance or actual Android.

- [direct-streaming.jsonl](results/direct-streaming.jsonl): 24 independent container trials, 3 each for native/tus × 16/64/128/256 MiB × 2; independently read completed file hashes, `apparentBytes` and `allocatedBytes`. Cgroup peak includes file cache. Native includes per-file streaming SHA-256 and `fsync`, tus does not; performance comparison is not equal work. Fixture hashing before timer and shared host cache excluded from throughput. Container restarts, not host cold cache.
- [next-nginx-tls.jsonl](results/next-nginx-tls.jsonl): six runs (three each buffering on/off), Nginx temp peak from open file descriptors, final stored bytes and independent SHA-256. [next-proxy-matched.json](results/next-proxy-matched.json) shows matched proxy truncation/422. [next-tus.json](results/next-tus.json) is one Next fixture run, not production version validation.
- [nginx-unauthenticated.jsonl](results/nginx-unauthenticated.jsonl): rate-limited unauthenticated request comparison. Bytes sent before 401 are client-observed, not necessarily bytes read by the application.
- [protocol.jsonl](results/protocol.jsonl): observed restart/resume, interruption, hashes and native cleanup; [fault-summary.json](results/fault-summary.json) records tmpfs OOM, ENOSPC and failed `unshare`. [queue-test.tap](results/queue-test.tap), [crash-test.log](results/crash-test.log), [archive-test.log](results/archive-test.log), [publication-test.tap](results/publication-test.tap), [existing-library-tests.log](results/existing-library-tests.log) record the separate behavioral tests. The publication test ran as root in its **disposable, networkless** container only to read the checked-out fixture under `/root`; it does not demonstrate sandboxing.

One early Next fixture accidentally dropped stream data while returning the expected digest. Those trials were discarded, the transform was fixed, and the retained Next results independently verify full-size files from disk. An echoed checksum alone is not verification.

## Reproduce the direct transport comparison

Requires Docker, Python 3, Node with `fetch`, npm and a local production-base image with Node ≥22.23.4; `LAB_IMAGE` can select another **disposable** test image. The shell below creates new files under a unique `/var/tmp` path; do not reuse a directory with data. No production application is contacted.

```sh
LAB_REPO="$PWD"
export ASSET_IMPORT_LAB_ROOT="$(mktemp -d /var/tmp/pr34-upload-XXXXXXXX)"
export LAB_IMAGE='spatial-studio-editor:c494f832'
chmod 755 "$ASSET_IMPORT_LAB_ROOT"
cp docs/spatial-studio/benchmarks/asset-import/{package.json,package-lock.json,server.mjs,client.mjs} "$ASSET_IMPORT_LAB_ROOT/"
touch "$ASSET_IMPORT_LAB_ROOT/.asset-import-lab"
cd "$ASSET_IMPORT_LAB_ROOT"
npm ci --ignore-scripts
truncate -s 256M fixture.bin
cd "$LAB_REPO"
LAB_REPEAT=3 python3 docs/spatial-studio/benchmarks/asset-import/bench.py
```

`bench.py` refuses cleanup without the marker, but will stop the fixed-name test container and remove its own `data` directory every trial. It binds only localhost port 43870. `protocol-test.py` exercises a running instance and restarts that container; start a fresh instance with `bench.start()` after `bench.reset()`, run the script with `ASSET_IMPORT_LAB_ROOT` set, and `bench.reset()` afterwards. Both scripts must use the same root. The fixed token and live `/stats` are laboratory-only.

## Other reproducible tests

```sh
python3 docs/spatial-studio/benchmarks/asset-import/archive-test.py
python3 docs/spatial-studio/benchmarks/asset-import/crash-lab.py
node --test docs/spatial-studio/benchmarks/asset-import/queue-test.mjs
bun test packages/mcp/src/storage/workspace-items.test.ts packages/mcp/src/tools/view-assets.test.ts
```

The queue needs `node:sqlite` (Node 22.23.4 in our test). To run publication, first build `packages/mcp` on the checked-out baseline to provide `packages/mcp/dist/storage/index.js`, then run `node --test docs/spatial-studio/benchmarks/asset-import/publication-test.mjs`. That script injects a failure between the two `WorkspaceItems` writes and uses a new temporary database path; it does not touch a real asset library. The crash lab uses temporary directories and explicit child exits, not real power loss. Archive tests are functional examples, not a hardened extraction implementation.

For Nginx tests, `nginx.conf` records the exact fixed loopback ports and original `/var/tmp/spatial-asset-import-lab` paths. Create a **new** dedicated root and rewrite all its paths to that root before starting a disposable Nginx; create a short-lived self-signed localhost test CA, `nginx-body` and `nginx-logs`. Its port 43871 forwards direct server, port 43874 forwards the separately built Next fixture on 43872. `proxy-bench.py`, `nginx-auth-bench.py` and `next-proxy-bench.py` show measurement mechanics; Next harness needs a built `next-fixture`, project `node_modules`, the recorded disposable image and Node 22.23.2 at its shown path. These are environment-specific research scripts, not a one-command production benchmark. The Next harness deletes `next-data` only when the lab marker is present. Build/run the fixture on the **supported** Node/Next deployment before using results to make implementation decisions.
