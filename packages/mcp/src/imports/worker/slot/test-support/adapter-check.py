"""Runs the Python adapters' shared contract helpers on cases from a JSON file, for blender-adapter.test.ts.

  python3 -I adapter-check.py <cases.json>

Prints one JSON array: for each case the helper's result, or {"failure": code, "detail": ...}.
Needs no Blender: the helpers (../python/import_contract.py) import nothing from it.
"""

import base64
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'python'))
import import_contract as adapter  # noqa: E402

with open(sys.argv[1], encoding='utf-8') as handle:
    cases = json.load(handle)
results = []
for case in cases:
    try:
        if case['kind'] == 'manifest':
            results.append(adapter.manifest_sha256(case['manifest']))
        elif case['kind'] == 'glb':
            results.append(adapter.measure_glb(base64.b64decode(case['data'])))
        elif case['kind'] == 'verify':
            results.append(adapter.verify_input(case['request'], case['inputRoot'], ('.blend',), 'a .blend')[0])
        elif case['kind'] == 'profile':
            results.append(adapter.resolve_profile(case['selection']))
        else:
            raise ValueError(case['kind'])
    except adapter.Failure as failure:
        results.append({'failure': failure.code, 'detail': failure.detail})
print(json.dumps(results))
