FROM node:22.12.0-bookworm-slim@sha256:6b2e5e329f607d579332620f5d477276c216f0c8bf712e963d7f37502f8b5bb0 AS build
RUN corepack enable && corepack prepare pnpm@10.20.0 --activate
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY packages/telemetry packages/telemetry
COPY packages/db packages/db
COPY apps/api apps/api
RUN pnpm install --frozen-lockfile && pnpm --filter @twincut/api... build

FROM node:22.12.0-bookworm-slim@sha256:6b2e5e329f607d579332620f5d477276c216f0c8bf712e963d7f37502f8b5bb0 AS runtime
RUN groupadd -r twincut && useradd -r -g twincut twincut
WORKDIR /app
COPY --from=build /app /app
USER twincut
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=6 CMD node -e "fetch('http://127.0.0.1:8080/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/api/dist/main.js"]
