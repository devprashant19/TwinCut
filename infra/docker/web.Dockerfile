FROM node:22.12.0-bookworm-slim@sha256:35531c52ce27b6575d69755c73e65d4468dba93a25644eed56dc12879cae9213 AS build
RUN npm install -g pnpm@10.20.0
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY packages/keeper/package.json packages/keeper/package.json
COPY apps/web apps/web
COPY evidence/live evidence/live
COPY docs/twincut-film.mp4 docs/twincut-film.mp4
RUN pnpm install --frozen-lockfile && pnpm --filter @twincut/web... build && pnpm --config.confirmModulesPurge=false prune --prod

FROM node:22.12.0-bookworm-slim@sha256:35531c52ce27b6575d69755c73e65d4468dba93a25644eed56dc12879cae9213 AS runtime
RUN groupadd -r twincut && useradd -r -g twincut twincut
WORKDIR /app
COPY --from=build /app /app
USER twincut
ENV NODE_ENV=production
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --retries=6 CMD node -e "fetch('http://127.0.0.1:3000/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/web/node_modules/next/dist/bin/next", "start", "-p", "3000"]
