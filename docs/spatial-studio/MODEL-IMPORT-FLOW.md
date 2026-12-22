# Model import and review flow

**Current implementation (2026-12-22):** the import screen and MCP job tools can stage and review `.blend`, `.dwg` and `.dxf` files through the slot worker, then explicitly publish an admitted GLB to the existing workspace library. Uploads remain limited to 16 MiB per file. The worker image also has a scan reconstruction route. Direct `.step`/`.stp` conversion through OCCT is not implemented; a STEP upload does not imply a supported converter. The editor and worker were observed running on the VM; the deployed image passed the isolation gate with P11 on 2026-12-22, subject to its test limits; see [deployment](DEPLOYMENT.md#model-import-worker).

The MCP tools include `create_import_job`, `get_import_job`, `reissue_import_upload`, `cancel_import_job` and `publish_import_job`. Upload capabilities carry bytes over HTTP; MCP carries job metadata. Source and generated files remain distinct through review. After publication, default `ephemeral` retention removes source and staging; `retain-source` and `retain-all` are alternatives. Native-application comparison and selectable simplification remain future work. The plan and initial prototype notes below describe their original stage, not the complete current implementation.

This tracks the intended flow for `.blend` first, with DWG following when a reliable path exists. See [research](MODEL-IMPORT-RESEARCH.md) and [measurements](MODEL-IMPORT-BENCHMARK.md).

| Stage | Intended result |
| --- | --- |
| 1. Preserve source | Retain the original file with its hash, provenance and access scope. Track external dependencies and missing files. Keep source and generated versions distinct. |
| 2. Inspect | Report scene units, objects, hierarchy, geometry, materials, textures, modifiers, animation and unsupported or unknown features. Record tool versions and options. |
| 3. Convert candidate | Produce a full-detail GLB candidate in an isolated worker without deleting parts or decimating geometry. Report evaluated modifiers and any feature or unit uncertainty. |
| 4. Compare | Show native-source and Spatial Studio previews at matching viewpoints, dimensions, objects, material and texture inventory, and explicit warnings. Present unknown results as unknown. Permit inspection before a candidate is accepted. |
| 5. Prepare an optional variant | Let a person or agent select unwanted parts, texture sizes or geometry reduction. Keep the source and full-detail candidate unchanged. Preview each proposed variant and compare it with the retained candidate. |
| 6. Publish | Explicitly select a reviewed candidate or variant for the shared item library. Preserve provenance, unit decisions and warnings so it can be revisited. |

The GLB viewer uses triangle meshes and cannot retain every authoring concept from a Blender project. A converted shape and its source modifier are therefore distinct representations. A comparison should explain that difference and preserve the `.blend` so the user can edit the original later. A matching triangle count or image alone does not certify equivalence. Linked files, hidden objects, animation, material graphs, data blocks and CAD entities require their own checks.

An MCP interface should make the same stages available as jobs: submit or refer to a source, inspect status, read the inventory and warnings, compare candidates and publish an explicitly selected result. Names, authentication and storage contracts remain to be designed with the existing host and agent-surface boundaries. Preserve user-controlled project scope and do not make the source public merely because a shared item is published.

## Initial development

[`tools/model-import/blender_compare.py`](../../tools/model-import/README.md) is a local prototype. It retains its input, creates a GLB and a structured source-versus-reimport report. Seven tests cover a box, modifier, missing image, unit mismatch, empty input, existing output and an invalid file. Four GLB candidates also passed the existing structural validator and Khronos glTF Validator 2.0.0-dev.3.10 with zero errors and zero warnings. In a disposable local project, the converted textured-bevel GLB loaded in the [Spatial Studio import preview](benchmarks/model-import/spatial-studio-preview.png) with texture and dimensions 40 × 100 × 30 cm, was saved to the workspace catalog, and was placed through MCP with no issues reported by `verify_scene`. Compare the [source rendered in Blender](benchmarks/model-import/source-render.png). The camera and lighting differ, so this is a visual check rather than a pixel equivalence test. The centimeter candidate still has a dimensional mismatch, showing that format validation does not establish the intended scale.

Known gaps include a centimeter-scale fixture for which Blender 5.0.1 exports different measured dimensions. The prototype reports this and does not fix it silently. It has not been connected to the browser, MCP, production storage or an isolated conversion service. Its structured comparison is a Blender re-import. The separate Spatial Studio preview is a visual spot check and is not yet part of the report or an automated pixel comparison. File retention, preview UI, performance limits, animations, original CAD semantics and simplification variants remain to be implemented and tested.

## Other tools to evaluate

The [Khronos glTF Validator](https://github.com/KhronosGroup/glTF-Validator) checks format and reports issues. It does not establish that the intended dimensions, appearance, object hierarchy or CAD semantics survived. The four prototype outputs above were checked with its npm package without adding a runtime dependency. [glTF Transform](https://gltf-transform.dev/cli.html) and [meshoptimizer](https://github.com/zeux/meshoptimizer) are candidates for optional variants, subject to decoder compatibility and measured visual and geometric differences. They have not been integrated or benchmarked here.
