# Headless Chromium + three.js 0.187 (the editor's version) for load tests and comparison renders.
# Software rendering only (SwiftShader): timings are not GPU or device performance.
FROM node@sha256:8aab0e10f343ab58893adc2250a47ec2bd1d3bf0d255e2d971a3045abbaea4e1
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /tools
COPY browser/package.json browser/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
