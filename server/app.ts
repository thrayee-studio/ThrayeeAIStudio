import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import multer from "multer";
import { fileTypeFromBuffer, fileTypeFromFile } from "file-type";
import { imageSize } from "image-size";
import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { createReadStream, mkdirSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { z } from "zod";
import type {
  AuthUser,
  DashboardMetrics,
  MaskStroke,
  MediaItem,
  PhotoApprovalStatus,
  PhotoEnhancementSettings,
  PhotoProcessingJob,
  ProcessingJobLog,
  Project,
  ProjectCategory,
  ProjectStatus,
} from "./types.js";
import { createLocalStorageAdapter, type StorageAdapter } from "./storage.js";
import {
  createPhotoProcessingProviderFromEnv,
  type PhotoProcessingProvider,
  type PhotoProcessorRequest,
} from "./photo-processing.js";
import {
  createCreativeRouter,
  createTextGenerationProviderFromEnv,
  type TextGenerationProvider,
} from "./creative.js";
import {
  createVideoProcessingProviderFromEnv,
  type VideoProcessingProvider,
} from "./video-processing.js";
import { createVideoRouter } from "./video.js";
import { createAudioAiProviderFromEnv, type AudioAiProvider } from "./audio-ai.js";
import { createSocialPublishingRouter } from "./social-publishing-router.js";
import { SocialPublishingService } from "./social-publishing.js";
import { logActivity } from "./activity.js";
import {
  createAssetReview,
  projectReviewWorkflowStatus,
  setProjectWorkflowStatus,
} from "./review-store.js";
import { createWorkflowRouter } from "./workflow.js";
import type { DatabaseClient } from "./database-client.js";

const sessionCookieName = "thrayee_session";
const sessionLifetimeMs = 7 * 24 * 60 * 60 * 1000;
const passwordCost = 16_384;
const maxImagesPerProject = 30;
const maxImagePixels = 150_000_000;
const maxProcessingAssetBytes = 50 * 1024 * 1024;
const defaultPhotoSettings: PhotoEnhancementSettings = {
  exposure: 0,
  contrast: 0,
  whiteBalance: 0,
  sharpness: 0.25,
  noiseReduction: 0.15,
  resolutionScale: 1,
  naturalColor: 0.2,
};
const photoSettingsSchema = z.object({
  exposure: z.number().min(-1).max(1).default(0),
  contrast: z.number().min(-1).max(1).default(0),
  whiteBalance: z.number().min(-1).max(1).default(0),
  sharpness: z.number().min(0).max(1).default(0.25),
  noiseReduction: z.number().min(0).max(1).default(0.15),
  resolutionScale: z.union([z.literal(1), z.literal(2)]).default(1),
  naturalColor: z.number().min(0).max(1).default(0.2),
});
const maskStrokeSchema = z.object({
  mode: z.enum(["include", "protect"]),
  points: z.array(z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })).min(1).max(300),
  width: z.number().min(0.002).max(0.25),
});
const photoJobInput = z.object({
  mediaId: z.string().uuid(),
  stage: z.enum(["analysis", "cleaning"]),
  parentJobId: z.string().uuid().optional(),
  settings: photoSettingsSchema.default(defaultPhotoSettings),
  maskEdits: z.array(maskStrokeSchema).max(100).default([]),
});
const photoApprovalInput = z.object({ status: z.enum(["approved", "rejected"]) });

const categories = [
  "residential-landscaping",
  "villa-landscaping",
  "rooftop-gardens",
  "terrace-gardens",
  "balcony-gardens",
  "commercial-landscaping",
  "courtyard-landscaping",
  "other",
] as const;

const projectInput = z.object({
  name: z.string().trim().min(1).max(120),
  clientName: z.string().trim().max(120).default(""),
  location: z.string().trim().min(1).max(160).default("Hyderabad, India"),
  category: z.enum(categories).default("other"),
  status: z.enum(["planning", "in-progress", "completed"]).default("planning"),
  description: z.string().trim().max(2000).default(""),
});
const projectUpdate = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  clientName: z.string().trim().max(120).optional(),
  location: z.string().trim().min(1).max(160).optional(),
  category: z.enum(categories).optional(),
  status: z.enum(["planning", "in-progress", "completed"]).optional(),
  description: z.string().trim().max(2000).optional(),
  coverMediaId: z.string().uuid().nullable().optional(),
}).refine((value) => Object.keys(value).length > 0);

const setupInput = z.object({
  setupToken: z.string().min(1).max(512),
  email: z.string().trim().email().max(254),
  displayName: z.string().trim().min(1).max(100),
  password: z.string().min(12).max(128),
});
const loginInput = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});
const profileInput = z.object({
  email: z.string().trim().email().max(254),
  displayName: z.string().trim().min(1).max(100),
});
const passwordInput = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(12).max(128),
});

const acceptedImageTypes = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
]);

class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

export interface AppOptions {
  database: DatabaseClient;
  storagePath: string;
  maxUploadBytes: number;
  maxVideoUploadBytes?: number;
  setupToken?: string;
  secureCookies?: boolean;
  storage?: StorageAdapter;
  photoProcessor?: PhotoProcessingProvider;
  textProvider?: TextGenerationProvider | null;
  videoProcessor?: VideoProcessingProvider | null;
  audioProvider?: AudioAiProvider | null;
  socialPublishing?: SocialPublishingService | null;
}

interface SessionRow {
  token_hash: string;
  expires_at: number;
  user_id: string;
  email: string;
  display_name: string;
  role: AuthUser["role"];
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const routeParam = (request: Request, name: string) => {
  const value = request.params[name];
  return typeof value === "string" ? value : "";
};

function readCookie(request: Request, name: string): string | undefined {
  const cookies = request.headers.cookie?.split(";") ?? [];
  for (const cookie of cookies) {
    const separator = cookie.indexOf("=");
    if (separator < 0 || cookie.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(cookie.slice(separator + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function setSessionCookie(response: Response, token: string, secure: boolean): void {
  const flags = ["Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${Math.floor(sessionLifetimeMs / 1000)}`];
  if (secure) flags.push("Secure");
  response.append("Set-Cookie", `${sessionCookieName}=${token}; ${flags.join("; ")}`);
}

function clearSessionCookie(response: Response, secure: boolean): void {
  const flags = ["Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) flags.push("Secure");
  response.append("Set-Cookie", `${sessionCookieName}=; ${flags.join("; ")}`);
}

function safeUser(row: { id: string; email: string; display_name: string; role: AuthUser["role"] }): AuthUser {
  return { id: row.id, email: row.email, displayName: row.display_name, role: row.role };
}

function derivePassword(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N: passwordCost, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

async function createPasswordHash(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derivePassword(password, salt);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const [algorithm, saltHex, keyHex] = encoded.split("$");
  if (algorithm !== "scrypt" || !/^[0-9a-f]{32}$/i.test(saltHex ?? "") || !/^[0-9a-f]{128}$/i.test(keyHex ?? "")) {
    return false;
  }
  const expected = Buffer.from(keyHex, "hex");
  const actual = await derivePassword(password, Buffer.from(saltHex, "hex"));
  return timingSafeEqual(actual, expected);
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function removeIfPresent(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
}

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function logProcessingJob(
  database: DatabaseClient,
  jobId: string,
  level: ProcessingJobLog["level"],
  message: string,
): Promise<void> {
  await database.prepare(`
    INSERT INTO processing_job_logs (id, job_id, level, message, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(randomUUID(), jobId, level, message.slice(0, 1000), new Date().toISOString());
}

function mapPhotoJob(row: Record<string, unknown>): PhotoProcessingJob {
  const id = String(row.id);
  const readAssetUrl = (key: unknown, role: string) => key
    ? `/api/photo-jobs/${id}/assets/${role}`
    : null;
  return {
    id,
    projectId: String(row.projectId),
    mediaId: String(row.mediaId),
    parentJobId: row.parentJobId ? String(row.parentJobId) : null,
    stage: row.stage as PhotoProcessingJob["stage"],
    status: row.status as PhotoProcessingJob["status"],
    attemptCount: Number(row.attemptCount),
    errorMessage: row.errorMessage ? String(row.errorMessage) : null,
    settings: JSON.parse(String(row.settingsJson)) as PhotoEnhancementSettings,
    maskEdits: JSON.parse(String(row.maskEditsJson)) as MaskStroke[],
    modelName: row.modelName ? String(row.modelName) : null,
    modelVersion: row.modelVersion ? String(row.modelVersion) : null,
    analysisUrl: readAssetUrl(row.analysisStorageKey, "analysis"),
    maskUrl: readAssetUrl(row.maskStorageKey, "mask"),
    resultUrl: readAssetUrl(row.resultStorageKey, "processed"),
    approvalStatus: row.approvalStatus as PhotoApprovalStatus,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
    completedAt: row.completedAt ? String(row.completedAt) : null,
  };
}

function isUniqueConstraint(error: unknown): boolean {
  return error instanceof Error && "code" in error
    && (error.code === "ER_DUP_ENTRY" || error.code === "SQLITE_CONSTRAINT_UNIQUE");
}

function projectQuery(): string {
  return `
    SELECT p.id, p.name, p.client_name AS clientName, p.location, p.category, p.status,
      p.workflow_status AS workflowStatus,
      p.description, p.created_at AS createdAt, p.updated_at AS updatedAt,
      p.archived_at AS archivedAt, p.cover_media_id AS coverMediaId,
      COUNT(m.id) AS mediaCount
    FROM projects p
    LEFT JOIN media m ON m.project_id = p.id
  `;
}

function mapProject(row: Record<string, unknown>): Project {
  return {
    id: String(row.id),
    name: String(row.name),
    clientName: String(row.clientName ?? ""),
    location: String(row.location),
    category: row.category as ProjectCategory,
    status: row.status as ProjectStatus,
    workflowStatus: row.workflowStatus as Project["workflowStatus"],
    description: String(row.description),
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
    archivedAt: row.archivedAt ? String(row.archivedAt) : null,
    coverMediaId: row.coverMediaId ? String(row.coverMediaId) : null,
    mediaCount: Number(row.mediaCount),
  };
}

function matchesSetupToken(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

export function createApp({
  database,
  storagePath,
  maxUploadBytes,
  maxVideoUploadBytes = 250 * 1024 * 1024,
  setupToken,
  secureCookies = process.env.NODE_ENV === "production",
  storage: configuredStorage,
  photoProcessor: configuredPhotoProcessor,
  textProvider: configuredTextProvider,
  videoProcessor: configuredVideoProcessor,
  audioProvider: configuredAudioProvider,
  socialPublishing: configuredSocialPublishing,
}: AppOptions) {
  const app = express();
  const storageDirectory = path.resolve(storagePath);
  const stagingDirectory = path.join(storageDirectory, ".staging");
  mkdirSync(stagingDirectory, { recursive: true });
  const storage = configuredStorage ?? createLocalStorageAdapter(storageDirectory);
  const photoProcessor = configuredPhotoProcessor ?? createPhotoProcessingProviderFromEnv();
  const textProvider = configuredTextProvider === undefined
    ? createTextGenerationProviderFromEnv()
    : configuredTextProvider ?? undefined;
  const videoProcessor = configuredVideoProcessor === undefined
    ? createVideoProcessingProviderFromEnv()
    : configuredVideoProcessor ?? undefined;
  const audioProvider = configuredAudioProvider === undefined
    ? createAudioAiProviderFromEnv()
    : configuredAudioProvider ?? undefined;
  const socialPublishing = configuredSocialPublishing === undefined
    ? new SocialPublishingService(database)
    : configuredSocialPublishing ?? undefined;

  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb" }));
  app.use("/api", (_request, response, next) => {
    response.set("Cache-Control", "no-store");
    next();
  });
  app.use("/api", (request, response, next) => {
    const fetchSite = request.get("sec-fetch-site");
    // The top-level OAuth return is protected by its one-time, user-bound state token.
    const isOAuthCallback = request.method === "GET"
      && /^\/api\/social\/oauth\/(?:instagram|youtube)\/callback$/.test(request.originalUrl.split("?")[0] ?? "");
    if (!isOAuthCallback && fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      response.status(403).json({ error: "Cross-site requests are not allowed." });
      return;
    }
    const origin = request.get("origin");
    const host = request.get("host");
    if (!isOAuthCallback && origin) {
      if (!host) {
        response.status(403).json({ error: "Request host is required for origin validation." });
        return;
      }
      try {
        const requestOrigin = new URL(`${request.protocol}://${host}`).origin;
        const suppliedOrigin = new URL(origin);
        if (suppliedOrigin.origin !== requestOrigin || suppliedOrigin.origin !== origin) {
          response.status(403).json({ error: "Request origin does not match this application." });
          return;
        }
      } catch {
        response.status(403).json({ error: "Invalid request origin." });
        return;
      }
    }
    next();
  });

  app.use((_request, response, next) => {
    response.set({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "X-Frame-Options": "DENY",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    });
    if (secureCookies) response.set("Strict-Transport-Security", "max-age=31536000");
    next();
  });

  const requireAuth: RequestHandler = async (request, response, next) => {
    const token = readCookie(request, sessionCookieName);
    if (!token || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) {
      response.status(401).json({ error: "Sign in to continue." });
      return;
    }
    const row = await database.prepare(`
      SELECT s.token_hash, s.expires_at, u.id AS user_id, u.email,
        u.display_name, u.role
      FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `).get(hashToken(token)) as SessionRow | undefined;
    if (!row || row.expires_at <= Date.now()) {
      await database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
      clearSessionCookie(response, secureCookies);
      response.status(401).json({ error: "Your session has expired. Sign in again." });
      return;
    }
    await database.prepare("UPDATE sessions SET last_used_at = ? WHERE token_hash = ?")
      .run(Date.now(), row.token_hash);
    response.locals.user = {
      id: row.user_id,
      email: row.email,
      displayName: row.display_name,
      role: row.role,
    } satisfies AuthUser;
    next();
  };

  const currentUser = (response: Response) => response.locals.user as AuthUser;
  const createSession = async (userId: string): Promise<string> => {
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    await database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    await database.prepare(`
      INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_used_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(hashToken(token), userId, new Date(now).toISOString(), now + sessionLifetimeMs, now);
    return token;
  };

  const setupLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
  });
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
  });

  app.get("/api/health", async (_request, response, next) => {
    try {
      await database.prepare("SELECT 1").get();
      await storage.check();
      response.json({ status: "ok" });
    } catch (error) {
      next(error);
    }
  });

  const photoJobSelect = `
    SELECT j.id, j.project_id AS projectId, j.media_id AS mediaId,
      j.parent_job_id AS parentJobId, j.stage, j.status, j.attempt_count AS attemptCount,
      j.error_message AS errorMessage, j.settings_json AS settingsJson,
      j.mask_edits_json AS maskEditsJson, j.model_name AS modelName,
      j.model_version AS modelVersion, j.analysis_storage_key AS analysisStorageKey,
      j.analysis_mime_type AS analysisMimeType, j.mask_storage_key AS maskStorageKey,
      j.mask_mime_type AS maskMimeType, j.result_storage_key AS resultStorageKey,
      j.result_mime_type AS resultMimeType,
      j.approval_status AS approvalStatus, j.created_at AS createdAt,
      j.updated_at AS updatedAt, j.completed_at AS completedAt,
      j.provider_job_id AS providerJobId,
      m.storage_key AS originalStorageKey, m.original_name AS originalName,
      m.mime_type AS originalMimeType, m.width AS originalWidth, m.height AS originalHeight,
      p.owner_id AS ownerId
    FROM processing_jobs j
    JOIN projects p ON p.id = j.project_id
    JOIN media m ON m.id = j.media_id
  `;
  const photoJobForOwner = async (jobId: string, ownerId: string) =>
    await database.prepare(`${photoJobSelect} WHERE j.id = ? AND p.owner_id = ?`)
      .get(jobId, ownerId) as Record<string, unknown> | undefined;

  const saveProcessingAsset = async (
    role: "analysis" | "mask" | "processed",
    asset: { mimeType: string; base64: string },
    row: Record<string, unknown>,
  ): Promise<{ key: string; mimeType: string; sizeBytes: number; width: number; height: number; sha256: string }> => {
    if (asset.base64.length > Math.ceil(maxProcessingAssetBytes * 4 / 3) + 8
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(asset.base64)) {
      throw new ApiError(502, `GPU service returned an invalid ${role} image.`);
    }
    const bytes = Buffer.from(asset.base64, "base64");
    const detectedType = await fileTypeFromBuffer(bytes);
    const extension = detectedType ? acceptedImageTypes.get(detectedType.mime) : undefined;
    if (!detectedType || !extension || detectedType.mime !== asset.mimeType) {
      throw new ApiError(502, `GPU service returned an unsupported ${role} image.`);
    }
    let dimensions: { width?: number; height?: number };
    try {
      dimensions = imageSize(bytes);
    } catch {
      throw new ApiError(502, `GPU service returned an unreadable ${role} image.`);
    }
    const width = Number(dimensions.width);
    const height = Number(dimensions.height);
    const sourceWidth = Number(row.originalWidth);
    const sourceHeight = Number(row.originalHeight);
    if (!width || !height || width * height > maxImagePixels) {
      throw new ApiError(502, `GPU service ${role} image exceeds supported dimensions.`);
    }
    if (role === "mask" && (width !== sourceWidth || height !== sourceHeight)) {
      throw new ApiError(502, "GPU service mask dimensions must match the original image exactly.");
    }
    if (role === "analysis" && Math.abs(width / height - sourceWidth / sourceHeight) > 0.01) {
      throw new ApiError(502, "GPU service analysis image must preserve the original aspect ratio.");
    }
    if (role === "processed") {
      const settings = JSON.parse(String(row.settingsJson)) as PhotoEnhancementSettings;
      if (width !== sourceWidth * settings.resolutionScale || height !== sourceHeight * settings.resolutionScale) {
        throw new ApiError(502, "GPU service output dimensions do not match the requested resolution.");
      }
    }
    const key = `${randomUUID()}.${extension}`;
    const tempPath = path.join(stagingDirectory, `${randomUUID()}.${extension}.result`);
    try {
      await writeFile(tempPath, bytes, { flag: "wx" });
      await storage.putFile(tempPath, key);
    } catch (error) {
      await removeIfPresent(tempPath);
      throw error;
    }
    return {
      key,
      mimeType: detectedType.mime,
      sizeBytes: bytes.length,
      width,
      height,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  };

  const refreshPhotoJob = async (jobId: string, ownerId: string) => {
    const row = await photoJobForOwner(jobId, ownerId);
    if (!row) throw new ApiError(404, "Photo processing job not found.");
    const providerJobId = row.providerJobId ? String(row.providerJobId) : "";
    if (!photoProcessor || !providerJobId || !["queued", "running"].includes(String(row.status))) {
      return mapPhotoJob(row);
    }
    try {
      const result = await photoProcessor.getStatus(providerJobId);
      if (result.status === "failed") {
        const message = result.error || "The GPU processor reported a failure.";
        await database.prepare(`
          UPDATE processing_jobs SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?
        `).run(message, new Date().toISOString(), jobId);
        await logProcessingJob(database, jobId, "error", message);
        await logActivity(database, ownerId, "photo-processing.failed", "processing-job", jobId, {
          projectId: String(row.projectId),
          mediaId: String(row.mediaId),
          stage: String(row.stage),
        });
      } else if (result.status === "completed") {
        const stage = String(row.stage);
        const requiredAssets = stage === "analysis" ? ["analysis", "mask"] : ["mask", "processed"];
        if (requiredAssets.some((role) => !result.assets[role as keyof typeof result.assets])) {
          throw new ApiError(502, `GPU service completed without all required ${stage} images.`);
        }
        const savedKeys: string[] = [];
        try {
          const assetColumns: Record<string, string> = {
            analysis: "analysis_storage_key",
            mask: "mask_storage_key",
            processed: "result_storage_key",
          };
          const mimeColumns: Record<string, string> = {
            analysis: "analysis_mime_type",
            mask: "mask_mime_type",
            processed: "result_mime_type",
          };
          const assetsToStore: Array<{
            role: keyof typeof assetColumns;
            key: string;
            mimeType: string;
            sizeBytes: number;
            width: number;
            height: number;
            sha256: string;
          }> = [];
          for (const role of ["analysis", "mask", "processed"] as const) {
            const asset = result.assets[role];
            if (!asset) continue;
            const saved = await saveProcessingAsset(role, asset, row);
            savedKeys.push(saved.key);
            assetsToStore.push({ role, ...saved });
          }
          const now = new Date().toISOString();
          await database.transaction(async () => {
            for (const asset of assetsToStore) {
              await database.prepare(`UPDATE processing_jobs SET ${assetColumns[asset.role]} = ? WHERE id = ?`)
                .run(asset.key, jobId);
              await database.prepare(`UPDATE processing_jobs SET ${mimeColumns[asset.role]} = ? WHERE id = ?`)
                .run(asset.mimeType, jobId);
            }
            await database.prepare(`
              UPDATE processing_jobs
              SET status = 'completed', error_message = NULL, model_name = ?, model_version = ?,
                  completed_at = ?, updated_at = ?
              WHERE id = ?
            `).run(result.modelName ?? null, result.modelVersion ?? null, now, now, jobId);
            if (stage === "cleaning") {
              const processed = assetsToStore.find((asset) => asset.role === "processed");
              if (!processed || !row.mediaId || !row.ownerId) {
                throw new ApiError(502, "Completed cleaning job is missing its project media owner.");
              }
              await createAssetReview(database, {
                projectId: String(row.projectId),
                ownerId: String(row.ownerId),
                assetType: "photo-processed",
                assetId: String(row.mediaId),
                versionId: jobId,
                familyId: `photo-processed:${String(row.mediaId)}`,
                storageKey: processed.key,
                filename: `cleaned-${String(row.originalName)}`,
                mimeType: processed.mimeType,
                sizeBytes: processed.sizeBytes,
                width: processed.width,
                height: processed.height,
                metadata: {
                  processingJobId: jobId,
                  modelName: result.modelName ?? null,
                  modelVersion: result.modelVersion ?? null,
                  settings: JSON.parse(String(row.settingsJson)),
                  sha256: processed.sha256,
                },
                createdAt: now,
              });
              await setProjectWorkflowStatus(database, String(row.projectId), "ready-for-review");
            }
            await logActivity(database, ownerId, "photo-processing.completed", "processing-job", jobId, {
              projectId: String(row.projectId),
              mediaId: String(row.mediaId),
              stage,
              modelName: result.modelName ?? null,
              modelVersion: result.modelVersion ?? null,
            });
          })();
          await logProcessingJob(database, jobId, "info", `${stage === "analysis" ? "Analysis and mask" : "Cleaned image"} completed.`);
        } catch (error) {
          await Promise.all(savedKeys.map((key) => storage.delete(key)));
          throw error;
        }
      } else {
        await database.prepare(`
          UPDATE processing_jobs SET status = ?, updated_at = ? WHERE id = ?
        `).run(result.status, new Date().toISOString(), jobId);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "The GPU processing service could not be reached.";
      await database.prepare(`
        UPDATE processing_jobs SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?
      `).run(message, new Date().toISOString(), jobId);
      await logProcessingJob(database, jobId, "error", message);
      await logActivity(database, ownerId, "photo-processing.failed", "processing-job", jobId, {
        projectId: String(row.projectId),
        mediaId: String(row.mediaId),
        stage: String(row.stage),
      });
    }
    const updated = await photoJobForOwner(jobId, ownerId);
    if (!updated) throw new ApiError(404, "Photo processing job not found.");
    return mapPhotoJob(updated);
  };

  const sendPhotoJobToProcessor = async (jobId: string, ownerId: string) => {
    const row = await photoJobForOwner(jobId, ownerId);
    if (!row) throw new ApiError(404, "Photo processing job not found.");
    const now = new Date().toISOString();
    if (!photoProcessor) {
      const message = "GPU processing service is not configured. Set GPU_SERVICE_URL and GPU_SERVICE_TOKEN to enable photo cleaning.";
      await database.prepare(`
        UPDATE processing_jobs
        SET status = 'failed', error_message = ?, attempt_count = attempt_count + 1, updated_at = ?
        WHERE id = ?
      `).run(message, now, jobId);
      await logProcessingJob(database, jobId, "error", message);
      await logActivity(database, ownerId, "photo-processing.failed", "processing-job", jobId, {
        projectId: String(row.projectId),
        mediaId: String(row.mediaId),
        stage: String(row.stage),
      });
      return;
    }
    try {
      const request: PhotoProcessorRequest = {
        id: jobId,
        stage: row.stage as PhotoProcessorRequest["stage"],
        fileName: String(row.originalName),
        mimeType: String(row.originalMimeType),
        originalBase64: (await streamToBuffer(storage.openReadStream(String(row.originalStorageKey)))).toString("base64"),
        settings: JSON.parse(String(row.settingsJson)) as PhotoEnhancementSettings,
        maskEdits: JSON.parse(String(row.maskEditsJson)) as MaskStroke[],
      };
      if (request.stage === "cleaning" && row.parentJobId) {
        const parent = await photoJobForOwner(String(row.parentJobId), ownerId);
        if (!parent?.maskStorageKey) throw new ApiError(409, "The analysis mask is no longer available. Run analysis again.");
        request.maskBase64 = (await streamToBuffer(storage.openReadStream(String(parent.maskStorageKey)))).toString("base64");
      }
      const providerJobId = await photoProcessor.submit(request);
      await database.prepare(`
        UPDATE processing_jobs
        SET provider_job_id = ?, status = 'queued', error_message = NULL,
            attempt_count = attempt_count + 1, updated_at = ?
        WHERE id = ?
      `).run(providerJobId, new Date().toISOString(), jobId);
      await logProcessingJob(database, jobId, "info", `${request.stage === "analysis" ? "Analysis" : "Cleaning"} submitted to GPU queue.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to submit the photo to the GPU service.";
      await database.prepare(`
        UPDATE processing_jobs
        SET status = 'failed', error_message = ?, attempt_count = attempt_count + 1, updated_at = ?
        WHERE id = ?
      `).run(message, new Date().toISOString(), jobId);
      await logProcessingJob(database, jobId, "error", message);
      await logActivity(database, ownerId, "photo-processing.failed", "processing-job", jobId, {
        projectId: String(row.projectId),
        mediaId: String(row.mediaId),
        stage: String(row.stage),
      });
    }
  };

  app.get("/api/photo-processing/status", requireAuth, (_request, response) => {
    response.json({
      configured: Boolean(photoProcessor),
      message: photoProcessor
        ? "GPU processing service is configured."
        : "GPU processing service is not configured. Photo analysis and cleaning are unavailable.",
    });
  });

  app.get("/api/projects/:projectId/photo-jobs", requireAuth, async (request, response) => {
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    const project = await database.prepare("SELECT 1 FROM projects WHERE id = ? AND owner_id = ?")
      .get(projectId, user.id);
    if (!project) throw new ApiError(404, "Project not found.");
    const rows = await database.prepare(`${photoJobSelect}
      WHERE j.project_id = ? AND p.owner_id = ? ORDER BY j.created_at DESC LIMIT 50`)
      .all(projectId, user.id) as Record<string, unknown>[];
    response.json(rows.map(mapPhotoJob));
  });

  app.post("/api/projects/:projectId/photo-jobs", requireAuth, async (request, response) => {
    const parsed = photoJobInput.safeParse(request.body);
    if (!parsed.success) throw new ApiError(400, "Choose a project image and valid processing settings.");
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    const project = await database.prepare(`
      SELECT id FROM projects WHERE id = ? AND owner_id = ? AND archived_at IS NULL
    `).get(projectId, user.id);
    if (!project) throw new ApiError(404, "Active project not found.");
    const media = await database.prepare(`
      SELECT m.id, m.storage_key AS storageKey, m.original_name AS originalName,
        m.mime_type AS mimeType, m.width, m.height
      FROM media m JOIN projects p ON p.id = m.project_id
      WHERE m.id = ? AND m.project_id = ? AND p.owner_id = ?
    `).get(parsed.data.mediaId, projectId, user.id) as {
      id: string; storageKey: string; originalName: string; mimeType: string; width: number | null; height: number | null;
    } | undefined;
    if (!media) throw new ApiError(404, "Project photo not found.");
    if (!media.width || !media.height) throw new ApiError(409, "This photo has no validated dimensions and cannot be processed.");
    let parentJobId: string | null = null;
    if (parsed.data.stage === "cleaning") {
      if (!parsed.data.parentJobId) throw new ApiError(400, "Review a completed analysis mask before cleaning.");
      const parent = await database.prepare(`
        SELECT id FROM processing_jobs
        WHERE id = ? AND project_id = ? AND media_id = ? AND stage = 'analysis'
          AND status = 'completed' AND mask_storage_key IS NOT NULL
      `).get(parsed.data.parentJobId, projectId, media.id) as { id: string } | undefined;
      if (!parent) throw new ApiError(409, "A completed analysis mask for this photo is required before cleaning.");
      parentJobId = parent.id;
    } else if (parsed.data.parentJobId) {
      throw new ApiError(400, "Analysis jobs cannot have a parent job.");
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    await database.transaction(async () => {
      await database.prepare(`
        INSERT INTO processing_jobs (
          id, project_id, media_id, job_type, status, attempt_count, created_at, updated_at,
          stage, parent_job_id, settings_json, mask_edits_json, approval_status
        ) VALUES (?, ?, ?, 'landscape_photo', 'queued', 0, ?, ?, ?, ?, ?, ?, 'pending')
      `).run(
        id, projectId, media.id, now, now, parsed.data.stage, parentJobId,
        JSON.stringify(parsed.data.settings), JSON.stringify(parsed.data.maskEdits),
      );
      await logProcessingJob(database, id, "info", `${parsed.data.stage === "analysis" ? "Analysis" : "Cleaning"} requested by the user.`);
      await logActivity(database, user.id, "photo-processing.requested", "processing-job", id, {
        projectId,
        mediaId: media.id,
        stage: parsed.data.stage,
      });
      await setProjectWorkflowStatus(database, projectId, "processing");
    })();
    await sendPhotoJobToProcessor(id, user.id);
    const row = await photoJobForOwner(id, user.id);
    if (!row) throw new ApiError(500, "The photo processing job could not be loaded.");
    response.status(201).json(mapPhotoJob(row));
  });

  app.get("/api/photo-jobs/:jobId", requireAuth,  async(request, response) => {
    const user = currentUser(response);
    const row = await photoJobForOwner(routeParam(request, "jobId"), user.id);
    if (!row) throw new ApiError(404, "Photo processing job not found.");
    response.json(mapPhotoJob(row));
  });

  app.post("/api/photo-jobs/:jobId/refresh", requireAuth, async (request, response) => {
    const user = currentUser(response);
    response.json(await refreshPhotoJob(routeParam(request, "jobId"), user.id));
  });

  app.post("/api/photo-jobs/:jobId/regenerate", requireAuth, async (request, response) => {
    const user = currentUser(response);
    const previous = await photoJobForOwner(routeParam(request, "jobId"), user.id);
    if (!previous) throw new ApiError(404, "Photo processing job not found.");
    if (previous.stage !== "cleaning" || previous.status !== "completed") {
      throw new ApiError(409, "Only completed cleaned images can be regenerated.");
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    await database.transaction(async () => {
      await database.prepare(`
        INSERT INTO processing_jobs (
          id, project_id, media_id, job_type, status, attempt_count, created_at, updated_at,
          stage, parent_job_id, settings_json, mask_edits_json, approval_status
        ) VALUES (?, ?, ?, 'landscape_photo', 'queued', 0, ?, ?, 'cleaning', ?, ?, ?, 'pending')
      `).run(
        id, previous.projectId, previous.mediaId, now, now,
        previous.parentJobId, String(previous.settingsJson), String(previous.maskEditsJson),
      );
      await logProcessingJob(database, id, "info", "Regeneration requested from a reviewed asset.");
      await logActivity(database, user.id, "photo-processing.regenerated", "processing-job", id, {
        parentJobId: String(previous.id),
        projectId: String(previous.projectId),
      });
      await setProjectWorkflowStatus(database, String(previous.projectId), "processing");
    })();
    await sendPhotoJobToProcessor(id, user.id);
    const row = await photoJobForOwner(id, user.id);
    if (!row) throw new ApiError(500, "The regenerated photo processing job could not be loaded.");
    response.status(202).json(mapPhotoJob(row));
  });

  app.post("/api/photo-jobs/:jobId/retry", requireAuth, async (request, response) => {
    const user = currentUser(response);
    const jobId = routeParam(request, "jobId");
    const row = await photoJobForOwner(jobId, user.id);
    if (!row) throw new ApiError(404, "Photo processing job not found.");
    if (row.status !== "failed") throw new ApiError(409, "Only failed photo jobs can be retried.");
    await logActivity(database, user.id, "photo-processing.retry_requested", "processing-job", jobId, {
      projectId: String(row.projectId),
      stage: String(row.stage),
    });
    if (photoProcessor && row.providerJobId) {
      try {
        await photoProcessor.retry(String(row.providerJobId));
        await database.prepare(`
          UPDATE processing_jobs
          SET status = 'queued', error_message = NULL, attempt_count = attempt_count + 1, updated_at = ?
          WHERE id = ?
        `).run(new Date().toISOString(), jobId);
        await logProcessingJob(database, jobId, "info", "Retry requested by the user.");
      } catch (error) {
        const message = error instanceof Error ? error.message : "The GPU service could not retry this job.";
        await database.prepare(`
          UPDATE processing_jobs SET error_message = ?, attempt_count = attempt_count + 1, updated_at = ? WHERE id = ?
        `).run(message, new Date().toISOString(), jobId);
        await logProcessingJob(database, jobId, "error", message);
        await logActivity(database, user.id, "photo-processing.retry_failed", "processing-job", jobId, {
          projectId: String(row.projectId),
          stage: String(row.stage),
        });
      }
    } else {
      await sendPhotoJobToProcessor(jobId, user.id);
    }
    const updated = await photoJobForOwner(jobId, user.id);
    if (!updated) throw new ApiError(404, "Photo processing job not found.");
    response.json(mapPhotoJob(updated));
  });

  app.patch("/api/photo-jobs/:jobId/approval", requireAuth, async (request, response) => {
    const parsed = photoApprovalInput.safeParse(request.body);
    if (!parsed.success) throw new ApiError(400, "Choose approve or reject.");
    const user = currentUser(response);
    const row = await photoJobForOwner(routeParam(request, "jobId"), user.id);
    if (!row) throw new ApiError(404, "Photo processing job not found.");
    if (row.stage !== "cleaning" || row.status !== "completed" || !row.resultStorageKey) {
      throw new ApiError(409, "Only completed cleaned images can be approved or rejected.");
    }
    const decidedAt = new Date().toISOString();
    await database.prepare(`
      UPDATE processing_jobs SET approval_status = ?, approved_at = ?, updated_at = ? WHERE id = ?
    `).run(parsed.data.status, decidedAt, decidedAt, row.id);
    await database.prepare(`
      UPDATE asset_reviews
      SET status = ?, reviewed_at = ?, reviewed_by = ?, updated_at = ?
      WHERE version_id = ? AND owner_id = ?
    `).run(parsed.data.status, decidedAt, user.id, decidedAt, row.id, user.id);
    if (parsed.data.status === "rejected") {
      await setProjectWorkflowStatus(database, String(row.projectId), "changes-requested");
    } else {
      await setProjectWorkflowStatus(database, String(row.projectId), await projectReviewWorkflowStatus(database, String(row.projectId)));
    }
    await logProcessingJob(database, String(row.id), "info", `Image ${parsed.data.status} by the user.`);
    await logActivity(database, user.id, `photo-processing.${parsed.data.status}`, "processing-job", String(row.id), {
      projectId: String(row.projectId),
      mediaId: String(row.mediaId),
      versionId: String(row.id),
    });
    const updated = await photoJobForOwner(String(row.id), user.id);
    if (!updated) throw new ApiError(404, "Photo processing job not found.");
    response.json(mapPhotoJob(updated));
  });

  app.get("/api/photo-jobs/:jobId/logs", requireAuth, async (request, response) => {
    const user = currentUser(response);
    const row = await photoJobForOwner(routeParam(request, "jobId"), user.id);
    if (!row) throw new ApiError(404, "Photo processing job not found.");
    const logs = await database.prepare(`
      SELECT l.id, l.level, l.message, l.created_at AS createdAt
      FROM processing_job_logs l WHERE l.job_id = ? ORDER BY l.created_at
    `).all(row.id) as ProcessingJobLog[];
    response.json(logs);
  });

  app.get("/api/photo-jobs/:jobId/assets/:role", requireAuth,  async(request, response, next) => {
    const user = currentUser(response);
    const row = await photoJobForOwner(routeParam(request, "jobId"), user.id);
    if (!row) {
      next(new ApiError(404, "Photo processing job not found."));
      return;
    }
    const assetColumn: Record<string, string> = {
      analysis: "analysisStorageKey",
      mask: "maskStorageKey",
      processed: "resultStorageKey",
    };
    const mimeColumn: Record<string, string> = {
      analysis: "analysisMimeType",
      mask: "maskMimeType",
      processed: "resultMimeType",
    };
    const column = assetColumn[routeParam(request, "role")];
    if (!column || !row[column]) {
      next(new ApiError(404, "Photo processing asset not found."));
      return;
    }
    response.set({
      "Content-Type": String(row[mimeColumn[routeParam(request, "role")]]),
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    const stream = storage.openReadStream(String(row[column]));
    stream.on("error", next);
    stream.pipe(response);
  });

  app.get("/api/auth/setup/status", async (_request, response) => {
    const userCount = await database.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number };
    response.json({
      setupRequired: userCount.count === 0,
      setupEnabled: Boolean(setupToken && setupToken.length >= 32),
    });
  });

  app.post("/api/auth/setup", setupLimiter, async (request, response) => {
    if (!setupToken || setupToken.length < 32) {
      throw new ApiError(503, "First-run setup is disabled. Configure a 32-character SETUP_TOKEN and restart.");
    }
    const parsed = setupInput.safeParse(request.body);
    if (!parsed.success) throw new ApiError(400, "Provide a valid email, display name, setup token, and password of at least 12 characters.");
    if (!matchesSetupToken(parsed.data.setupToken, setupToken)) {
      throw new ApiError(403, "The setup token is incorrect.");
    }
    const passwordHash = await createPasswordHash(parsed.data.password);
    const id = randomUUID();
    const now = new Date().toISOString();
    await database.transaction(async () => {
      const currentCount = await database.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number };
      if (currentCount.count > 0) throw new ApiError(409, "Initial setup has already been completed.");
      await database.prepare(`
        INSERT INTO users (id, email, display_name, password_hash, role, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'admin', ?, ?)
      `).run(id, parsed.data.email.toLowerCase(), parsed.data.displayName, passwordHash, now, now);
      await database.prepare("UPDATE projects SET owner_id = ? WHERE owner_id IS NULL").run(id);
      await logActivity(database, id, "account.created", "user", id);
    })();

    const token = await createSession(id);
    setSessionCookie(response, token, secureCookies);
    const user = await database.prepare("SELECT id, email, display_name, role FROM users WHERE id = ?").get(id) as {
      id: string; email: string; display_name: string; role: AuthUser["role"];
    };
    response.status(201).json({ user: safeUser(user) });
  });

  app.post("/api/auth/login", loginLimiter, async (request, response) => {
    const parsed = loginInput.safeParse(request.body);
    if (!parsed.success) throw new ApiError(400, "Enter a valid email and password.");
    const email = parsed.data.email.toLowerCase();
    const row = await database.prepare("SELECT id, email, display_name, password_hash, role FROM users WHERE email = ?")
      .get(email) as {
        id: string; email: string; display_name: string; password_hash: string; role: AuthUser["role"];
      } | undefined;
    const passwordValid = row
      ? await verifyPassword(parsed.data.password, row.password_hash)
      : (await derivePassword(parsed.data.password, Buffer.from("thrayee-studio-dummy-salt")))
        .equals(Buffer.alloc(64));
    if (!row || !passwordValid) throw new ApiError(401, "Email or password is incorrect.");

    const token = await createSession(row.id);
    setSessionCookie(response, token, secureCookies);
    await logActivity(database, row.id, "account.signed_in", "user", row.id);
    response.json({ user: safeUser(row) });
  });

  app.post("/api/auth/logout", async (request, response) => {
    const token = readCookie(request, sessionCookieName);
    if (token) {
      const tokenHash = hashToken(token);
      const session = await database.prepare("SELECT user_id FROM sessions WHERE token_hash = ?")
        .get(tokenHash) as { user_id: string } | undefined;
      await database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
      if (session) await logActivity(database, session.user_id, "account.signed_out", "user", session.user_id);
    }
    clearSessionCookie(response, secureCookies);
    response.json({ ok: true });
  });

  app.get("/api/auth/me", requireAuth, (_request, response) => response.json({ user: currentUser(response) }));

  app.patch("/api/auth/profile", requireAuth, async (request, response) => {
    const parsed = profileInput.safeParse(request.body);
    if (!parsed.success) throw new ApiError(400, "Provide a valid display name and email address.");
    const user = currentUser(response);
    try {
      await database.prepare("UPDATE users SET email = ?, display_name = ?, updated_at = ? WHERE id = ?")
        .run(parsed.data.email.toLowerCase(), parsed.data.displayName, new Date().toISOString(), user.id);
    } catch (error) {
      if (isUniqueConstraint(error)) throw new ApiError(409, "That email address is already in use.");
      throw error;
    }
    await logActivity(database, user.id, "account.profile_updated", "user", user.id);
    response.json({
      user: { ...user, email: parsed.data.email.toLowerCase(), displayName: parsed.data.displayName },
    });
  });

  app.post("/api/auth/password", requireAuth, async (request, response) => {
    const parsed = passwordInput.safeParse(request.body);
    if (!parsed.success) throw new ApiError(400, "The new password must be at least 12 characters.");
    const user = currentUser(response);
    const row = await database.prepare("SELECT password_hash FROM users WHERE id = ?").get(user.id) as { password_hash: string };
    if (!await verifyPassword(parsed.data.currentPassword, row.password_hash)) {
      throw new ApiError(401, "Current password is incorrect.");
    }
    const passwordHash = await createPasswordHash(parsed.data.newPassword);
    const token = readCookie(request, sessionCookieName);
    const tokenHash = token ? hashToken(token) : "";
    await database.transaction(async () => {
      await database.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
        .run(passwordHash, new Date().toISOString(), user.id);
      await database.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").run(user.id, tokenHash);
      await logActivity(database, user.id, "account.password_changed", "user", user.id);
    })();
    response.json({ ok: true });
  });

  app.get("/api/dashboard", requireAuth, async (_request, response) => {
    const user = currentUser(response);
    const scalar = async (sql: string, ...params: unknown[]) => {
      const result = await database.prepare(sql).get(...params) as { count: number };
      return Number(result.count);
    };
    const recentRows = await database.prepare(`${projectQuery()} WHERE p.owner_id = ? AND p.archived_at IS NULL
      GROUP BY p.id ORDER BY p.updated_at DESC LIMIT 5`).all(user.id) as Record<string, unknown>[];
    const metrics: DashboardMetrics = {
      totalProjects: await scalar("SELECT COUNT(*) AS count FROM projects WHERE owner_id = ?", user.id),
      activeProjects: await scalar("SELECT COUNT(*) AS count FROM projects WHERE owner_id = ? AND archived_at IS NULL AND status != 'completed'", user.id),
      uploadedPhotos: await scalar("SELECT COUNT(*) AS count FROM media m JOIN projects p ON p.id = m.project_id WHERE p.owner_id = ?", user.id),
      processingJobs: await scalar(`
        SELECT COUNT(*) AS count FROM processing_jobs j JOIN projects p ON p.id = j.project_id
        WHERE p.owner_id = ? AND j.status IN ('queued', 'running')
      `, user.id),
      pendingApprovals: await scalar(`
        SELECT COUNT(*) AS count FROM asset_reviews r
        WHERE r.owner_id = ? AND r.status IN ('pending', 'changes_requested')
          AND r.version_number = (
            SELECT MAX(latest.version_number) FROM asset_reviews latest WHERE latest.family_id = r.family_id
          )
      `, user.id) + await scalar(`
        SELECT COUNT(*) AS count FROM approvals a JOIN projects p ON p.id = a.project_id
        WHERE p.owner_id = ? AND a.status = 'pending'
      `, user.id),
      completedProjects: await scalar("SELECT COUNT(*) AS count FROM projects WHERE owner_id = ? AND archived_at IS NULL AND status = 'completed'", user.id),
      recentProjects: recentRows.map(mapProject),
    };
    response.json(metrics);
  });

  app.get("/api/projects", requireAuth, async (request, response) => {
    const user = currentUser(response);
    const query = typeof request.query.q === "string" ? request.query.q.trim().slice(0, 120) : "";
    const status = request.query.status;
    const category = request.query.category;
    const archived = request.query.archived === "true";
    if (status !== undefined && !["planning", "in-progress", "completed"].includes(String(status))) {
      throw new ApiError(400, "Invalid project status filter.");
    }
    if (category !== undefined && !categories.includes(String(category) as typeof categories[number])) {
      throw new ApiError(400, "Invalid project category filter.");
    }
    const where = ["p.owner_id = ?", archived ? "p.archived_at IS NOT NULL" : "p.archived_at IS NULL"];
    const params: unknown[] = [user.id];
    if (status) { where.push("p.status = ?"); params.push(status); }
    if (category) { where.push("p.category = ?"); params.push(category); }
    if (query) {
      where.push("(p.name LIKE ? OR p.client_name LIKE ? OR p.location LIKE ?)");
      const searchTerm = `%${query}%`;
      params.push(searchTerm, searchTerm, searchTerm);
    }
    const rows = await database.prepare(`${projectQuery()} WHERE ${where.join(" AND ")}
      GROUP BY p.id ORDER BY p.updated_at DESC`).all(...params) as Record<string, unknown>[];
    response.json(rows.map(mapProject));
  });

  app.post("/api/projects", requireAuth, async (request, response) => {
    const parsed = projectInput.safeParse(request.body);
    if (!parsed.success) throw new ApiError(400, "Check the project details and try again.");
    const user = currentUser(response);
    const id = randomUUID();
    const now = new Date().toISOString();
    const value = parsed.data;
    await database.prepare(`
      INSERT INTO projects (id, owner_id, name, client_name, location, category, status, description, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, user.id, value.name, value.clientName, value.location, value.category, value.status, value.description, now, now);
    await logActivity(database, user.id, "project.created", "project", id);
    response.status(201).json({
      id, ...value, workflowStatus: "draft", createdAt: now, updatedAt: now,
      archivedAt: null, coverMediaId: null, mediaCount: 0,
    } satisfies Project);
  });

  app.get("/api/projects/:projectId", requireAuth, async (request, response) => {
    const user = currentUser(response);
    const row = await database.prepare(`${projectQuery()} WHERE p.id = ? AND p.owner_id = ? GROUP BY p.id`)
      .get(routeParam(request, "projectId"), user.id) as Record<string, unknown> | undefined;
    if (!row) throw new ApiError(404, "Project not found.");
    response.json(mapProject(row));
  });

  app.patch("/api/projects/:projectId", requireAuth, async (request, response) => {
    const parsed = projectUpdate.safeParse(request.body);
    if (!parsed.success) throw new ApiError(400, "Provide at least one valid project detail to update.");
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    const project = await database.prepare("SELECT id FROM projects WHERE id = ? AND owner_id = ?")
      .get(projectId, user.id);
    if (!project) throw new ApiError(404, "Project not found.");
    if (parsed.data.coverMediaId) {
      const cover = await database.prepare("SELECT 1 FROM media WHERE id = ? AND project_id = ?")
        .get(parsed.data.coverMediaId, projectId);
      if (!cover) throw new ApiError(400, "The cover photo must belong to this project.");
    }
    const columnNames: Record<string, string> = {
      name: "name",
      clientName: "client_name",
      location: "location",
      category: "category",
      status: "status",
      description: "description",
      coverMediaId: "cover_media_id",
    };
    const entries = Object.entries(parsed.data) as [keyof typeof columnNames, unknown][];
    const updates = entries.map(([key]) => `${columnNames[key]} = ?`);
    const values = entries.map(([, value]) => value);
    await database.prepare(`UPDATE projects SET ${updates.join(", ")}, updated_at = ? WHERE id = ? AND owner_id = ?`)
      .run(...values, new Date().toISOString(), projectId, user.id);
    await logActivity(database, user.id, "project.updated", "project", projectId);
    const row = await database.prepare(`${projectQuery()} WHERE p.id = ? AND p.owner_id = ? GROUP BY p.id`)
      .get(projectId, user.id) as Record<string, unknown>;
    response.json(mapProject(row));
  });

  app.post("/api/projects/:projectId/archive", requireAuth, async (request, response) => {
    const parsed = z.object({ archived: z.boolean() }).safeParse(request.body);
    if (!parsed.success) throw new ApiError(400, "Choose whether to archive or restore this project.");
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    const now = new Date().toISOString();
    const result = await database.prepare(`
      UPDATE projects SET archived_at = ?, updated_at = ? WHERE id = ? AND owner_id = ?
    `).run(parsed.data.archived ? now : null, now, projectId, user.id);
    if (result.changes === 0) throw new ApiError(404, "Project not found.");
    await logActivity(database, user.id, parsed.data.archived ? "project.archived" : "project.restored", "project", projectId);
    response.json({ ok: true, archived: parsed.data.archived });
  });

  const upload = multer({
    storage: multer.diskStorage({
      destination: (_request, _file, callback) => callback(null, stagingDirectory),
      filename: (_request, _file, callback) => callback(null, randomUUID()),
    }),
    limits: { fileSize: maxUploadBytes, files: maxImagesPerProject, fields: 0 },
  }).array("files", maxImagesPerProject);

  app.post("/api/projects/:projectId/media", requireAuth, async (request, response, next) => {
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    const project = await database.prepare("SELECT id FROM projects WHERE id = ? AND owner_id = ? AND archived_at IS NULL")
      .get(projectId, user.id);
    if (!project) {
      next(new ApiError(404, "Active project not found."));
      return;
    }
    upload(request, response, async (uploadError) => {
      const files = Array.isArray(request.files) ? request.files as Express.Multer.File[] : [];
      if (uploadError) {
        try {
          await Promise.all(files.map( async(file) => await removeIfPresent(file.path)));
        } catch (cleanupError) {
          next(cleanupError);
          return;
        }
        const status = uploadError instanceof multer.MulterError
          ? uploadError.code === "LIMIT_FILE_SIZE" ? 413 : 400
          : 500;
        next(status === 500 ? uploadError : new ApiError(status, status === 413
          ? `Each image must be smaller than ${Math.floor(maxUploadBytes / 1024 / 1024)} MB.`
          : "Choose between 1 and 30 images."));
        return;
      }
      if (files.length === 0) {
        next(new ApiError(400, "Choose at least one image."));
        return;
      }

      const storedKeys: string[] = [];
      try {
        const count = await database.prepare("SELECT COUNT(*) AS count FROM media WHERE project_id = ?")
          .get(projectId) as { count: number };
        if (count.count + files.length > maxImagesPerProject) {
          throw new ApiError(413, `A project can contain at most ${maxImagesPerProject} photos.`);
        }

        const seenHashes = new Set<string>();
        const records: Array<MediaItem & { storageKey: string }> = [];
        for (const file of files) {
          const detectedType = await fileTypeFromFile(file.path);
          const extension = detectedType ? acceptedImageTypes.get(detectedType.mime) : undefined;
          if (!detectedType || !extension) {
            throw new ApiError(415, "Only JPEG, PNG, and WebP images are supported.");
          }
          let dimensions: { width?: number; height?: number };
          try {
            dimensions = imageSize(await readFile(file.path));
          } catch {
            throw new ApiError(415, "An image could not be decoded. Remove it and try again.");
          }
          if (!dimensions.width || !dimensions.height || dimensions.width * dimensions.height > maxImagePixels) {
            throw new ApiError(413, "An image exceeds the supported pixel dimensions.");
          }
          const sha256 = await sha256File(file.path);
          const duplicateInProject = await database.prepare("SELECT 1 FROM media WHERE project_id = ? AND sha256 = ?")
            .get(projectId, sha256);
          if (duplicateInProject || seenHashes.has(sha256)) {
            throw new ApiError(409, `${file.originalname} is already in this project.`);
          }
          seenHashes.add(sha256);
          records.push({
            id: randomUUID(),
            projectId,
            originalName: safeOriginalName(file.originalname),
            mimeType: detectedType.mime,
            sizeBytes: file.size,
            sha256,
            width: dimensions.width,
            height: dimensions.height,
            createdAt: new Date().toISOString(),
            uploadStatus: "stored",
            storageKey: `${randomUUID()}.${extension}`,
          });
        }

        for (let index = 0; index < files.length; index += 1) {
          await storage.putFile(files[index].path, records[index].storageKey);
          storedKeys.push(records[index].storageKey);
        }

        await database.transaction(async () => {
          const currentCount = await database.prepare("SELECT COUNT(*) AS count FROM media WHERE project_id = ?")
            .get(projectId) as { count: number };
          if (currentCount.count + records.length > maxImagesPerProject) {
            throw new ApiError(413, `A project can contain at most ${maxImagesPerProject} photos.`);
          }
          const insert = database.prepare(`
            INSERT INTO media (id, project_id, original_name, storage_key, mime_type, size_bytes, sha256, created_at, width, height)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM media WHERE project_id = ? AND sha256 = ?)
          `);
          for (const item of records) {
            const result = await insert.run(
              item.id, item.projectId, item.originalName, item.storageKey, item.mimeType,
              item.sizeBytes, item.sha256, item.createdAt, item.width, item.height, item.projectId, item.sha256,
            );
            if (result.changes !== 1) throw new ApiError(409, `${item.originalName} is already in this project.`);
            await createAssetReview(database, {
              projectId: item.projectId,
              ownerId: user.id,
              assetType: "photo-original",
              assetId: item.id,
              versionId: item.id,
              familyId: `photo-original:${item.id}`,
              storageKey: item.storageKey,
              filename: item.originalName,
              mimeType: item.mimeType,
              sizeBytes: item.sizeBytes,
              width: item.width,
              height: item.height,
              metadata: { sha256: item.sha256 },
              createdAt: item.createdAt,
            });
          }
          await database.prepare("UPDATE projects SET cover_media_id = COALESCE(cover_media_id, ?), updated_at = ? WHERE id = ?")
            .run(records[0].id, new Date().toISOString(), projectId);
          await setProjectWorkflowStatus(database, projectId, "uploaded");
          await logActivity(database, user.id, "media.uploaded", "project", projectId, { count: records.length });
        })();
        response.status(201).json(records.map((item) => ({
          id: item.id,
          projectId: item.projectId,
          originalName: item.originalName,
          mimeType: item.mimeType,
          sizeBytes: item.sizeBytes,
          sha256: item.sha256,
          width: item.width,
          height: item.height,
          createdAt: item.createdAt,
          uploadStatus: item.uploadStatus,
        })));
      } catch (error) {
        try {
          await Promise.all([
            ...files.map( async(file) => await removeIfPresent(file.path)),
            ...storedKeys.map((key) => storage.delete(key)),
          ]);
        } catch (cleanupError) {
          next(cleanupError);
          return;
        }
        if (error instanceof ApiError) {
          response.status(error.status).json({ error: error.message });
          return;
        }
        next(error);
      }
    });
  });

  app.get("/api/projects/:projectId/media", requireAuth, async (request, response) => {
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    const exists = await database.prepare("SELECT 1 FROM projects WHERE id = ? AND owner_id = ?")
      .get(projectId, user.id);
    if (!exists) throw new ApiError(404, "Project not found.");
    const rows = await database.prepare(`
      SELECT m.id, m.project_id AS projectId, m.original_name AS originalName,
        m.mime_type AS mimeType, m.size_bytes AS sizeBytes, m.sha256,
        m.width, m.height, m.created_at AS createdAt,
        EXISTS(SELECT 1 FROM processing_jobs j WHERE j.media_id = m.id) AS isProcessing
      FROM media m WHERE m.project_id = ? ORDER BY m.created_at DESC
    `).all(projectId) as MediaItem[];
    response.json(rows.map((item) => ({
      ...item,
      uploadStatus: "stored" as const,
      isProcessing: Boolean(item.isProcessing),
    })));
  });

  app.get("/api/media", requireAuth, async (_request, response) => {
    const user = currentUser(response);
    const rows = await database.prepare(`
      SELECT m.id, m.project_id AS projectId, m.original_name AS originalName,
        m.mime_type AS mimeType, m.size_bytes AS sizeBytes, m.sha256,
        m.width, m.height, m.created_at AS createdAt, p.name AS projectName
      FROM media m JOIN projects p ON p.id = m.project_id
      WHERE p.owner_id = ? ORDER BY m.created_at DESC
    `).all(user.id) as MediaItem[];
    response.json(rows.map((item) => ({ ...item, uploadStatus: "stored" as const })));
  });

  app.delete("/api/media/:mediaId", requireAuth, async (request, response) => {
    const user = currentUser(response);
    const mediaId = routeParam(request, "mediaId");
    const row = await database.prepare(`
      SELECT m.id, m.storage_key AS storageKey, m.project_id AS projectId
      FROM media m JOIN projects p ON p.id = m.project_id
      WHERE m.id = ? AND p.owner_id = ?
    `).get(mediaId, user.id) as { id: string; storageKey: string; projectId: string } | undefined;
    if (!row) throw new ApiError(404, "Photo not found.");
    const job = await database.prepare("SELECT 1 FROM processing_jobs WHERE media_id = ? LIMIT 1").get(row.id);
    if (job) throw new ApiError(409, "This photo is attached to a processing job and can no longer be deleted.");
    const videoJob = await database.prepare("SELECT 1 FROM video_job_photo_sources WHERE media_id = ? LIMIT 1").get(row.id);
    if (videoJob) throw new ApiError(409, "This photo is attached to a video job and can no longer be deleted.");

    const stagedKey = `${randomUUID()}.deleted`;
    await storage.move(row.storageKey, stagedKey);
    try {
      await database.transaction(async () => {
        if (await database.prepare("SELECT 1 FROM processing_jobs WHERE media_id = ? LIMIT 1").get(row.id)) {
          throw new ApiError(409, "This photo is attached to a processing job and can no longer be deleted.");
        }
        if (await database.prepare("SELECT 1 FROM video_job_photo_sources WHERE media_id = ? LIMIT 1").get(row.id)) {
          throw new ApiError(409, "This photo is attached to a video job and can no longer be deleted.");
        }
        await database.prepare("DELETE FROM asset_reviews WHERE version_id = ?").run(row.id);
        await database.prepare("DELETE FROM media WHERE id = ?").run(row.id);
        await database.prepare(`
          UPDATE projects
          SET cover_media_id = (SELECT id FROM media WHERE project_id = ? ORDER BY created_at DESC LIMIT 1),
              updated_at = ?
          WHERE id = ?
        `).run(row.projectId, new Date().toISOString(), row.projectId);
        await logActivity(database, user.id, "media.deleted", "media", row.id, { projectId: row.projectId });
      })();
    } catch (error) {
      await storage.move(stagedKey, row.storageKey);
      if (error instanceof ApiError) {
        response.status(error.status).json({ error: error.message });
        return;
      }
      throw error;
    }
    await storage.delete(stagedKey);
    response.json({ ok: true });
  });

  app.get("/api/media/:mediaId/original", requireAuth, async (request, response, next) => {
    const user = currentUser(response);
    const mediaId = routeParam(request, "mediaId");
    const row = await database.prepare(`
      SELECT m.storage_key AS storageKey, m.mime_type AS mimeType
      FROM media m JOIN projects p ON p.id = m.project_id
      WHERE m.id = ? AND p.owner_id = ?
    `).get(mediaId, user.id) as { storageKey: string; mimeType: string } | undefined;
    if (!row) {
      next(new ApiError(404, "Photo not found."));
      return;
    }
    response.set({
      "Content-Type": row.mimeType,
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    const stream = storage.openReadStream(row.storageKey);
    stream.on("error", next);
    stream.pipe(response);
  });

  app.use("/api/creative", createCreativeRouter({
    database,
    storage,
    stagingDirectory,
    requireAuth,
    currentUser,
    textProvider,
  }));
  app.use("/api/video", createVideoRouter({
    database,
    storage,
    stagingDirectory,
    maxUploadBytes: maxVideoUploadBytes,
    requireAuth,
    currentUser,
    provider: videoProcessor,
    audioProvider,
  }));
  if (socialPublishing) {
    app.use("/api/social", createSocialPublishingRouter({
      service: socialPublishing,
      requireAuth,
      currentUser,
    }));
    if (process.env.NODE_ENV === "production") {
      const runScheduledSocialPosts = () => {
        void socialPublishing.processDueScheduledPosts().then(({ failed }) => {
          if (failed > 0) console.error(`Scheduled social publishing had ${failed} failed attempt(s).`);
        }).catch((error: unknown) => {
          console.error("Scheduled social publishing worker failed:", error);
        });
      };
      const scheduledSocialPostsTimer = setInterval(runScheduledSocialPosts, 60_000);
      scheduledSocialPostsTimer.unref();
      runScheduledSocialPosts();
    }
  }
  app.use("/api/workflow", createWorkflowRouter({
    database,
    storage,
    requireAuth,
    currentUser,
  }));

  const errorHandler: ErrorRequestHandler = (error, _request, response, next) => {
    void next;
    if (response.headersSent) return;
    if (error instanceof ApiError) {
      response.status(error.status).json({ error: error.message });
      return;
    }
    console.error("API request failed:", error);
    response.status(500).json({ error: "The request could not be completed. Check the server logs." });
  };
  app.use(errorHandler);

  return app;
}

function safeOriginalName(name: string): string {
  const base = path.basename(name.replace(/\\/g, "/")).replace(/\p{Cc}/gu, "").trim();
  return (base || "upload").slice(0, 255);
}
