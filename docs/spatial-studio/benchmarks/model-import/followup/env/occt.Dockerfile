# Open CASCADE 7.8.1 (Debian trixie) with the benchmark converter. Research only.
FROM debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
      g++ rapidjson-dev \
      libocct-foundation-dev=7.8.1+dfsg1-3 libocct-modeling-data-dev=7.8.1+dfsg1-3 \
      libocct-modeling-algorithms-dev=7.8.1+dfsg1-3 libocct-ocaf-dev=7.8.1+dfsg1-3 \
      libocct-data-exchange-dev=7.8.1+dfsg1-3 libocct-visualization-dev=7.8.1+dfsg1-3
COPY occt_convert.cpp /src/occt_convert.cpp
RUN g++ -O2 -std=c++17 -I/usr/include/opencascade /src/occt_convert.cpp -o /usr/local/bin/occt_convert \
      -lTKDESTEP -lTKDEGLTF -lTKRWMesh -lTKDESTL -lTKXCAF -lTKLCAF -lTKCAF -lTKCDF -lTKBinXCAF -lTKBinL \
      -lTKXSBase -lTKFillet -lTKBool -lTKBO -lTKPrim -lTKMesh -lTKShHealing -lTKTopAlgo -lTKGeomAlgo \
      -lTKBRep -lTKGeomBase -lTKG3d -lTKG2d -lTKMath -lTKernel

FROM debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN apt-get update && apt-get install -y --no-install-recommends python3-minimal \
      libocct-foundation-7.8=7.8.1+dfsg1-3 libocct-modeling-data-7.8=7.8.1+dfsg1-3 \
      libocct-modeling-algorithms-7.8=7.8.1+dfsg1-3 libocct-ocaf-7.8=7.8.1+dfsg1-3 \
      libocct-data-exchange-7.8=7.8.1+dfsg1-3 libocct-visualization-7.8=7.8.1+dfsg1-3 \
      && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/occt_convert /usr/local/bin/occt_convert
