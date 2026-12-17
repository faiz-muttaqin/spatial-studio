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

**The live block differs (checked 2026-12-17).** On the VM, `location /` sets only the WebSocket upgrade headers: it sends no `Host`, `X-Forwarded-Host`, `X-Forwarded-Proto` or `X-Forwarded-For`, and it keeps Nginx's default request buffering. Since the upstream sync of 2026-12-17 (pascalorg #1417), the editor reads a client's address only behind trusted proxies.
- **Today.** `PASCAL_TRUSTED_PROXY_HOPS` is unset, so every client shares one sign-in budget and one scene API budget per kind of credential. That is safe, but while someone guesses passwords, a browser that has never signed in can be asked to wait.
- **Per-client budgets.** Setting `X-Forwarded-For $remote_addr` here and `PASCAL_TRUSTED_PROXY_HOPS=1` in `editor.env`, together, gives every client its own budget.
- **Both or neither.** Do not set the variable without the header: a client could then choose its own address.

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

### MCP through stdio

The `mcp-stdio` launcher was removed in the move to Compose. Use the HTTP endpoint, directly or through an SSH tunnel: `ssh -N -L 14311:127.0.0.1:4311 <vm>`, then `http://127.0.0.1:14311/mcp`.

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
