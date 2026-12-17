# CPU images for the Python benchmark steps. Base images are pinned by digest and packages by hash (see lock.sh).
#   docker build --target geometry -t recon-lab:base .
#   docker build --target models   -t recon-lab:models .
# The PyTorch-free runtime image is light.Dockerfile.
FROM ghcr.io/astral-sh/uv@sha256:538e0b39736e7feae937a65983e49d2ab75e1559d35041f9878b7b7e51de91e4 AS uv

FROM python:3.12-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS geometry
COPY --from=uv /uv /usr/local/bin/uv
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 libgomp1 libidn2-0 libx11-6 libusb-1.0-0 libegl1 \
 && rm -rf /var/lib/apt/lists/*
ENV UV_LINK_MODE=copy UV_HTTP_TIMEOUT=300
COPY geometry.lock /tmp/
# Open3D imports plotly as a side effect of `import open3d`, only to offer a notebook viewer.
RUN --mount=type=cache,target=/root/.cache/uv uv pip install --system --no-deps --require-hashes -r /tmp/geometry.lock \
 && sed -i '/^from .draw_plotly import/d' /usr/local/lib/python3.12/site-packages/open3d/visualization/__init__.py \
 && python -c "import cv2, fast_simplification, open3d, pycolmap, scipy, trimesh, xatlas"

FROM geometry AS models
COPY models.lock /tmp/
# DA3 imports moviepy only to export videos; an empty module stands in for it.
RUN --mount=type=cache,target=/root/.cache/uv uv pip install --system --no-deps --require-hashes --index-strategy unsafe-best-match \
      --extra-index-url https://download.pytorch.org/whl/cpu -r /tmp/models.lock \
 && d=/usr/local/lib/python3.12/site-packages/moviepy && mkdir -p $d && touch $d/__init__.py $d/editor.py
