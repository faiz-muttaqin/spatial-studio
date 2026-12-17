#!/usr/bin/env bash
# Run one command in the benchmark container, capped so that it cannot disturb other services on the host.
# Cores are pinned rather than rationed: a fractional CPU quota stalls OpenMP threads that wait for each
# other, which made early timings meaningless. Core 0 stays free for other services.
# usage: LAB=/path/to/lab [IMAGE=..] [CORES=1-3] [THREADS=3] [MEM=7g] lab.sh COMMAND...   ($LAB is /lab, the scripts are /bench)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
exec docker run --rm --network none --cpuset-cpus "${CORES:-1-3}" --cpu-shares 128 --memory "${MEM:-7g}" --memory-swap "${MEM:-7g}" \
  --pids-limit 1024 --oom-score-adj 800 --cap-drop ALL --security-opt no-new-privileges \
  -e OMP_NUM_THREADS="${THREADS:-3}" -e PYTHONPATH=/bench -e HF_HUB_OFFLINE=1 -e TORCH_HOME=/lab/torch \
  -v "$LAB":/lab -v "$here/bench":/bench:ro -w /lab "${IMAGE:-recon-lab:base}" "$@"
