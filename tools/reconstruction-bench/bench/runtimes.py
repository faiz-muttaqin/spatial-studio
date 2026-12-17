"""Export PromptDA small to ONNX and compare runtimes on the same frames, size and thread count.

usage: runtimes.py SCENE WEIGHTS OUT_DIR {export|torch|torch-bf16|ort|ort-int8|openvino|openvino-int8} [--frames N] [--threads N]
Each runtime runs in its own process so peak memory is its own. Writes <frame>.npy like the other engines.
"""
import argparse
import json
import sys
import time
from pathlib import Path

import cv2
import numpy as np

import provenance
from scene import Scene

a = argparse.ArgumentParser()
a.add_argument("scene")
a.add_argument("weights")
a.add_argument("out", type=Path)
a.add_argument("runtime")
a.add_argument("--frames", type=int, default=8)
a.add_argument("--threads", type=int, default=1)
o = a.parse_args()
W, H, PW, PH = 504, 378, 256, 192
f32, int8 = o.out / "promptda.onnx", o.out / "promptda-int8.onnx"
provenance.declare(o.out, "inferred", "rgb", engine=f"promptda-small/{o.runtime}")


def torch_model():
    import torch

    sys.path.insert(0, "/lab/refs/PromptDA")
    from promptda.promptda import PromptDA

    torch.set_num_threads(o.threads)
    return torch, PromptDA(encoder="vits", ckpt_path=f"{o.weights}/model.ckpt").eval()


if o.runtime == "export":
    torch, m = torch_model()

    class Core(torch.nn.Module):
        """Image and prompt already scaled to 0-1: torch.quantile has no ONNX operator, so scaling stays outside."""

        def __init__(self):
            super().__init__()
            self.net = m

        def forward(self, x, p):
            m = self.net
            feats = m.pretrained.get_intermediate_layers((x - m._mean) / m._std, m.model_config["layer_idxs"], return_class_token=True)
            return m.depth_head(feats, H // 14, W // 14, p)

    torch.onnx.export(Core().eval(), (torch.rand(1, 3, H, W), torch.rand(1, 1, PH, PW)), str(f32), input_names=["image", "prompt"],
                      output_names=["depth"], opset_version=17, dynamo=False)
    from onnxruntime.quantization import QuantType, quantize_dynamic

    quantize_dynamic(str(f32), str(int8), weight_type=QuantType.QInt8, op_types_to_quantize=["MatMul"])
    print(json.dumps(dict(f32_mb=round(f32.stat().st_size / 1e6, 1), int8_mb=round(int8.stat().st_size / 1e6, 1))))
    sys.exit()

t0 = time.time()
path = str(int8 if "int8" in o.runtime else f32)
if o.runtime.startswith("torch"):
    torch, m = torch_model()

    def run(x, p):
        with torch.inference_mode(), torch.autocast("cpu", torch.bfloat16, "bf16" in o.runtime):
            feats = m.pretrained.get_intermediate_layers((torch.from_numpy(x) - m._mean) / m._std, m.model_config["layer_idxs"], return_class_token=True)
            return m.depth_head(feats, H // 14, W // 14, torch.from_numpy(p)).float().numpy()
elif o.runtime.startswith("ort"):
    import onnxruntime as ort

    opt = ort.SessionOptions()
    opt.intra_op_num_threads = o.threads
    s = ort.InferenceSession(path, opt, providers=["CPUExecutionProvider"])
    run = lambda x, p: s.run(None, {"image": x, "prompt": p})[0]  # noqa: E731
else:
    import openvino as ov

    c = ov.Core().compile_model(path, "CPU", {"INFERENCE_NUM_THREADS": o.threads, "PERFORMANCE_HINT": "LATENCY"})
    run = lambda x, p: c([x, p])[0]  # noqa: E731
load = time.time() - t0
from models import fill, sensor_on_rgb  # noqa: E402

scene, took = Scene(o.scene).subset(o.frames), []
for f in scene.frames:
    x = cv2.resize(scene.rgb(f), (W, H), interpolation=cv2.INTER_AREA).astype(np.float32).transpose(2, 0, 1)[None] / 255
    p = fill(sensor_on_rgb(scene, f, (PW, PH), 0)[0])
    lo, hi = p.min(), p.max()
    t = time.process_time()
    d = run(x, ((p - lo) / (hi - lo)).astype(np.float32)[None, None])
    took.append(time.process_time() - t)
    np.save(o.out / f"{f['id']}.npy", np.squeeze(d).astype(np.float32) * (hi - lo) + lo)
print(json.dumps(dict(load_s=round(load, 2), frames=len(took), cpu_s_per_frame=round(float(np.median(took[1:])), 3))))
