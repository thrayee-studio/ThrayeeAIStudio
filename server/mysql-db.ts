import mysql from "mysql2/promise";
import type { Pool, PoolConnection } from "mysql2/promise";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import type {
  DatabaseClient,
  DatabaseRunResult,
  DatabaseStatement,
} from "./database-client.js";
import { databaseValues } from "./database-client.js";

type QueryExecutor = Pick<Pool, "execute"> | Pick<PoolConnection, "execute">;

export class MysqlDatabase implements DatabaseClient {
  private readonly transactionConnection = new AsyncLocalStorage<PoolConnection>();

  constructor(private readonly pool: Pool) {}

  prepare(sql: string): DatabaseStatement {
    const execute = async (params: unknown[]) => {
      const executor: QueryExecutor = this.transactionConnection.getStore() ?? this.pool;
      return executor.execute(sql, databaseValues(params));
    };

    return {
      get: async <T>(...params: unknown[]) => {
        const [rows] = await execute(params);
        if (!Array.isArray(rows)) throw new Error("Expected a row result from MySQL.");
        return rows[0] as T | undefined;
      },
      all: async <T>(...params: unknown[]) => {
        const [rows] = await execute(params);
        if (!Array.isArray(rows)) throw new Error("Expected a row result from MySQL.");
        return rows as T[];
      },
      run: async (...params: unknown[]): Promise<DatabaseRunResult> => {
        const [result] = await execute(params);
        if (typeof result !== "object" || result === null || !("affectedRows" in result)) {
          throw new Error("Expected a write result from MySQL.");
        }
        return { changes: Number(result.affectedRows) };
      },
    };
  }

  transaction<T>(callback: () => T | Promise<T>): () => Promise<T> {
    return async () => {
      const connection = await this.pool.getConnection();
      try {
        await connection.beginTransaction();
        const result = await this.transactionConnection.run(connection, callback);
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    };
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async check(): Promise<void> {
    await this.pool.query("SELECT 1");
  }
}

function splitStatements(sql: string): string[] {
  return sql.split(/;\s*(?:\r?\n|$)/)
    .map((statement) => statement.trim())
    .filter(Boolean);
}

export async function createMysqlDatabase(
  databaseUrl = process.env.DATABASE_URL?.trim(),
): Promise<MysqlDatabase> {
  if (!databaseUrl) throw new Error("DATABASE_URL is required when DATABASE_MODE=mysql.");
  if (!/^mysql:\/\//i.test(databaseUrl)) {
    throw new Error("DATABASE_URL must use the mysql:// scheme.");
  }

  const pool = mysql.createPool(databaseUrl);
  const database = new MysqlDatabase(pool);
  try {
    await database.check();
    const migrationConnection = await pool.getConnection();
    const migrationLock = "thrayee-ai-studio-schema-migrations";
    try {
      const [lockRows] = await migrationConnection.query(
        "SELECT GET_LOCK(?, 30) AS acquired",
        [migrationLock],
      );
      if (!Array.isArray(lockRows)
        || Number((lockRows[0] as { acquired?: number } | undefined)?.acquired) !== 1) {
        throw new Error("Could not acquire the MySQL schema migration lock.");
      }

      await migrationConnection.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INT NOT NULL PRIMARY KEY,
          filename VARCHAR(255) NOT NULL,
          applied_at VARCHAR(32) NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      const migrationsDirectory = resolve("migrations-mysql");
      const migrationFiles = (await readdir(migrationsDirectory))
        .filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
        .sort();
      for (const filename of migrationFiles) {
        const version = Number(filename.match(/^\d+/)?.[0]);
        if (!Number.isSafeInteger(version)) throw new Error(`Invalid migration filename: ${filename}`);
        const [appliedRows] = await migrationConnection.execute(
          "SELECT 1 AS applied FROM schema_migrations WHERE version = ?",
          [version],
        );
        if (!Array.isArray(appliedRows)) throw new Error("Expected migration rows from MySQL.");
        if (appliedRows.length > 0) continue;

        const migration = await readFile(join(migrationsDirectory, filename), "utf8");
        for (const statement of splitStatements(migration)) {
          await migrationConnection.query(statement);
        }
        await migrationConnection.execute(
          "INSERT INTO schema_migrations (version, filename, applied_at) VALUES (?, ?, ?)",
          [version, filename, new Date().toISOString()],
        );
      }
    } finally {
      try {
        await migrationConnection.query("SELECT RELEASE_LOCK(?)", [migrationLock]);
      } finally {
        migrationConnection.release();
      }
    }

    return database;
  } catch (error) {
    await database.close();
    throw error;
  }
}
