#!/usr/bin/env python3
"""Coverage run: every DWG under /data through each converter. One JSON object per file.

Runs inside spatial-import-followup:analysis (Debian trixie, so it can execute all the
benchmark binaries), offline and resource limited, with these read-only mounts:
  /data       LibreDWG test-data at bb17971
  /acadrust   acadrust release examples (dwg2glb)
  /bin-extra  dwgread and dwg2dxf from the libredwg image, and dwg-to-gltf (dwg-rs)
  /usr/local/bin/OpenCADStudio
"""

import json
import os
import re
import shutil
import struct
import subprocess
import tempfile
import time
from pathlib import Path

TIMEOUT = 120
KINDS = {
    "3DSOLID": "3dsolid", "BODY": "body", "REGION": "region", "SURFACE": "surface",
    "EXTRUDEDSURFACE": "surface", "REVOLVEDSURFACE": "surface", "LOFTEDSURFACE": "surface",
    "SWEPTSURFACE": "surface", "PLANESURFACE": "surface", "NURBSURFACE": "surface",
    "3DFACE": "3dface", "MESH": "mesh",
}


def run(command):
    start = time.monotonic()
    try:
        done = subprocess.run(command, capture_output=True, text=True, errors="replace", timeout=TIMEOUT)
        return done.returncode, done.stdout + done.stderr, round(time.monotonic() - start, 3)
    except subprocess.TimeoutExpired:
        return "timeout", "", float(TIMEOUT)


def inventory(path, work):
    dxf = work / "inventory.dxf"
    code, _, _ = run(["/bin-extra/dwg2dxf", "-y", "-o", str(dxf), str(path)])
    if not dxf.exists():
        return {"readable": False, "exit": code}
    lines = dxf.read_text(encoding="latin-1").splitlines()
    counts, section = {}, None
    for i in range(0, len(lines) - 1, 2):
        code_line, value = lines[i].strip(), lines[i + 1].strip()
        if code_line == "2" and i >= 2 and lines[i - 1].strip() == "SECTION":
            section = value
        elif code_line == "0" and section in ("ENTITIES", "BLOCKS") and value in KINDS:
            counts[KINDS[value]] = counts.get(KINDS[value], 0) + 1
    return {"readable": True, "exit": code, "entities_3d": counts}


def acadrust(path, work):
    out = work / "acadrust"
    out.mkdir()
    code, log, seconds = run(["/acadrust/dwg2glb", str(path), str(out), "--timeout", str(TIMEOUT - 10)])
    result = {"exit": code, "seconds": seconds}
    for report in out.rglob("*.report.json"):
        data = json.loads(report.read_text())
        result["status"] = data.get("status")
        result["triangles"] = data.get("triangle_count", 0)
        result["skipped"] = len(data.get("skipped") or [])
        result["fallbacks"] = len(data.get("fallbacks") or [])
    match = re.search(r"\[1/1\] (\w+)\s+\S+\s+(.*)", log)
    if match:
        result.setdefault("status", match.group(1))
        if result["status"] != "ok":
            result["message"] = match.group(2)[:200]
    return result


def opencadstudio(path, work):
    step, stl, script = work / "o.step", work / "o.stl", work / "o.scr"
    script.write_text(f"STEPOUT {step}\nSTLOUT {stl}\n")
    code, log, seconds = run(["OpenCADStudio", "--each", str(script), str(path)])
    result = {"exit": code, "seconds": seconds, "opened": 'Opened "' in log}
    if stl.exists():
        result["stl_triangles"] = (stl.stat().st_size - 84) // 50
    if step.exists():
        text = step.read_text(errors="replace")
        result["step_closed_solids"] = len(re.findall(r"=\s*(?:MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS)\b", text))
        result["step_faces"] = len(re.findall(r"=\s*ADVANCED_FACE\b", text))
    if not stl.exists() and not step.exists():
        lines = [x.strip() for x in log.splitlines() if x.strip() and "Opening" not in x]
        result["message"] = " | ".join(dict.fromkeys(lines))[:300]
    return result


def dwg_rs(path, work):
    glb = work / "rs.glb"
    code, log, seconds = run(["/bin-extra/dwg-to-gltf", str(path), str(glb)])
    result = {"exit": code, "seconds": seconds}
    if glb.exists():
        raw = glb.read_bytes()
        doc = json.loads(raw[20 : 20 + struct.unpack_from("<I", raw, 12)[0]])
        modes = [p.get("mode", 4) for m in doc.get("meshes", []) for p in m["primitives"]]
        result["triangle_primitives"] = modes.count(4)
        result["line_primitives"] = len(modes) - modes.count(4)
    else:
        result["message"] = log.strip()[-200:]
    return result


for path in sorted(p for p in Path("/data").rglob("*") if p.suffix.lower() == ".dwg"):
    work = Path(tempfile.mkdtemp(dir="/tmp"))
    record = {"file": str(path.relative_to("/data")), "bytes": path.stat().st_size}
    with open(path, "rb") as handle:
        record["version"] = handle.read(6).decode("latin-1").rstrip("\x00")
    record["libredwg"] = inventory(path, work)
    record["acadrust"] = acadrust(path, work)
    record["opencadstudio"] = opencadstudio(path, work)
    record["dwg_rs"] = dwg_rs(path, work)
    print(json.dumps(record), flush=True)
    shutil.rmtree(work)
