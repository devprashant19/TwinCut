FROM node:22.12.0-bookworm-slim@sha256:35531c52ce27b6575d69755c73e65d4468dba93a25644eed56dc12879cae9213 AS build
RUN npm install -g pnpm@10.20.0
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY packages/telemetry packages/telemetry
COPY packages/domain packages/domain
COPY packages/db packages/db
COPY packages/virtax packages/virtax
COPY packages/keeper packages/keeper
COPY apps/runner apps/runner
COPY apps/cli apps/cli
COPY fixtures fixtures
RUN pnpm install --frozen-lockfile && pnpm --filter @twincut/cli... build && pnpm --config.confirmModulesPurge=false prune --prod

FROM node:22.12.0-bookworm-slim@sha256:35531c52ce27b6575d69755c73e65d4468dba93a25644eed56dc12879cae9213 AS runtime
RUN groupadd -r twincut && useradd -r -g twincut twincut
WORKDIR /app
COPY --from=build /app /app
USER twincut
ENV NODE_ENV=production
EXPOSE 8082
CMD ["node", "apps/cli/dist/main.js", "--help"]
