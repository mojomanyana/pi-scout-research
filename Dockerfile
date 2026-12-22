FROM node:24.19.0-bookworm-slim@sha256:a9f5f7c91a432850b2a8a7797adf5eadb6c733ceed61167806cee7ea7fbc29df
WORKDIR /opt/scout
COPY worker/runtime/package.json worker/runtime/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY --chmod=0444 lib/supplied-passages.mjs lib/catalog.mjs lib/brief.mjs lib/brief-validation.mjs lib/brief-reference.mjs lib/public-url.mjs lib/worker-protocol.mjs lib/worker-failure.mjs lib/worker-usage.mjs ./lib/
COPY --chmod=0444 research/SKILL.md ./research/SKILL.md
COPY --chmod=0444 worker/bridge.mjs worker/index.mjs worker/research.mjs worker/session.mjs ./worker/
ENV HOME=/workspace
USER 1000:1000
WORKDIR /workspace
ENTRYPOINT ["node", "/opt/scout/worker/index.mjs"]
CMD []
