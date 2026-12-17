# Assimp 5.4.3 command-line tool (Debian trixie). Research only.
FROM debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN apt-get update && apt-get install -y --no-install-recommends assimp-utils=5.4.3+ds-2 && rm -rf /var/lib/apt/lists/*
