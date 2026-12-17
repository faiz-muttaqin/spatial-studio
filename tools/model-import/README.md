# Blender import comparison prototype

This is a local experiment for static items. It does not add an upload endpoint, run as a service, publish a library item, simplify a mesh, or change Spatial Studio's MCP interface. It reads an existing `.blend`, writes a new GLB, imports the GLB back into Blender, and writes a JSON inventory and warnings. The source file is never saved. Its SHA-256 is included in the report.

Run Blender in a separate isolated environment with no network, no credentials or project data, a read-only root filesystem and a writable temporary directory. Set CPU, memory, process count, file size and execution-time limits in the caller. Disable automatic script execution with `-Y`. The script itself is not a sandbox. Blender and its glTF exporter must be available in the isolated environment. The Ubuntu 26.04 test image used Blender 5.0.1 and `python3-numpy`.

```sh
blender -b --factory-startup -Y --python-exit-code 1 /work/input.blend \
  --python /tools/blender_compare.py -- /work/candidate.glb /work/report.json
```

The GLB and report paths must be new and distinct from each other and the source. Choose a fresh temporary directory for each run. The tool exports with modifiers evaluated. The `.blend` retains the original modifiers and remains unchanged. No mesh decimation, texture resizing or removal of chosen parts is performed. The report records dimensions, geometry counts, object types and names, parent names, collections, materials, file images, modifier types, shape keys, constraints, animation and selected warnings. Compare `dimensions_comparison_m` and the two inventories before using a candidate. Unit scale mismatches are reported without correcting the output silently.

The report is evidence, not a complete fidelity verdict. It compares Blender's source scene with the GLB re-imported into Blender. It does not check all topology, material graphs, image pixels, object settings, animations, linked assets, hidden objects or rendering in Spatial Studio. Appearance and metadata need independent comparison in the viewer. The caller must validate the output and treat an absent report, exception, non-zero exit, excessive resource use and any warning as a reviewable outcome. Size compatibility with Spatial Studio is not guaranteed.

## Run the tests

With the temporary local image used in the benchmark, from the repository root:

```sh
docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 128 --memory 2g --cpus 2 \
  --user 65534:65534 --tmpfs /tmp:rw,noexec,nosuid,size=256m -e HOME=/tmp \
  -v "$PWD/tools/model-import:/tools:ro" spatial-import-eval:numpy \
  python3 /tools/test_blender_compare.py
```

Alternatively run `BLENDER_IMPORT_IMAGE=spatial-import-eval:numpy bun run verify:model-import`. The verifier stops at the first failure. If a local Blender executable is available, `bun run verify:model-import` also runs the generated trusted fixtures directly. The image is local to the test machine. Build and pin a maintained image before using this workflow elsewhere. The tests create disposable files under the container's `/tmp`.
