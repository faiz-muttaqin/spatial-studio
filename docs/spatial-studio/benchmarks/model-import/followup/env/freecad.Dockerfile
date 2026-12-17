# FreeCAD 1.0.0 headless (Debian trixie) for STEP tessellation. Research only.
FROM debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN apt-get update && apt-get install -y --no-install-recommends freecad=1.0.0+dfsg-8+deb13u3 && rm -rf /var/lib/apt/lists/*
