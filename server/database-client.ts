export type DatabaseValue = string | number | boolean | null | Buffer | Date;

export interface DatabaseRunResult {
  changes: number;
}

export interface DatabaseStatement {
  get<T = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(...params: unknown[]): Promise<T[]>;
  run(...params: unknown[]): Promise<DatabaseRunResult>;
}

export interface DatabaseClient {
  prepare(sql: string): DatabaseStatement;
  transaction<T>(callback: () => T | Promise<T>): () => Promise<T>;
  exec?(sql: string): void;
  pragma?(pragma: string): unknown;
}

export function databaseValues(params: unknown[]): DatabaseValue[] {
  return params.map((value, index) => {
    if (value === null || typeof value === "string" || typeof value === "number"
      || typeof value === "boolean" || Buffer.isBuffer(value) || value instanceof Date) {
      return value;
    }
    throw new TypeError(`Unsupported database parameter at index ${index}.`);
  });
}
