FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS bun
FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS builder
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /opt/mcp
ENV BUN_CONFIG_MAX_HTTP_REQUESTS=4
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY index.ts version.ts tsconfig.sandbox.json ./
COPY server ./server
COPY tools ./tools
COPY prompts ./prompts
COPY resources ./resources
COPY transports ./transports
COPY docs ./docs
RUN node node_modules/typescript/bin/tsc -p tsconfig.sandbox.json && cp -r docs dist/docs

FROM builder AS production-deps
WORKDIR /production
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts --production

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
RUN apt-get update && apt-get install --no-install-recommends -y python3 && mkdir /workspace
WORKDIR /opt/mcp
COPY --from=production-deps /production/node_modules ./node_modules
COPY --from=builder /opt/mcp/package.json ./package.json
COPY --from=builder /opt/mcp/dist ./dist
WORKDIR /workspace
USER 10001:10001
ENTRYPOINT ["node", "--max-old-space-size=64", "/opt/mcp/dist/index.js", "stdio"]
