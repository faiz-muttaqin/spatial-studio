# VM deployment and CI hygiene (P1)

The upstream Dockerfile uses Bun 1.4.4 and Node to build the portable runtime. It stores SQLite and artifacts under `/data`. Compose defaults to `ghcr.io/pascalorg/pascal-editor:latest`. Use a local image built from the fork for Spatial Studio.

## Spatial Studio VM

Since 2026-12-04 the VM runs the editor and the MCP server as one Docker Compose project, `spatial-studio`, defined in the root-only `/etc/spatial-studio/compose.yml`. Both images are built on the VM from a commit of this repository and tagged with the commit's first eight characters (`spatial-studio-editor:<sha8>`, `spatial-studio-mcp:<sha8>`), with `pull_policy: never`. Their Dockerfiles are `Dockerfile.editor` and `Dockerfile.mcp` in `/usr/local/lib/spatial-studio`. Both containers run as non-root users with a read-only root filesystem, all capabilities dropped, `no-new-privileges`, 2 GB of memory, 2 CPUs and 128 processes each. They publish only on `127.0.0.1` (editor on 4310, MCP on 4311) and share the project volume. A leaked or compromised application stays inside its container, but it can still reach what the container is given: the project volume and the secrets in its env file.

### Deploy on merge

`spatial-studio-update.timer` runs `/usr/local/lib/spatial-studio/update` five minutes after each run ends. The script fetches `main` into its own bare clone, `/var/lib/spatial-studio/src.git`, and compares it with `/var/lib/spatial-studio/deployed-sha`. For a new commit it:

1. builds both images from a clean export of that commit, never from a working checkout;
2. points `compose.yml` at the new tags and sets `PASCAL_RUNTIME_VERSION` to the full SHA, keeping the previous file as `/var/lib/spatial-studio/compose.previous.yml`;
3. runs `docker compose up -d --wait`, then checks that `/api/health` reports the new SHA and that an unauthenticated `/mcp` still answers `401`;
4. on any failure, restores the previous `compose.yml`, brings that release back up and writes the SHA to `/var/lib/spatial-studio/failed-sha`, so it is not retried.

It keeps the three newest images of each kind and a week of build cache. There is no approval step: whatever reaches `main`, including lockfile changes, is built and deployed. This suits the current development stage; reinstate a gate before the instance holds data that matters or has other committers. A build takes several minutes, and each release restarts the MCP server, which ends open MCP sessions. Both releases use the same project volume, so rolling back a release does not undo data migrations.

- Check now: `sudo systemctl start spatial-studio-update.service`.
- Logs: `journalctl -u spatial-studio-update.service`.
- Retry a failed SHA: remove `/var/lib/spatial-studio/failed-sha` and start the service again.
- The live commit: `curl -s https://spatial-studio.faizmuttaqin.com/api/health` reports it as `version`.

Use this `location` in the HTTPS server block for `spatial-studio.faizmuttaqin.com`.

```nginx
location / {
    proxy_pass http://127.0.0.1:4310;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_buffering off;
    client_max_body_size 100m;
}
```

**The live server block (re-checked 2026-12-17).** It has changed since the note above was first written:
- At server level it streams request bodies (`proxy_request_buffering off`), sets no body-size cap (`client_max_body_size 0`) and uses 12-hour timeouts, for large video and 3D data.
- Its `location /` now sends `Host`, `X-Real-IP`, `X-Forwarded-For $remote_addr`, `X-Forwarded-Proto` and `X-Forwarded-Host`.

**The client address is a Cloudflare edge.** Nginx's error log shows client addresses in Cloudflare's ranges, so the site appears to sit behind Cloudflare. `$remote_addr`, and so the forwarded `X-Forwarded-For`, is then the Cloudflare edge, not the visitor.

**Per-client budgets.** Since the upstream sync (pascalorg #1417), the editor reads a client's address only behind trusted proxies.
- **Today.** `PASCAL_TRUSTED_PROXY_HOPS` is unset, so every client shares one sign-in budget and one scene API budget per kind of credential. That is safe, but while someone guesses passwords, a browser that has never signed in can be asked to wait.
- **To give every visitor its own budget:**
  1. Nginx restores the visitor's address with the real-IP module: `set_real_ip_from` with Cloudflare's published ranges, and `real_ip_header CF-Connecting-IP`.
  2. Then set `PASCAL_TRUSTED_PROXY_HOPS=1` in `editor.env`.
- **Not one without the other.** Setting the variable alone would give every visitor behind one Cloudflare edge the same budget.

This is the owner's choice and has not been made.

The editor's login password is stored in `/etc/spatial-studio/editor.env`, readable by root. `PASCAL_SCENE_API_ORIGINS` in that file allows browser requests from the public HTTPS origin. Use `/api/health` to check the proxy. The editor and optional bearer-authenticated Scene API use the same HTTPS address. An MCP client that launches a stdio server uses no listening port. A standalone MCP HTTP server is optional and has its own configurable port, which defaults to `3917` in the CLI.

### Project data

All project data, including `pascal.db`, artifacts, thumbnails and sharing settings, lives in the external Docker volume `spatial-studio-restored-20261204`, restored on 2026-12-04 in place of `spatial-studio-data`. It is not in a source checkout. The VM takes no automatic copy of this volume.

### Remote MCP through Nginx

The `mcp` service serves Streamable HTTP at `http://127.0.0.1:4311/mcp` and uses the same project volume as the editor. Add this block to the HTTPS virtual host at the same level as `location /`, which serves the editor on port `4310`.

```nginx
location = /mcp {
    proxy_pass http://127.0.0.1:4311;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Connection "";
    proxy_set_header Authorization $http_authorization;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 300s;
}
```

Run `sudo nginx -t && sudo systemctl reload nginx`. Configure the client with `https://spatial-studio.faizmuttaqin.com/mcp` and send `Authorization: Bearer <token>` using `PASCAL_MCP_HTTP_TOKEN` from the root-only file `/etc/spatial-studio/mcp.env`. An unauthenticated `GET /mcp` should return HTTP `401`.

`mcp.env` also sets `PASCAL_SERVER_SCRIPT_COMPILE=1` (since 2026-12-01; re-added on 2026-12-15 after the move to Compose dropped it), which Compose passes into the container through `env_file`. Without it, `add_object` and every `code` in `author_scene` (furniture, wall and floor finishes) are refused and agents are limited to the built-in catalogue. With it, the MCP compiles agent-written three.js modules in a child process inside the MCP container. The compile child process is started with an empty environment (`env: {}` in `packages/mcp/src/tools/local-geometry-scripts.ts`), so it does not inherit the MCP token or other variables. A child process is still not an untrusted-code sandbox, so anyone holding the MCP token can run code there, within the container's limits and with its access to the project volume. Treat the token as an administrator credential. To turn it off, remove the line and run `sudo docker compose -f /etc/spatial-studio/compose.yml up -d mcp`.

### Pictures for `view_scene` (headless Chromium)

`pascal-mcp` answers `view_scene` from a headless Chromium inside the MCP container, drawing the session's own scene, so no editor tab, sign-in or saved project is involved. It is off until `PASCAL_VIEW_CHROMIUM` is set, and the VM does not have it yet (status: the code is in the fork, the VM is unchanged). Variables are listed in the [MCP README](../../packages/mcp/README.md#pictures-without-an-editor-view_scene).

The MCP image recipe is `/usr/local/lib/spatial-studio/Dockerfile.mcp` on the VM. It already builds `@pascal-app/mcp` and bundles the driver, so `pascal-mcp` starts without `PASCAL_VIEW_CHROMIUM` and `/mcp` still answers `401` (checked against a copy of the recipe's steps on a merged tree). What is missing there is a Chromium, `playwright-core`, the page's `dist` and the environment. For the owner to apply; the commands are examples to adapt, not verified on the VM:

1. **A Chromium in the MCP image.** Debian or Ubuntu base: `apt-get install -y --no-install-recommends chromium`, binary `/usr/bin/chromium`. Alpine base: `apk add --no-cache chromium`, binary `/usr/bin/chromium-browser`. No GPU, no extra fonts and no browser sandbox are needed. Expect about 400 MB more image size.
2. **The built page in the image.** `bunx turbo build --filter=@spatial-studio/scene-view-page` produces `packages/scene-view-page/dist` (about 6 MB, with the texture and model decoders). It is a separate package because it bundles the viewer and the built-in plugin, which the MCP build must not depend on. Copy that folder into the runtime stage and name it with `PASCAL_VIEW_PAGE_DIR`. The setting is needed because the driver is bundled into `pascal-mcp`, and its default page folder is worked out from where the bundle sits, not from `packages/`.
3. **`playwright-core` in the image.** The driver imports it when the first picture is asked for, and a bundle that leaves it external (the packed CLI's does, and a review found the recipe's does) needs it installed beside the bundle: for example `npm install --omit=dev --prefix /app playwright-core@1.65.1` in the runtime stage, so that `/app/node_modules/playwright-core` resolves from the bundle. No browser download is needed, because `PASCAL_VIEW_CHROMIUM` names the system Chromium. Without the package, `view_scene` answers `view_unavailable` on first use and says Chromium could not start.
4. **Catalogue assets (optional).** Models and textures for the built-in catalogue come from a folder laid out like `apps/editor/public` (`items/`, `material/`, `hdri/`). Either copy that folder into the image and set `PASCAL_VIEW_ASSETS_DIR` (recommended), or set `PASCAL_VIEW_ASSETS_URL` to an origin that serves it. From inside the MCP container `127.0.0.1` is the container itself, not the editor, so the address must be the editor's Compose service address on the project network (for example `http://editor:3000`, using the service name and port in `compose.yml`), and the editor's proxy must leave those paths open. Without either, catalogue items and library textures are drawn as missing. Pieces an agent authors with `code` do not need this: they are read from the artifact store.
5. **Environment** in `/etc/spatial-studio/mcp.env`:

```text
PASCAL_VIEW_CHROMIUM=/usr/bin/chromium
PASCAL_VIEW_PAGE_DIR=/app/scene-view-page
PASCAL_VIEW_ASSETS_DIR=/opt/pascal-assets
```

The two folders are examples: use wherever the recipe puts the page and, if you copy them, the assets.

6. **Container settings.** The existing limits are enough. Chromium needs a writable `/tmp` and profile folder, because the read-only root leaves it none: add a `tmpfs: ['/tmp']` entry to the `mcp` service in `compose.yml` (the recipe's `HOME` must be writable too, or set `HOME=/tmp`). Chromium normally peaks near 170 tasks, over the 128-process limit, so when the cgroup's `pids.max` is below 300 the driver runs it in one process (about 75 tasks at peak). Nothing in the environment changes that choice.
7. **Apply.** After the image is rebuilt, run `sudo docker compose -f /etc/spatial-studio/compose.yml up -d mcp`. Then check with `view_scene` on a scene made by `author_scene`, once with `from` and once with `interior: { zoneId }`.

Measured, not on the VM: in a Linux arm64 container with Debian's Chromium 156 and the same flags as the MCP container (`--read-only --cap-drop ALL --security-opt no-new-privileges --memory 2g --cpus 2 --pids-limit 128 --tmpfs /tmp`), a furnished room drew at 1920 × 1200 in 48 s for the first picture and 21 s for the next, with a peak of 1.26 GB and 75 tasks. At 960 × 600 the times were 37 s and 13 s. The first picture compiles shaders in software, and the page then stays open for five minutes. The VM's CPU is probably slower, so check these times there. `PASCAL_VIEW_MAX_PX` defaults to 1280. An MCP client with a 60 s tool timeout may need `PASCAL_VIEW_MAX_PX=960`, or a longer timeout. A refusal says `view_timeout` when a picture takes longer than `PASCAL_VIEW_TIMEOUT_MS` (120 s). Pictures are drawn one at a time with one waiting: a further request is refused `view_busy` at once, and a call the client has cancelled is dropped.

The page loads only its own files, the artifacts and the assets source: every other request from the browser is refused, so a scene cannot make the browser fetch an outside address. Chromium is started with a short allow-list of environment variables (path, home, temp folder, locale, fonts), so it does not inherit the MCP token. It runs without its sandbox, which needs capabilities the container does not have; the container is the boundary.

### MCP through stdio

The `mcp-stdio` launcher was removed in the move to Compose. Use the HTTP endpoint, directly or through an SSH tunnel: `ssh -N -L 14311:127.0.0.1:4311 <vm>`, then `http://127.0.0.1:14311/mcp`.

### Model import upload

Status: the editor has the routes (model import phase 2). The Nginx location below was **applied on 2026-12-17** at the owner's request; see "Applied" at the end of this section.

**The routes.**
- `POST /api/imports` declares a job. It takes the admin session or the scene API token.
- The answer holds one upload capability per file, shown once. Each one is good for 15 minutes, for one file, for its exact size.
- `PUT /api/imports/uploads/<upload>` sends that file's bytes with `Authorization: Bearer <capability>`. It takes no other credential and refuses a query string.
- `GET` and `DELETE /api/imports/<job>` read and cancel a job. `POST /api/imports/<job>/uploads` issues a new capability for a file whose body failed.

**What does not change.** The limits are 16 MiB a file and a job, and 64 files. Conversion stays disabled.

**Where files go.** Files land in `pascal.db.imports/` beside the database, on the project volume.
- A body is written to `staging/` while it arrives and counted and hashed as it goes. It moves to `source/` only once it matches its declaration.
- A body is refused unless at least 64 MiB of free space would remain after it (`statfs` on the volume, less what other bodies in flight have reserved).
- If a body sends nothing for 60 s, the editor stops reading it at once. It answers `408` (`stalled`), fails the session, deletes the partial file and frees its share of the free space. The connection itself can stay open until Nginx's `client_body_timeout` or Node's request timeout closes it.
- At most 4 bodies are received at once and at most 20 jobs take files at once (jobs past their `expires_at` do not count). Beyond that the editor answers `429` with `Retry-After`.
- While the editor runs, a sweep each minute fails uploads whose receiver went silent for over two minutes (for example across a restart) and finishes any handoff the database refused. A client whose upload was cut by a restart can get a new capability about two minutes later.

**Inside the editor.** The editor streams the body. Its proxy matcher skips `/api/imports/uploads/`, because Next reads the whole body into memory before the route runs whenever its proxy runs, and cuts it at `proxyClientMaxBodySize`.

**Through Nginx.** The live server block already streams bodies with no size cap (see "The live server block" above). The location below gives the upload route tighter limits than the rest of the site, which keeps its no-limit settings for video and 3D data.

**The location.** It needs a connection-count zone, declared once in the `http` context (for example in a file under `/etc/nginx/conf.d/`), not inside a `server` block:

```nginx
# Concurrent model uploads per client address.
limit_conn_zone $binary_remote_addr zone=imports_upload:1m;
```

Then put the location in the HTTPS server block for `spatial-studio.faizmuttaqin.com`, beside `location /`:

```nginx
# Model import upload: pass the body to the editor as it arrives.
location ^~ /api/imports/uploads/ {
    limit_conn imports_upload 4;
    limit_conn_status 429;
    proxy_pass http://127.0.0.1:4310;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_request_buffering off;
    proxy_buffering off;
    client_max_body_size 17m;
    client_body_timeout 60s;
    proxy_send_timeout 60s;
    proxy_read_timeout 120s;
}
```

How it works:
- `client_max_body_size 17m` matches the 16 MiB limit plus headroom, as `proxyClientMaxBodySize` does. A declared length over it is refused by Nginx before any bytes are sent on.
- The two 60 s timeouts match the editor's idle timeout.
- `limit_conn` allows 4 upload connections per client address, the same as the editor's own cap on bodies in flight. Nginx answers `429` beyond that, before the editor is involved.
- It sends no `X-Forwarded-For`, like the live block. That header goes together with `PASCAL_TRUSTED_PROXY_HOPS` (see above), and the upload route does not use a client address.
- Node's own `requestTimeout` (300 s by default; `next start` does not change it) still ends any request that takes longer as a whole. Once bodies stream through, a 16 MiB file therefore needs at least about 56 KB/s (about 450 kbit/s). Slower clients are cut off and must retry with a new capability.

To apply it, run `sudo nginx -t && sudo systemctl reload nginx`. Then check it: a `PUT` with an empty body and no `Authorization` header should get `401` with `{"error":"unauthorized"}` from the editor:

    curl -s -X PUT --data-binary '' https://spatial-studio.faizmuttaqin.com/api/imports/uploads/aaaaaaaaaaaaaaaa

To undo it, remove the block and reload. Uploads then go back to being buffered by Nginx.

### Model import worker

**Observed 2026-12-22:** the editor at `c52c4746` runs the queue loop with `PASCAL_IMPORT_CONVERSION=enabled`, and a separate `spatial-studio-import-worker:c52c4746` container is running. This supersedes older disabled/not-applied notes. Its Docker image ID was `sha256:e23217731273c2a034fb54d30d98217654971049bac2c8b08ee83d546d354d4c`.

With the owner's approval, the full isolation gate ran on this VM against that image and editor image on 2026-12-22: **GATE PASS**, both negative controls detected, all candidates passed, including P11 on the worker image. The [raw result](../../tools/import-isolation-gate/results/2026-12-22-image-c52c4746.json) and [console log](../../tools/import-isolation-gate/results/2026-12-22-image-c52c4746.txt) are saved. Gate containers used 512 MiB and 64 PIDs rather than the production worker's 2 GiB and 128 PIDs; it did not run in or alter the live worker, and a pass is specific to the tested image, host and harness. The editor remained healthy after the run. Re-run the gate for changed images or runtime settings.

**Deployment gate gap:** on 2026-12-22 the VM's `/usr/local/lib/spatial-studio/update` was inspected read-only. For each new `main` commit it builds an import-worker image with that commit's label and changes Compose to the new tag, while the existing enabled setting persists. The script does not run the isolation gate before rollout. Thus even a documentation-only merge can replace the tested worker image with one that has no recorded image-specific gate. Before approving another merge/deploy, agree on and verify a deployment procedure that keeps the tested image or keeps conversion disabled until the new image passes the full gate; any VM configuration change needs the owner's approval. The observation and gate run did not change the updater or Compose configuration.

**What it does.** `apps/editor/instrumentation.ts` starts one loop per editor process when the server starts, in the Node runtime only and never during `next build`.
- It reconciles `pascal.db.imports/` in full at start and hourly, and the jobs that can still change every minute. That expires uploads left past their `expires_at` (their upload sessions too) and deletes their staging files, expires `failed` jobs 24 hours after they ended and releases their files under the job's retention, removes job directories with no job row after an hour, and puts back jobs whose lease ran out.
- It claims queued jobs one at a time, with one conversion slot across every process that shares the database. While conversion is disabled the runner refuses, so every job ends `failed` with `isolation_unavailable` before any file is copied or any process starts. Conversion runs through the worker slot only once it is enabled (below and "Model import worker image").
- The loop uses the scene database (`PASCAL_DB_PATH`, else `PASCAL_DATA_DIR/pascal.db`) and project volume. When conversion is enabled it hands jobs to a separate slot worker container. The MCP container does not run the loop.
- `PASCAL_IMPORT_CONVERSION` controls the runner. On this VM it was observed enabled on 2026-12-22. Its values:
  - unset, empty or `disabled`: off, the refusing runner;
  - `enabled` with `PASCAL_IMPORT_SLOT_IN` and `PASCAL_IMPORT_SLOT_OUT` set (absolute, distinct): the slot runner, logged `started (one slot; conversion is enabled, through worker slot 1)`;
  - `enabled` without them: still refusing, logged `... conversion is enabled but no worker slot is configured ...`, and each job's error says so;
  - anything else, or one slot directory without the other: the worker does not start (`not started (PASCAL_IMPORT_CONVERSION)` or `not started (PASCAL_IMPORT_SLOT_IN)`); the rest of the editor is unaffected.
- Each request records the deployment's commit from `PASCAL_RUNTIME_VERSION`, which the VM sets to the full SHA. Without a full SHA it records 40 zeros.

**The off switch.** The queue loop is on by default. Conversion refuses only when the conversion setting or slot is not enabled. To turn it off, add `PASCAL_IMPORT_WORKER=off` to `/etc/spatial-studio/editor.env` and recreate the editor: `sudo docker compose -f /etc/spatial-studio/compose.yml up -d editor`.
- Unset, empty (`PASCAL_IMPORT_WORKER=`) and `on` all mean on.
- Any other value leaves it off, with a log line saying so.
- While it is off, nothing expires abandoned uploads or applies retention, so their files stay on the volume. The upload's own one-minute sweep (silent receivers, stuck handoffs) still runs.
- Queued jobs wait. Once the worker runs again, it fails any job that waited longer than 24 hours, with `internal_error` (its detail says it waited in the queue too long), not `isolation_unavailable`. A job whose lease ran out on its last allowed attempt also ends `internal_error`.
- The setting also works for `next dev` and the portable runtime, which start the worker the same way.

**First start (historical, when conversion was disabled).** The VM redeploys about five minutes after a merge, and the editor container then starts the loop. Its first full reconcile touches only `pascal.db.imports/` and the `import_*` tables:
- uploads past their time are expired and their files removed (retention `ephemeral`, the default, keeps nothing);
- staging leftovers of finished jobs, and job directories with no job row that are older than an hour, are removed;
- jobs already `queued` are claimed and end `failed(isolation_unavailable)`; their source files are kept for 24 hours, then released.

Scenes, artifacts and the rest of the volume are not touched. Names under `pascal.db.imports/` that are not server ids are reported as unknown entries and left alone.

**Logs.** Lines start with `import worker:` and hold counts, job ids and error codes, never file names, tokens or disk paths. To read them: `sudo docker compose -f /etc/spatial-studio/compose.yml logs editor | grep 'import worker'`.
- `started ...`: once, when the loop is running.
- `not started (<code>); trying again in <wait>`: the start failed, for example `not started (ERR_SQLITE_ERROR 5)` (SQLite's result code 5: the database is locked) or `not started (PASCAL_IMPORT_CONVERSION)`. An error that carries no code is logged as `unknown`, never by its message. The next try comes a minute later, and each further failure doubles the wait, up to an hour.
- `full reconcile: ...` or `recent reconcile: ...`: one line for each reconcile that changed or reported something, for example `full reconcile: uploads expired 1, files released 1, ...`.
- `error (<code>)`: a claim or attempt step failed; the loop goes on.
- `stopped` at shutdown, or `still busy after 3000 ms; exiting anyway (the next start reconciles)` when the current step did not end in time.

**Stopping.** On SIGTERM or SIGINT the loop stops claiming and finishes its current step, then closes the database. Next's own exit waits for that for at most 3 seconds, then goes ahead; the next start reconciles whatever was left. An attempt cut off by a stop is not recorded: its 60-second lease runs out, and the next reconcile after that puts the job back in the queue, as one of its three attempts.

**Limits.**
- The loop shares the editor's event loop. A reconcile yields every 100 rows, but a full one over a large `pascal.db.imports/` can still add some latency to requests while it runs.
- After a restart inside an attempt's lease, the next claim waits for the lease to run out and the next reconcile, up to about two minutes.
- While idle, the loop asks for a job every 5 seconds, and each claim takes SQLite's write lock (`BEGIN IMMEDIATE`) briefly, even when nothing is queued. It is a short transaction under the 5-second busy timeout, so other writers wait at most for it; a read first would avoid the lock, but that is a change to the queue's claim.

### Model import worker image

**Observed 2026-12-22:** the slot service and enabled conversion setting are present on the VM; see the image gate and its limits above. The worker uses UID/GID 1000, no network, a read-only root, all capabilities dropped, `no-new-privileges`, 128 PIDs, 2 CPUs and a 2 GiB memory limit. The input volume is read-only and the output volume is writable. These checks do not establish cross-job isolation or replace the full gate and P11. The layout is slot per worker (converter contract §9.1).

**The image.** `Dockerfile.import-worker` at the repository root, built from the same commit as the
other two images:

    docker build --platform linux/amd64 -f Dockerfile.import-worker -t spatial-studio-import-worker:<sha8> <export of the commit>

It is Node 22 on Debian trixie-slim (both base images pinned by digest), the worker's entrypoint, and
three converters: Blender 5.0.1 from the official release (pinned by SHA-256) with its adapter for
`.blend` files, acadrust with its adapter for `.dwg` and `.dxf`, and Open3D TSDF fusion for capture
bundles (`.scanbundle`, below). It
is linux/amd64 only, because Blender publishes no other Linux build, and about 2.0 GB unpacked (Blender
is 1.2 GB of it and the reconstruction packages 378 MB; measured 2026-12-17 in OrbStack). It runs as
1000:1000, has no package manager, and its `node` is execute-only so that PID 1 cannot be traced by a
converter of the same uid. The Debian libraries Blender links against come from the distribution at
build time, unpinned beyond the base image.

**acadrust.** The `acadrust-import` CLI (`tools/import-worker/acadrust`) is built in its own stage
with Rust 1.100.1 (pinned by digest): the crates `Cargo.lock` names are fetched, then the build runs
with no network. Only the binary (about 11 MB) reaches the image. On an arm64 Mac emulating amd64,
the fetch took 51 s and the compile 4 min 41 s with two jobs; natively on arm64 the compile took
2 min 13 s.

**Reconstruction.** Debian's Python 3.13 (from the distribution at build time) runs the route's
adapter, with four wheels installed in their own stage from
`tools/import-worker/reconstruction/requirements.txt`, each pinned by SHA-256 and installed with no
dependency resolution: numpy 2.5.5, open3d-cpu 0.20.0, xatlas 0.0.11 and fast-simplification 0.2.0
(the versions PR #55 measured). They add about 380 MB unpacked, 311 MB of it Open3D.

**Licences (background, not legal advice).** The image combines MIT code with Blender, which is
GPL-3.0-or-later, and its bundled libraries under their own licences (the texts are in
`/opt/blender/license/`), with acadrust, which is MPL-2.0, and with the reconstruction packages:
Open3D, xatlas and fast-simplification are MIT and numpy BSD-3-Clause. Open3D's library is built with
third-party libraries whose notices are in Open3D's source repository at v0.20.0, not in the wheel.
numpy bundles OpenBLAS (BSD-3-Clause) and libgfortran, and fast-simplification libgomp, both
GPL-3.0-or-later with the GCC Runtime Library Exception; the texts are in each wheel's
`.dist-info/licenses/`.
- Running Blender as a separate program, exchanging files with the application, is the arrangement
  the converter decision describes; it does not change the application's licence.
- The adapter (`adapter.py`) runs inside Blender and uses its Python API. Blender's own licensing
  guidance treats such scripts as covered by the GPL when distributed with or for Blender. The
  adapter is MIT, which is compatible, so in a distributed image it would be passed on under the
  GPL's terms as part of that combination.
- Building the image on the VM for this deployment is not distribution. Publishing it, or giving it
  to anyone, is: the GPL's conditions then apply to Blender (its licence texts and the offer of its
  corresponding source, which blender.org publishes per release). Ask the relevant adviser before
  an image leaves the VM.
- The GCC runtime libraries carry their licence texts in the wheels; if the image is ever given to
  anyone, ask the relevant adviser how the exception applies, as for Blender.
- acadrust's MPL-2.0 is a file-level copyleft on its own source files. The 74 other crates the
  `acadrust-import` binary is built from are MIT, Apache-2.0, BSD, Zlib, Unlicense, 0BSD or BSL-1.0
  (one also Unicode-3.0), read from `cargo metadata` on 2026-12-17. If the image is ever given to
  anyone, the MPL's conditions on acadrust's source (the pinned revision) come into play: ask the
  relevant adviser first, as for Blender.

**The service, for one slot.** Values for the contract's process maxima (§6); lower ones need a
smaller `out` volume too, or the runner's `slot-bounded` check refuses the slot.

```yaml
services:
  import-worker-1:
    image: spatial-studio-import-worker:<sha8>
    pull_policy: never
    restart: unless-stopped
    # Must be the editor's uid:gid (`sudo docker compose -f /etc/spatial-studio/compose.yml exec editor id`),
    # so the editor can always wipe what the worker wrote.
    user: "1000:1000"
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    network_mode: none
    ipc: none
    # The contract's memoryBytes. The out tmpfs is charged to this limit as the worker writes it.
    mem_limit: 2g
    platform: linux/amd64
    memswap_limit: 2g
    cpus: 2
    # The contract's maxProcesses; threads count too.
    pids_limit: 128
    volumes:
      - import-slot-1-in:/slot/in:ro
      - import-slot-1-out:/slot/out
    # Nothing else: no environment or env_file, no project volume, no ports, no Docker socket,
    # and no `init: true` (the entrypoint must be PID 1).

  editor:
    volumes:
      # Added beside its existing volumes.
      - import-slot-1-in:/import-slots/1/in
      - import-slot-1-out:/import-slots/1/out

volumes:
  import-slot-1-in:
    driver: local
    driver_opts: { type: tmpfs, device: tmpfs, o: "size=32m,uid=1000,gid=1000,mode=0700" }
  import-slot-1-out:
    # scratchBytes 1024 MiB + outputBytes 80 MiB + logBytes 1 MiB + 8 MiB for control files.
    driver: local
    driver_opts: { type: tmpfs, device: tmpfs, o: "size=1113m,uid=1000,gid=1000,mode=0700" }
```

**What that means.**
- `uid` and `gid` in both volumes' options must equal the service's `user`. The `in` volume holds
  one job's input (16 MiB today) and its request.
- Both volumes are tmpfs: their content is in memory and goes when the last container using them
  stops, and a host reboot leaves nothing behind. The editor holds them mounted, so a worker restart
  keeps them.
- More concurrency means more slots: a service and two volumes each, with the editor mounting every
  pair. One slot matches the queue's one conversion slot today.
- The update script would build this image beside the other two and keep the same tag scheme. A new
  release recreates the worker, which ends a job in progress: its attempt fails and the job is retried.
- Docker restarts a container that exits within 10 s of starting after a growing delay (doubling, up
  to one minute). The runner waits up to 45 s for a ready worker, so back-to-back short jobs can make
  an attempt fail with `isolation_unavailable` and be retried.

**Reference configuration** (historical instructions; parts are now applied). For any changed image or deployment, obtain the owner's OK and pass the full target-runtime gate with P11 before enabling untrusted conversion. The VM's files are not in this repository; verify actual configuration before applying any of these steps.

1. *Check the editor.* Its uid and gid become the worker's and the volumes' (`id -u`, `id -g`), and
   its image must have `mkfifo` (the runner creates the slot's liveness FIFO with it):

       sudo docker compose -f /etc/spatial-studio/compose.yml exec editor sh -c 'id -u; id -g; command -v mkfifo'

   No `group_add` is needed: in this layout the editor and the worker share that uid; the worker
   gets no other access.
2. *The update script* (`/usr/local/lib/spatial-studio/update`), beside the two existing builds,
   from the same clean export and with the same tag:

       docker build --platform linux/amd64 -f Dockerfile.import-worker \
         -t "spatial-studio-import-worker:${sha8}" "$export_dir"

   It points `compose.yml`'s `import-worker-1` image at the new tag as it does for the other two,
   and keeps the three newest worker images, as it does for each kind:

       docker image ls spatial-studio-import-worker --format '{{.CreatedAt}}\t{{.Repository}}:{{.Tag}}' \
         | sort -r | tail -n +4 | cut -f2 | xargs -r docker image rm

3. *`compose.yml`*: the `import-worker-1` service, the two volumes and the editor's two mounts, as
   above, with `user:` and the volumes' `uid`/`gid` set to the values from step 1.
4. *`/etc/spatial-studio/editor.env`*:

       PASCAL_IMPORT_CONVERSION=enabled
       PASCAL_IMPORT_SLOT_IN=/import-slots/1/in
       PASCAL_IMPORT_SLOT_OUT=/import-slots/1/out

5. *Apply and check*: `sudo docker compose -f /etc/spatial-studio/compose.yml up -d --wait`. The
   editor's log says `import worker: started (one slot; conversion is enabled, through worker slot 1)`,
   and `docker compose ... ps import-worker-1` shows it running. Import a small `.blend`: the job
   goes `queued`, `running`, `review_ready`. A job that fails `isolation_unavailable` names the
   check that failed (for example `worker-ready` when the worker is not running, or one of the
   worker's own checks).
6. *To turn conversion off again*: remove the three lines from `editor.env` and run
   `sudo docker compose -f /etc/spatial-studio/compose.yml up -d editor`. Jobs then fail
   `isolation_unavailable` again; the worker service can stay.

Each running attempt still reserves the contract's scratch, output and log bytes (about 1.1 GiB)
plus 512 MiB on the project volume, although scratch is now on the worker's tmpfs; the reservation
is generous, not short.

## Initial private single-workspace smoke
Prerequisites: Git, Docker Engine, reachable VM, DNS domain pointing to VM, Caddy or existing trusted TLS proxy. Allow inbound 80/443 if using Caddy public ACME; restrict SSH. Do not expose raw editor port to internet. Domain below is a placeholder; substitute actual domain. Do not add secrets to repo or shell history.

    git clone https://github.com/faiz-muttaqin/spatial-studio.git
    cd spatial-studio
    git rev-parse HEAD
    docker build -t spatial-studio:local .
    docker volume create spatial-studio-data

Create a private file outside the checkout, e.g. ~/.spatial-studio.env (chmod 600):
    PASCAL_ADMIN_PASSWORD=<strong generated password>
    PASCAL_PUBLIC_URL=https://studio.example.com
    PASCAL_SCENE_API_TOKEN=<optional separate generated token>

    docker run -d --name spatial-studio --restart unless-stopped \
      --env-file "$HOME/.spatial-studio.env" \
      -p 127.0.0.1:3000:3000 \
      -v spatial-studio-data:/data spatial-studio:local

Host-installed Caddyfile example (replace hostname):
    studio.example.com {
        reverse_proxy 127.0.0.1:3000
    }

Validate/reload with the host's Caddy installation; if Caddy runs in Docker, use a shared private network and service DNS instead of host loopback. Existing reverse proxy is fine. See [Caddy reverse proxy](https://caddyserver.com/docs/quick-starts/reverse-proxy) and [automatic HTTPS](https://caddyserver.com/docs/automatic-https). Never use a publicly trusted hostname with insecure browser certificate bypass.

## Acceptance
- curl -fsS http://127.0.0.1:3000/api/health (on VM); HTTPS health via actual hostname.
- Unauthenticated project/API requests denied; login succeeds; create, save, reload a disposable scene, restart container and verify persistence.
- Test mobile Chrome secure context, camera permission, WebXR features independently; no scanner implementation is claimed yet.
- Verify MCP endpoint/auth against actual self-host runtime, do not point agent to upstream hosted Pascal by mistake. Single workspace shares scenes with all logged-in users; no multi-tenant launch. Keep public embeds disabled for private rooms.
- Do not delete the data volume. Monitor disk and RAM, record actual resource usage. No GPU required for baseline.

## CI/release
Existing CI: .github/workflows/ci.yml (main push/PR; lint/i18n/types/tests/build etc), docker.yml (image smoke on paths/manual), mcp-ci.yml. Existing release.yml manual dispatch uses upstream npm/OIDC/deploy key and publishing; mcp-registry.yml validates/publishes upstream server identity and remote URL; mcp-registry-deprecate-legacy.yml also inherited. Do not run release or registry publication. Repository Actions activation/settings not verified. Before enabling automation, P1 should guard upstream publishing by repository identity or disable workflows in fork; preserve normal CI and audit full triggers/permissions. No upstream package namespace publishing. Review pinned external plugin licenses and hosted endpoints. Current commit is docs-only; workflow files unchanged.

**Applied (2026-12-17, at the owner's request).**
- **Files.**
  - The zone is in `/etc/nginx/conf.d/spatial-studio-imports.conf`.
  - The location is in the site's HTTPS server block, before `location /`. Its headers match the live `location /`: `Host`, `X-Real-IP`, `X-Forwarded-For $remote_addr`, `X-Forwarded-Proto` and `X-Forwarded-Host`.
  - A copy of the site file from before the change is in `/root/` (`nginx-spatial-studio-site.bak-<UTC time>`).
- **Checks.** `nginx -t` passed, and Nginx reloaded without a restart. Checked from outside:
  - `/api/health` gives 200, `/mcp` gives 401 without a token, `/login` gives 200, and `/` redirects to sign-in.
  - A PUT to the upload route without a token gives 401 at once.
  - An 18 MB body gets 413 from Nginx after about 1.8 MB was sent. The error log notes "client intended to send too large body".
- **The Cloudflare caveat.** The 4-connection cap counts per Cloudflare edge address, not per visitor, until the real-IP module is set up (see "Per-client budgets").
- **To undo it:**
  1. Restore the copy from `/root/`.
  2. Remove the conf.d file.
  3. Run `nginx -t`, then `systemctl reload nginx`.

