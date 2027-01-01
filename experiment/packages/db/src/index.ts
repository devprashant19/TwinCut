import { Pool, type PoolClient, type QueryResultRow } from "pg";
import type { SqlExecutor } from "./migrate.js";

export * from "./migrate.js";
export * from "./journal.js";

function normalizePgResult<T>(res: { rows?: T[]; rowCount?: number | null } | Array<{ rows?: T[]; rowCount?: number | null }>): {
  rows: T[];
  rowCount: number;
} {
  const last = Array.isArray(res) ? res[res.length - 1] : res;
  const rows = (last?.rows ?? []) as T[];
  return { rows, rowCount: last?.rowCount ?? rows.length };
}

export class PgSqlExecutor implements SqlExecutor {
  constructor(private readonly pool: Pool) {}

  async query<T = unknown>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount: number }> {
    const res = await this.pool.query<T & QueryResultRow>(text, params as unknown[] | undefined);
    return normalizePgResult<T>(res);
  }

  async withTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const txExec: SqlExecutor = {
        async query<R = unknown>(
          text: string,
          params?: readonly unknown[],
        ) {
          const res = await client.query<R & QueryResultRow>(text, params as unknown[] | undefined);
          return normalizePgResult<R>(res);
        },
        withTransaction: async <U>(nested: (t: SqlExecutor) => Promise<U>) => nested(txExec),
      };
      const result = await fn(txExec);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}

export function createPgPool(connectionString: string): Pool {
  return new Pool({ connectionString, max: 10 });
}
