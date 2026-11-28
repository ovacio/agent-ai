FROM node:24-alpine AS builder
COPY --from=oven/bun:1.4.5-alpine /usr/local/bin/bun /usr/local/bin/bun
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

FROM node:24-alpine
RUN apk add --no-cache python3 && mkdir /workspace
WORKDIR /opt/mcp
COPY --from=production-deps /production/node_modules ./node_modules
COPY --from=builder /opt/mcp/package.json ./package.json
COPY --from=builder /opt/mcp/dist ./dist
WORKDIR /workspace
USER 10001:10001
ENTRYPOINT ["node", "--max-old-space-size=64", "/opt/mcp/dist/index.js", "stdio"]
