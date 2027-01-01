FROM node:22.12.0-bookworm-slim@sha256:35531c52ce27b6575d69755c73e65d4468dba93a25644eed56dc12879cae9213 AS build
RUN npm install -g pnpm@10.20.0
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY experiment/packages/contracts experiment/packages/contracts
COPY experiment/packages/telemetry experiment/packages/telemetry
COPY experiment/packages/domain experiment/packages/domain
COPY experiment/packages/db experiment/packages/db
COPY experiment/packages/virtax experiment/packages/virtax
COPY packages/keeper/package.json packages/keeper/package.json
COPY experiment/apps/runner experiment/apps/runner
COPY experiment/apps/cli experiment/apps/cli
COPY experiment/fixtures experiment/fixtures
RUN pnpm install --frozen-lockfile && pnpm --filter @twincut/experiment-cli... build && pnpm install --prod --offline --frozen-lockfile --config.confirmModulesPurge=false

FROM node:22.12.0-bookworm-slim@sha256:35531c52ce27b6575d69755c73e65d4468dba93a25644eed56dc12879cae9213 AS runtime
RUN groupadd -r twincut && useradd -r -g twincut twincut
WORKDIR /app
COPY --from=build /app /app
USER twincut
ENV NODE_ENV=production
EXPOSE 8082
CMD ["node", "experiment/apps/cli/dist/main.js", "--help"]
