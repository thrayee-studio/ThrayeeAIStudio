import "dotenv/config";
import { isAbsolute } from "node:path";
import { FfmpegRenderer } from "./ffmpeg.js";
import { createVideoServiceApp } from "./app.js";
import { createWanVideoProviderFromEnv } from "./runpod.js";
import { createMysqlDatabase } from "../server/mysql-db.js";

function readPositiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number.`);
  return value;
}

const port = readPositiveInteger("VIDEO_SERVICE_PORT", 8090);
const host = process.env.VIDEO_SERVICE_HOST?.trim() || "0.0.0.0";
const token = process.env.VIDEO_SERVICE_TOKEN?.trim() ?? "";
const storagePath = process.env.VIDEO_STORAGE_PATH ?? "./storage";
const production = process.env.NODE_ENV === "production";

if (token.length < 32) throw new Error("VIDEO_SERVICE_TOKEN must contain at least 32 characters.");
if (production && (!process.env.DATABASE_URL || !process.env.VIDEO_STORAGE_PATH || !isAbsolute(storagePath))) {
  throw new Error("Production video worker requires DATABASE_URL and an absolute VIDEO_STORAGE_PATH.");
}

async function startVideoService(): Promise<void> {
  const database = await createMysqlDatabase();
  const app = await createVideoServiceApp({
    database,
    storagePath,
    token,
    renderer: new FfmpegRenderer(storagePath),
    generationProvider: createWanVideoProviderFromEnv(),
    maxConcurrentJobs: readPositiveInteger("VIDEO_MAX_CONCURRENT_JOBS", 1),
    retryLimit: readPositiveInteger("VIDEO_RETRY_LIMIT", 2),
  });

  const server = app.listen(port, host, () => {
    console.info(`Thrayee video worker listening at http://${host}:${port}`);
  });

  const shutdown = () => {
    server.close((error) => {
      void database.close().catch((closeError: unknown) => {
        console.error("Video database shutdown failed:", closeError);
        process.exitCode = 1;
      });
      if (error) {
        console.error("Video worker shutdown failed:", error);
        process.exitCode = 1;
      }
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void startVideoService().catch((error: unknown) => {
  console.error("Video worker startup failed:", error);
  process.exitCode = 1;
});
