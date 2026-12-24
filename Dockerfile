FROM node:24-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && npm install -g pnpm@11.5.1
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build && pnpm prune --prod

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 TRUST_PROXY=1
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/engine/src ./engine/src
COPY --from=build --chown=node:node /app/server/src ./server/src
COPY --from=build --chown=node:node /app/web/dist ./web/dist
RUN mkdir -p server/data && chown node:node server/data
USER node
CMD ["node", "server/src/main.ts"]
