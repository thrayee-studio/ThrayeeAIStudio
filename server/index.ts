import "dotenv/config";
import express from "express";
import { resolve } from "node:path";
import { createDatabaseFreeApp } from "./database-free.js";

function readInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive whole number.`);
  }
  return value;
}

function readNonNegativeInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative whole number.`);
  }
  return value;
}

async function createMysqlRuntime(options: {
  isProduction: boolean;
  storagePath: string;
  maxUploadBytes: number;
  maxVideoUploadBytes: number;
  setupToken: string | undefined;
}) {
  const { isProduction, storagePath, maxUploadBytes, maxVideoUploadBytes, setupToken } = options;
  if (isProduction && !process.env.STORAGE_PATH) {
    throw new Error("Production MySQL mode requires an explicit persistent STORAGE_PATH.");
  }
  const [{ createMysqlDatabase }, { createApp }] = await Promise.all([
    import("./mysql-db.js"),
    import("./app.js"),
  ]);
  const instance = await createMysqlDatabase();
  const users = await instance.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number };
  if (isProduction && users.count === 0 && !setupToken) {
    await instance.close();
    throw new Error("SETUP_TOKEN is required in production until the first administrator is created.");
  }
  const app = createApp({
    database: instance,
    storagePath,
    maxUploadBytes,
    maxVideoUploadBytes,
    setupToken,
  });
  app.get("/api/runtime-status", (_request, response) => {
    response.json({ databaseMode: "mysql", persistentData: true });
  });
  return { instance, app };
}

async function startServer(): Promise<void> {
  const port = readInteger("PORT", 3001);
  const maxUploadBytes = readInteger("MAX_UPLOAD_BYTES", 25 * 1024 * 1024);
  const maxVideoUploadBytes = readInteger("MAX_VIDEO_UPLOAD_BYTES", 250 * 1024 * 1024);
  const isProduction = process.env.NODE_ENV === "production";
  const databaseMode = process.env.DATABASE_MODE?.trim().toLowerCase()
    || (process.env.DATABASE_URL?.trim() ? "mysql" : "disabled");
  if (databaseMode !== "disabled" && databaseMode !== "mysql") {
    throw new Error("DATABASE_MODE must be 'disabled' or 'mysql'.");
  }
  const storagePath = process.env.STORAGE_PATH ?? "./storage";
  const setupToken = process.env.SETUP_TOKEN?.trim() || undefined;
  if (setupToken && setupToken.length < 32) {
    throw new Error("SETUP_TOKEN must contain at least 32 characters when configured.");
  }
  const database = databaseMode === "mysql"
    ? await createMysqlRuntime({
      isProduction,
      storagePath,
      maxUploadBytes,
      maxVideoUploadBytes,
      setupToken,
    })
    : null;
  const trustProxyHops = readNonNegativeInteger("TRUST_PROXY_HOPS", 0);
  const app = database?.app ?? createDatabaseFreeApp();
  app.set("trust proxy", trustProxyHops);

  const buildDirectory = resolve("dist");
  app.use(express.static(buildDirectory, { index: false }));
  app.use((request, response) => {
    if (request.path.startsWith("/api/")) {
      response.status(404).json({ error: "API route not found." });
      return;
    }
    response.sendFile(resolve(buildDirectory, "index.html"), (error) => {
      if (error && !response.headersSent) {
        response.status(503).send("Studio interface is not built. Run npm run build first.");
      }
    });
  });

  const configuredHost = process.env.HOST?.trim();
  if (process.env.HOST !== undefined && !configuredHost) throw new Error("HOST cannot be empty.");
  const host = configuredHost ?? (isProduction ? "0.0.0.0" : "127.0.0.1");
  const server = app.listen(port, host, () => {
    console.info(`Thrayee AI Studio listening at http://${host}:${port}`);
  });

  const shutdown = () => {
    server.close((error) => {
      void database?.instance.close().catch((closeError: unknown) => {
        console.error("MySQL shutdown failed:", closeError);
        process.exitCode = 1;
      });
      if (error) {
        console.error("Server shutdown failed:", error);
        process.exitCode = 1;
      }
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void startServer().catch((error: unknown) => {
  console.error("Server startup failed:", error);
  process.exitCode = 1;
});
