# The CPU reconstruction runtime without PyTorch: Open3D fusion, hole filling, ONNX Runtime depth, GLB export.
#   docker build -f light.Dockerfile -t recon-lab:light .
FROM ghcr.io/astral-sh/uv@sha256:538e0b39736e7feae937a65983e49d2ab75e1559d35041f9878b7b7e51de91e4 AS uv

FROM python:3.12-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS deps
COPY --from=uv /uv /usr/local/bin/uv
COPY light.lock /tmp/light.lock
RUN UV_HTTP_TIMEOUT=300 uv pip install --no-cache --no-deps --require-hashes --target /deps -r /tmp/light.lock
# Open3D imports plotly as a side effect of `import open3d`, only to offer a notebook viewer.
RUN sed -i '/^from .draw_plotly import/d' /deps/open3d/visualization/__init__.py

FROM python:3.12-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgomp1 libidn2-0 libgl1 libx11-6 libegl1 libusb-1.0-0 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=deps /deps /opt/deps
RUN echo /opt/deps > /usr/local/lib/python3.12/site-packages/deps.pth \
 && python -c "import cv2, fast_simplification, onnxruntime, open3d, xatlas"
