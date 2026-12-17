"""Runs the reconstruction adapter's bundle and capture checks, for reconstruction-adapter.test.ts.

  python3 -I -B reconstruction-check.py <bundle> [<bundle> ...]

Prints one JSON array: for each bundle what the adapter accepted (keyframe ids and provenance),
refused (counts by reason) and warned, or {"failure": code, "detail": ...}. Needs no Open3D: the
checks import only the standard library, and fusion.py is not imported.
"""

import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'reconstruction'))
import adapter  # noqa: E402

results = []
for path in sys.argv[1:]:
    try:
        bundle = adapter.Bundle(path)
        meta = adapter.read_bundle_manifest(bundle)
        capture = adapter.read_capture(bundle, meta)
        results.append({
            'accepted': [f['id'] for f in capture['frames']],
            'provenance': sorted({f['provenance'] for f in capture['frames']}),
            'refused': dict(capture['refused']),
            'warnings': capture['warnings'],
            'depthRangeFactor': meta['depthRangeFactor'],
        })
    except adapter.Failure as failure:
        results.append({'failure': failure.code, 'detail': failure.detail})
print(json.dumps(results))
