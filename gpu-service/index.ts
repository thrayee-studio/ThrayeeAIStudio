import "dotenv/config";
import { isAbsolute } from "node:path";
import { createGpuServiceApp } from "./app.js";
import { createRunpodProviderFromEnv } from "./runpod.js";
import { createMysqlDatabase } from "../server/mysql-db.js";

function readPositiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number.`);
  return value;
}

const port = readPositiveInteger("GPU_SERVICE_PORT", 8080);
const host = process.env.GPU_SERVICE_HOST?.trim() || "0.0.0.0";
const token = process.env.GPU_SERVICE_TOKEN?.trim() ?? "";
const storagePath = process.env.GPU_STORAGE_PATH ?? "./gpu-storage";
const production = process.env.NODE_ENV === "production";

if (token.length < 32) throw new Error("GPU_SERVICE_TOKEN must contain at least 32 characters.");
if (production && (!process.env.DATABASE_URL || !process.env.GPU_STORAGE_PATH || !isAbsolute(storagePath))) {
  throw new Error("Production GPU service requires DATABASE_URL and an absolute GPU_STORAGE_PATH.");
}

async function startGpuService(): Promise<void> {
  const database = await createMysqlDatabase();
  const app = await createGpuServiceApp({
    database,
    storagePath,
    token,
    provider: createRunpodProviderFromEnv(),
    maxConcurrentJobs: readPositiveInteger("GPU_MAX_CONCURRENT_JOBS", 1),
    retryLimit: readPositiveInteger("GPU_RETRY_LIMIT", 3),
  });

  const server = app.listen(port, host, () => {
    console.info(`Thrayee GPU service listening at http://${host}:${port}`);
  });

  const shutdown = () => {
    server.close((error) => {
      void database.close().catch((closeError: unknown) => {
        console.error("GPU database shutdown failed:", closeError);
        process.exitCode = 1;
      });
      if (error) {
        console.error("GPU service shutdown failed:", error);
        process.exitCode = 1;
      }
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void startGpuService().catch((error: unknown) => {
  console.error("GPU service startup failed:", error);
  process.exitCode = 1;
});
