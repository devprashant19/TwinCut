FROM node:22.12.0-bookworm-slim@sha256:6b2e5e329f607d579332620f5d477276c216f0c8bf712e963d7f37502f8b5bb0 AS build
RUN corepack enable && corepack prepare pnpm@10.20.0 --activate
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY packages/telemetry packages/telemetry
COPY packages/domain packages/domain
COPY packages/db packages/db
COPY packages/virtax packages/virtax
COPY apps/runner apps/runner
COPY apps/cli apps/cli
COPY fixtures fixtures
RUN pnpm install --frozen-lockfile && pnpm --filter @twincut/cli... build

FROM node:22.12.0-bookworm-slim@sha256:6b2e5e329f607d579332620f5d477276c216f0c8bf712e963d7f37502f8b5bb0 AS runtime
RUN groupadd -r twincut && useradd -r -g twincut twincut
WORKDIR /app
COPY --from=build /app /app
USER twincut
CMD ["node", "apps/cli/dist/main.js", "--help"]
