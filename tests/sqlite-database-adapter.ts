import type BetterSqlite3 from "better-sqlite3";
import { databaseValues, type DatabaseClient } from "../server/database-client.js";

function sqliteSql(sql: string): string {
  return sql
    .replace(
      "JSON_UNQUOTE(JSON_EXTRACT(a.details_json, '$.projectId'))",
      "json_extract(a.details_json, '$.projectId')",
    )
    .replace(/^\s*INSERT IGNORE INTO/i, "INSERT OR IGNORE INTO")
    .replace(
      /ON DUPLICATE KEY UPDATE\s+logo_storage_key = VALUES\(logo_storage_key\),\s*logo_mime_type = VALUES\(logo_mime_type\),\s*updated_at = VALUES\(updated_at\)/i,
      "ON CONFLICT(owner_id) DO UPDATE SET logo_storage_key = excluded.logo_storage_key, logo_mime_type = excluded.logo_mime_type, updated_at = excluded.updated_at",
    );
}

export function adaptSqliteDatabase(database: BetterSqlite3.Database): DatabaseClient {
  return {
    prepare(sql) {
      const statement = database.prepare(sqliteSql(sql));
      return {
        async get<T = Record<string, unknown>>(...params: unknown[]) {
          return statement.get(...databaseValues(params)) as T | undefined;
        },
        async all<T = Record<string, unknown>>(...params: unknown[]) {
          return statement.all(...databaseValues(params)) as T[];
        },
        async run(...params: unknown[]) {
          const result = statement.run(...databaseValues(params));
          return { changes: result.changes };
        },
      };
    },
    transaction(callback) {
      return async () => {
        database.exec("BEGIN IMMEDIATE");
        try {
          const result = await callback();
          database.exec("COMMIT");
          return result;
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      };
    },
    exec(sql) {
      database.exec(sql);
    },
    pragma(pragma) {
      return database.pragma(pragma);
    },
  };
}
