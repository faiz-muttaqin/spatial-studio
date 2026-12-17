# CPU-only images for the Python engines. No GPU packages.
#   docker build --target geometry -t recon-lab:base .
#   docker build --target models   -t recon-lab:models .
FROM python:3.12-slim-trixie AS geometry
COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 libgomp1 libx11-6 libusb-1.0-0 libegl1 g++ && rm -rf /var/lib/apt/lists/*
ENV UV_LINK_MODE=copy UV_HTTP_TIMEOUT=300
RUN --mount=type=cache,target=/root/.cache/uv uv pip install --system torch torchvision --index-url https://download.pytorch.org/whl/cpu
COPY requirements-geometry.txt /tmp/
RUN --mount=type=cache,target=/root/.cache/uv uv pip install --system -r /tmp/requirements-geometry.txt
# Open3D 0.20 links libidn2 without bundling it.
RUN apt-get update && apt-get install -y --no-install-recommends libidn2-0 && rm -rf /var/lib/apt/lists/*

FROM geometry AS models
COPY requirements-models.txt /tmp/
# uniception declares a viewer, audio and metrics stack that inference never imports, so it goes in without
# its dependencies. DA3 imports moviepy only to export videos; an empty module stands in for it.
RUN --mount=type=cache,target=/root/.cache/uv uv pip install --system -r /tmp/requirements-models.txt \
 && uv pip install --system --no-deps uniception==0.1.7 evo \
 && d=$(python -c "import site;print(site.getsitepackages()[0])")/moviepy && mkdir -p $d && touch $d/__init__.py $d/editor.py
