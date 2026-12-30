FROM node:22.12.0-bookworm-slim@sha256:35531c52ce27b6575d69755c73e65d4468dba93a25644eed56dc12879cae9213 AS build
RUN corepack enable && corepack prepare pnpm@10.20.0 --activate
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY apps/web apps/web
RUN pnpm install --frozen-lockfile && pnpm --filter @twincut/web... build

FROM node:22.12.0-bookworm-slim@sha256:35531c52ce27b6575d69755c73e65d4468dba93a25644eed56dc12879cae9213 AS runtime
RUN groupadd -r twincut && useradd -r -g twincut twincut
WORKDIR /app
COPY --from=build /app /app
USER twincut
EXPOSE 3000
CMD ["pnpm", "--filter", "@twincut/web", "start"]
