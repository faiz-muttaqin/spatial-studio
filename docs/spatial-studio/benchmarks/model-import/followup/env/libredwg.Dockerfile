# Native LibreDWG (GPL-3.0-or-later) at the commit used by the first benchmark. Research only.
# Build context: a clean export of https://github.com/LibreDWG/libredwg at bb17971e1952e9defc923abb54803447d0555d1f
FROM debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS build
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev make cmake python3
COPY . /src
RUN --network=none cmake -S /src -B /build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DBUILD_TESTING=OFF -DDISABLE_WERROR=ON -DLIBREDWG_DISABLE_JSON=ON \
 && cmake --build /build -j3 --target dwgread dwg2dxf

FROM debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN apt-get update && apt-get install -y --no-install-recommends python3-minimal && rm -rf /var/lib/apt/lists/*
COPY --from=build /build/dwgread /build/dwg2dxf /usr/local/bin/
