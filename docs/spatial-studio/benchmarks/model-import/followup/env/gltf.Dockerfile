# glTF optimisation and validation tools for the follow-up benchmark. Research only.
FROM node@sha256:8aab0e10f343ab58893adc2250a47ec2bd1d3bf0d255e2d971a3045abbaea4e1
WORKDIR /tools
COPY gltf/package.json gltf/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
ENV PATH=/tools/node_modules/.bin:$PATH
