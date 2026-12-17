"""Learned depth and geometry engines. Writes <frame id>.npy (float32 metres on the model grid, same
field of view as the RGB frame) and, for engines that estimate cameras, poses.json.

usage: models.py ENGINE SCENE OUT [--weights DIR] [--frames N] [--size PX] [--inputs rgb,k,pose,depth,conf]
                 [--conf C] [--prompt DIR] [--dtype f32|bf16] [--chunk N]
engines: promptda, lingbot, da3, da3metric, mapanything
"""
import argparse
import json
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import torch

import provenance
from scene import Scene, resample

REFS = Path("/lab/refs")
if not hasattr(torch.jit, "script"):  # removed from recent PyTorch; DA3 uses it only to speed up a helper
    torch.jit.script = lambda f: f


def sensor_on_rgb(s, f, wh, conf):
    """Sensor depth warped to the RGB camera at size wh; 0 stays missing."""
    k = [f["k"][0] * wh[0] / f["wh"][0], f["k"][1] * wh[1] / f["wh"][1],
         (f["k"][2] + .5) * wh[0] / f["wh"][0] - .5, (f["k"][3] + .5) * wh[1] / f["wh"][1] - .5]
    return resample(s.depth(f, min_conf=conf, max_depth=8.0), f["depth_k"], k, wh), k


def fill(d):
    """PromptDA normalises by the prompt's min and max and expects no holes: nearest valid value."""
    hole = (d <= 0).astype(np.uint8)
    if hole.all():
        return None
    _, lab = cv2.distanceTransformWithLabels(hole, cv2.DIST_L2, 3, labelType=cv2.DIST_LABEL_PIXEL)
    values = np.zeros(lab.max() + 1, np.float32)
    values[lab[hole == 0]] = d[hole == 0]
    return values[lab]


def size_for(f, px, patch=14):
    r = px / max(f["wh"])
    return tuple(max(patch, round(x * r / patch) * patch) for x in f["wh"])


def tensor(img):
    return torch.from_numpy(img.astype(np.float32) / 255).permute(2, 0, 1)[None]


def promptda(s, o):
    sys.path.insert(0, str(REFS / "PromptDA"))
    from promptda.promptda import PromptDA

    m = PromptDA(encoder="vits", ckpt_path=f"{o.weights}/model.ckpt").eval()
    yield None
    for f in s.frames:
        wh = size_for(f, o.size)
        low = (256, round(256 * f["wh"][1] / f["wh"][0]))
        if o.prompt:  # depth from an earlier stage, on the RGB field of view
            prompt = fill(cv2.resize(np.load(o.prompt / f"{f['id']}.npy"), low, interpolation=cv2.INTER_NEAREST))
        else:
            prompt = fill(sensor_on_rgb(s, f, low, o.conf)[0])
        if prompt is None:
            yield f, None
            continue
        with torch.autocast("cpu", torch.bfloat16, o.dtype == "bf16"):
            d = m.predict(tensor(cv2.resize(s.rgb(f), wh, interpolation=cv2.INTER_AREA)), torch.from_numpy(prompt)[None, None])
        yield f, d[0, 0].float().numpy()


def lingbot(s, o):
    sys.path.insert(0, str(REFS / "lingbot-depth"))
    from mdm.model.dinov2_rgbd.layers import block
    from mdm.model.v2 import MDMModel

    # Upstream batches the list through an xFormers (CUDA) block-diagonal mask, which is the same as
    # attending within each element on its own.
    plain = block.Block.forward
    block.NestedTensorBlock.forward = lambda self, x: [plain(self, e) for e in x] if isinstance(x, list) else plain(self, x)
    m = MDMModel.from_pretrained(f"{o.weights}/model.pt").eval()
    yield None
    for f in s.frames:
        wh = size_for(f, o.size)
        d, k = sensor_on_rgb(s, f, wh, o.conf)
        kn = torch.tensor([[[k[0] / wh[0], 0, k[2] / wh[0]], [0, k[1] / wh[1], k[3] / wh[1]], [0, 0, 1]]], dtype=torch.float32)
        r = m.infer(tensor(cv2.resize(s.rgb(f), wh, interpolation=cv2.INTER_AREA)), depth_in=torch.from_numpy(d)[None],
                    intrinsics=kn, use_fp16=o.dtype == "bf16", resolution_level=o.level)
        yield f, np.nan_to_num(r["depth"].squeeze().float().numpy(), posinf=0, neginf=0)


def da3(s, o, metric=False):
    sys.path.insert(0, str(REFS / "Depth-Anything-3/src"))
    from depth_anything_3.api import DepthAnything3

    m = DepthAnything3.from_pretrained(o.weights).eval()
    yield None
    n = 1 if metric else o.chunk or len(s.frames)
    for i in range(0, len(s.frames), n):
        part = s.frames[i : i + n]
        kw = {}
        if "pose" in o.inputs and not metric:
            kw["extrinsics"] = np.stack([np.linalg.inv(np.array(f["pose"])) for f in part]).astype(np.float32)
        if "k" in o.inputs and not metric:
            kw["intrinsics"] = np.stack([[[f["k"][0], 0, f["k"][2]], [0, f["k"][1], f["k"][3]], [0, 0, 1]] for f in part]).astype(np.float32)
        p = m.inference([s.rgb(f) for f in part], process_res=o.size, **kw)
        for j, f in enumerate(part):
            d = np.asarray(p.depth[j], np.float32)
            if metric:  # documented conversion: metres = focal (pixels at network size) * raw / 300
                d = d * (f["k"][0] * d.shape[1] / f["wh"][0] + f["k"][1] * d.shape[0] / f["wh"][1]) / 2 / 300.0
            elif p.conf is not None:
                c = np.asarray(p.conf[j])
                d = np.where(c < np.percentile(c, 10), 0, d)
            ext = None if metric or p.extrinsics is None else np.asarray(p.extrinsics[j])
            yield f, d, ext


def da3metric(s, o):
    yield from da3(s, o, metric=True)


def mapanything(s, o):
    sys.path.insert(0, str(REFS / "map-anything"))
    from mapanything.models import MapAnything

    m = MapAnything.from_pretrained(o.weights).eval()
    yield None
    n = o.chunk or len(s.frames)
    mean, std = torch.tensor([.485, .456, .406])[None, :, None, None], torch.tensor([.229, .224, .225])[None, :, None, None]
    for i in range(0, len(s.frames), n):
        views, part = [], s.frames[i : i + n]
        for f in part:
            wh = size_for(f, o.size)
            d, k = sensor_on_rgb(s, f, wh, o.conf if "conf" in o.inputs else 0)
            v = dict(img=(tensor(cv2.resize(s.rgb(f), wh, interpolation=cv2.INTER_AREA)) - mean) / std, data_norm_type=["dinov2"])
            if "k" in o.inputs:
                v["intrinsics"] = torch.tensor([[[k[0], 0, k[2]], [0, k[1], k[3]], [0, 0, 1]]], dtype=torch.float32)
            if "depth" in o.inputs:
                v["depth_z"] = torch.from_numpy(d)[None]  # the docstring says (B, H, W, 1); the code wants (B, H, W)
            if "pose" in o.inputs:
                v["camera_poses"] = torch.tensor([f["pose"]], dtype=torch.float32)
            views.append(v)
        out = m.infer(views, memory_efficient_inference=True, minibatch_size=1, use_amp=o.dtype == "bf16", amp_dtype="bf16",
                      apply_mask=False, mask_edges=False)  # the default masks left 2-8 % of the pixels here
        for f, r in zip(part, out):
            d = r["depth_z"][0, ..., 0].float().numpy()
            yield f, d, np.linalg.inv(r["camera_poses"][0].float().numpy())


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("engine")
    a.add_argument("scene")
    a.add_argument("out", type=Path)
    a.add_argument("--weights")
    a.add_argument("--frames", type=int, default=0)
    a.add_argument("--size", type=int, default=504)
    a.add_argument("--inputs", type=lambda x: x.split(","), default=["rgb"])
    a.add_argument("--conf", type=int, default=0)
    a.add_argument("--prompt", type=Path, help="promptda only: use this depth folder instead of the sensor")
    a.add_argument("--dtype", default="f32")
    a.add_argument("--chunk", type=int, default=0)
    a.add_argument("--level", type=int, default=5)
    a.add_argument("--threads", type=int, default=3)
    o = a.parse_args()
    torch.set_num_threads(o.threads)
    provenance.declare(o.out, "inferred", "rgb", engine=o.engine)
    s = Scene(o.scene).subset(o.frames)
    poses, missing = {}, 0
    with torch.inference_mode():
        t0 = time.time()
        run = globals()[o.engine](s, o)
        next(run)
        t1 = time.time()
        stamps = []
        for item in run:
            stamps.append(time.time())
            if item[1] is None:
                missing += 1
                continue
            np.save(o.out / f"{item[0]['id']}.npy", item[1].astype(np.float32))
            if len(item) > 2 and item[2] is not None:
                w2c = np.eye(4)
                w2c[:3] = np.asarray(item[2])[:3, :4]
                poses[item[0]["id"]] = np.linalg.inv(w2c).tolist()
    if poses:
        (o.out / "poses.json").write_text(json.dumps(poses))
    steps = np.diff([t1] + stamps)
    print(json.dumps(dict(load_s=round(t1 - t0, 2), infer_s=round(stamps[-1] - t1, 2), frames=len(stamps), missing=missing,
                          first_frame_s=round(float(steps[0]), 2), warm_frame_s=round(float(np.median(steps[1:])) if len(steps) > 1 else float(steps[0]), 2))))
