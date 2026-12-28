import { parseRuntimeConfig } from "@twincut/contracts";
import { createPgPool, PgSqlExecutor } from "@twincut/db";
import { StructuredLogger } from "@twincut/telemetry";
import { createApiServer } from "./server.js";

async function main(): Promise<void> {
  const cfg = parseRuntimeConfig(process.env, "api");
  const logger = new StructuredLogger("api");
  if (!cfg.DATABASE_URL) {
    throw new Error("DATABASE_URL is required to start the API server");
  }
  const pool = createPgPool(cfg.DATABASE_URL);
  const app = await createApiServer({
    config: cfg,
    db: new PgSqlExecutor(pool),
    logger,
  });

  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.HOST ?? "127.0.0.1";
  await app.listen({ port, host });
  logger.info("api_listening", { host, port, mode: cfg.TWINCUT_MODE });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
