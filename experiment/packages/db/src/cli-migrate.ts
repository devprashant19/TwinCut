import { createPgPool, PgSqlExecutor, runMigrations } from "./index.js";

async function main(): Promise<number> {
  const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) {
    console.error("MIGRATION_DATABASE_URL or DATABASE_URL is required");
    return 2;
  }
  const pool = createPgPool(url);
  try {
    const applied = await runMigrations(new PgSqlExecutor(pool));
    console.log(JSON.stringify({ ok: true, applied }));
    return 0;
  } finally {
    await pool.end();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
