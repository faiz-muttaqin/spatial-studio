"""Top-down view of fused meshes against the real walls of synthetic box rooms.

usage: plan_view.py OUT.png SCENE MESH "TITLE" [SCENE MESH "TITLE" ...]
"""
import sys

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
import open3d as o3d  # noqa: E402
from matplotlib.lines import Line2D  # noqa: E402

from scene import Scene  # noqa: E402

INSIDE, OUTSIDE, INK, MUTED = "#257de0", "#f47230", "#191919", "#666666"
out, rest = sys.argv[1], sys.argv[2:]
panels = [rest[i : i + 3] for i in range(0, len(rest), 3)]
fig, axes = plt.subplots(1, len(panels), figsize=(4.3 * len(panels), 4.7), dpi=110, sharey=True)
for ax, (scene, mesh, title) in zip(np.atleast_1d(axes), panels):
    s = Scene(scene)
    outline = np.array(s.meta["outline"] + s.meta["outline"][:1])
    v = np.asarray(o3d.io.read_triangle_mesh(mesh).vertices)
    v = v[v[:, 1] < s.meta["dims"]["height"] - 0.15]  # without the ceiling
    xz = v[:, [0, 2]]
    outside = ((xz < outline.min(0) - 0.15) | (xz > outline.max(0) + 0.15)).any(1)
    floor = v[:, 1] < 0.15
    for keep, color, alpha in ((~outside & floor, INSIDE, 0.06), (~outside & ~floor, INSIDE, 0.5), (outside, OUTSIDE, 0.35)):
        ax.scatter(*xz[keep].T, s=1.2, c=color, alpha=alpha, linewidths=0, rasterized=True)
    ax.plot(*outline.T, color=INK, linewidth=0.9)
    opts = s.meta.get("options", {})
    if opts.get("glass") == "True":
        ax.plot(*outline[1:3].T, color="white", linewidth=1.6)
        ax.plot(*outline[1:3].T, color=INK, linewidth=0.9, linestyle=(0, (4, 3)))
        ax.text(5.35, 4.35, "glass wall", color=INK, fontsize=8)
    if opts.get("mirror") == "True":
        ax.plot([1.2, 2.6], [0.01, 0.01], color=INK, linewidth=2.6, solid_capstyle="butt")
        ax.text(2.75, -0.2, "mirror", color=INK, fontsize=8)
    ax.set_title(f"{title}\n{100 * outside.mean():.0f}% of the surface is outside the walls", fontsize=9.5, color=INK, loc="left")
    ax.set(xlim=(-0.9, 8.4), ylim=(4.8, -4.3), aspect="equal", xlabel="m")
    ax.tick_params(labelsize=7.5, colors=MUTED, length=2)
    ax.xaxis.label.set_color(MUTED)
    for spine in ax.spines.values():
        spine.set_color("#e7e7e7")
dot = dict(marker="o", linestyle="", markersize=6, markeredgewidth=0)
fig.legend(handles=[Line2D([], [], color=INSIDE, label="Reconstructed inside the room", **dot),
                    Line2D([], [], color=OUTSIDE, label="Reconstructed outside the room", **dot),
                    Line2D([], [], color=INK, linewidth=0.9, label="Real walls")],
           loc="lower center", ncol=3, frameon=False, fontsize=8.5, labelcolor=MUTED)
fig.suptitle("Fused phone-like depth from above, synthetic 5.2 × 3.8 m room", x=0.01, ha="left", fontsize=11, color=INK)
fig.subplots_adjust(left=0.035, right=0.995, top=0.83, bottom=0.17, wspace=0.06)
fig.savefig(out, facecolor="white")
