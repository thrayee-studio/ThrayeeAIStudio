import express, { type ErrorRequestHandler } from "express";
import { fileTypeFromBuffer, fileTypeFromFile } from "file-type";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { constants, mkdirSync } from "node:fs";
import { access, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { VideoJobStatus } from "../server/types.js";
import type { VideoWorkerSubmission } from "../server/video-processing.js";
import type { VideoRenderer } from "./ffmpeg.js";
import type { WanVideoInput, WanVideoProvider } from "./runpod.js";
import type { DatabaseClient } from "../server/database-client.js";

const storageKeySchema = z.string().regex(/^[A-Za-z0-9._-]+$/).refine((value) => value !== "." && value !== "..");
const presetSchema = z.enum(["instagram-reels", "youtube-shorts", "youtube-video", "square"]);
const settingsSchema = z.object({
  preset: presetSchema,
  transition: z.enum(["cut", "fade"]),
  stabilize: z.boolean(),
  exposure: z.number().min(-1).max(1),
  contrast: z.number().min(0.5).max(1.5),
  saturation: z.number().min(0.5).max(1.5),
  musicVolume: z.number().min(0).max(1),
  voiceoverVolume: z.number().min(0).max(1),
  includeSourceAudio: z.boolean(),
  sourceAudioVolume: z.number().min(0).max(1),
  cleanAudio: z.boolean(),
  normalizeAudio: z.boolean(),
  subtitleSrt: z.string().max(24_000),
  textOverlay: z.string().max(180),
  textPosition: z.enum(["top", "center", "bottom"]),
  includeBrandLogo: z.boolean(),
  logoPosition: z.enum(["top-left", "top-right", "bottom-left", "bottom-right"]),
}).strict();
const renderSubmissionSchema = z.object({
  id: z.string().uuid(),
  type: z.literal("render"),
  outputKey: storageKeySchema,
  input: z.object({
    clips: z.array(z.object({
      storageKey: storageKeySchema,
      sourceType: z.enum(["video", "image"]),
      startSeconds: z.number().min(0).max(600),
      endSeconds: z.number().min(0.25).max(600),
    }).strict()).min(1).max(8),
    musicStorageKey: storageKeySchema.nullable(),
    voiceoverStorageKey: storageKeySchema.nullable(),
    logoStorageKey: storageKeySchema.nullable(),
    settings: settingsSchema,
  }).strict(),
}).strict().superRefine((job, context) => {
  for (const [index, clip] of job.input.clips.entries()) {
    if (clip.storageKey === job.outputKey) {
      context.addIssue({ code: "custom", path: ["input", "clips", index], message: "Output storage must not overlap input assets." });
    }
    if (clip.endSeconds <= clip.startSeconds) {
      context.addIssue({ code: "custom", path: ["input", "clips", index], message: "Invalid trim range." });
    }
    if (job.input.settings.transition === "fade" && clip.endSeconds - clip.startSeconds < 1) {
      context.addIssue({ code: "custom", path: ["input", "clips", index], message: "Fade clips must be at least one second." });
    }
  }
  if (job.input.musicStorageKey === job.outputKey
    || job.input.voiceoverStorageKey === job.outputKey
    || job.input.logoStorageKey === job.outputKey) {
    context.addIssue({ code: "custom", path: ["outputKey"], message: "Output storage must not overwrite an input asset." });
  }
});
const generationSubmissionSchema = z.object({
  id: z.string().uuid(),
  type: z.literal("image-to-video"),
  outputKey: storageKeySchema,
  input: z.object({
    sourceStorageKey: storageKeySchema,
    prompt: z.string().min(1).max(2500),
    motion: z.enum(["slow-reveal", "gentle-pan", "foliage-water"]),
    durationSeconds: z.number().int().min(3).max(5),
    preset: presetSchema,
  }).strict(),
}).strict().superRefine((job, context) => {
  if (job.outputKey === job.input.sourceStorageKey) {
    context.addIssue({ code: "custom", path: ["outputKey"], message: "Output storage must not overwrite the source image." });
  }
});
const jobSubmissionSchema = z.discriminatedUnion("type", [renderSubmissionSchema, generationSubmissionSchema]);
const allowedImageTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
const maxSourceImageBytes = 30 * 1024 * 1024;
const maxGeneratedVideoBytes = 120 * 1024 * 1024;

interface WorkerJobRow {
  id: string;
  type: "render" | "image-to-video";
  status: VideoJobStatus;
  progress: number;
  attempt_count: number;
  remote_job_id: string | null;
  request_json: string;
  output_key: string;
  error_message: string | null;
  model_name: string | null;
  model_version: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface VideoServiceOptions {
  database: DatabaseClient;
  storagePath: string;
  token: string;
  renderer?: VideoRenderer;
  generationProvider?: WanVideoProvider;
  retryLimit?: number;
  maxConcurrentJobs?: number;
}

class VideoWorkerError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "VideoWorkerError";
  }
}

function secureEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

export async function createVideoServiceApp({
  database,
  storagePath,
  token,
  renderer,
  generationProvider,
  retryLimit = 2,
  maxConcurrentJobs = 1,
}: VideoServiceOptions) {
  const app = express();
  const storageDirectory = path.resolve(storagePath);
  if (typeof token !== "string" || token.trim() !== token || token.length < 32) {
    throw new Error("Video worker token must contain at least 32 characters.");
  }
  const redactSecrets = (message: string) => [token, process.env.VIDEO_RUNPOD_API_KEY ?? ""]
    .filter(Boolean)
    .reduce((safe, secret) => safe.split(secret).join("[redacted]"), message)
    .slice(0, 1000);
  if (!Number.isSafeInteger(retryLimit) || retryLimit < 1
    || !Number.isSafeInteger(maxConcurrentJobs) || maxConcurrentJobs < 1) {
    throw new Error("Video worker retry and concurrency limits must be positive whole numbers.");
  }
  mkdirSync(storageDirectory, { recursive: true });
  database.exec?.(`
    CREATE TABLE IF NOT EXISTS video_worker_jobs (
      id TEXT PRIMARY KEY NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('render', 'image-to-video')),
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
      progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      remote_job_id TEXT,
      request_json TEXT NOT NULL CHECK (json_valid(request_json)),
      output_key TEXT NOT NULL,
      error_message TEXT,
      model_name TEXT,
      model_version TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS video_worker_queue_idx ON video_worker_jobs(status, created_at);
    CREATE TABLE IF NOT EXISTS video_worker_logs (
      id TEXT PRIMARY KEY NOT NULL,
      job_id TEXT NOT NULL REFERENCES video_worker_jobs(id) ON DELETE CASCADE,
      level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error')),
      message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS video_worker_logs_job_idx ON video_worker_logs(job_id, created_at);
  `);
  if (database.pragma) database.pragma("foreign_keys = ON");

  app.disable("x-powered-by");
  app.use((request, response, next) => {
    response.set("Cache-Control", "no-store");
    const authorization = request.get("authorization") ?? "";
    const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (!secureEqual(supplied, token)) {
      response.status(401).json({ error: "Video worker authentication failed." });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "2mb" }));

  const resolveKey = (key: string) => path.join(storageDirectory, key);
  const getJob = async (id: string) => await database.prepare("SELECT * FROM video_worker_jobs WHERE id = ?")
    .get(id) as WorkerJobRow | undefined;
  const log = async (id: string, level: "info" | "warning" | "error", message: string) => {
    await database.prepare(`
      INSERT INTO video_worker_logs (id, job_id, level, message, created_at) VALUES (?, ?, ?, ?, ?)
    `).run(randomUUID(), id, level, message.slice(0, 1000), new Date().toISOString());
  };
  const queue: string[] = [];
  const active = new Set<string>();
  const enqueue = (id: string) => {
    if (queue.includes(id) || active.has(id)) return;
    queue.push(id);
    void drain().catch((error: unknown) => console.error("Video queue drain failed:", error));
  };
  const updateProgress = async (id: string, progress: number, message?: string) => {
    await database.prepare("UPDATE video_worker_jobs SET progress = ?, updated_at = ? WHERE id = ?")
      .run(Math.max(0, Math.min(99, Math.trunc(progress))), new Date().toISOString(), id);
    if (message) await log(id, "info", message);
  };

  const validateOutput = async (job: WorkerJobRow) => {
    const outputPath = resolveKey(job.output_key);
    const info = await stat(outputPath);
    if (!info.isFile() || info.size === 0 || info.size > maxGeneratedVideoBytes) {
      throw new VideoWorkerError(413, "Rendered video is empty or exceeds the 120 MB output limit.");
    }
    const detected = await fileTypeFromFile(outputPath);
    if (detected?.mime !== "video/mp4") throw new VideoWorkerError(502, "Video worker output is not a verified MP4 file.");
  };

  const runGeneration = async (job: WorkerJobRow, submission: Extract<VideoWorkerSubmission, { type: "image-to-video" }>) => {
    if (!generationProvider?.configured) throw new VideoWorkerError(503, "Image-to-video provider is not configured on the separate worker.");
    const imagePath = resolveKey(submission.input.sourceStorageKey);
    const imageInfo = await stat(imagePath);
    if (!imageInfo.isFile() || imageInfo.size > maxSourceImageBytes) {
      throw new VideoWorkerError(413, "The selected source image exceeds the 30 MB generation limit.");
    }
    const image = await readFile(imagePath);
    const imageType = await fileTypeFromBuffer(image);
    if (!imageType || !allowedImageTypes.has(imageType.mime)) {
      throw new VideoWorkerError(415, "The selected generation source is not a supported image.");
    }
    let remoteId = job.remote_job_id;
    if (!remoteId) {
      const request: WanVideoInput = {
        jobId: job.id,
        model: generationProvider.model,
        imageBase64: image.toString("base64"),
        mimeType: imageType.mime,
        prompt: submission.input.prompt,
        motion: submission.input.motion,
        durationSeconds: submission.input.durationSeconds,
        preset: submission.input.preset,
      };
      remoteId = await generationProvider.submit(request);
      await database.prepare(`
        UPDATE video_worker_jobs SET remote_job_id = ?, status = 'running', progress = 5, updated_at = ? WHERE id = ?
      `).run(remoteId, new Date().toISOString(), job.id);
      await log(job.id, "info", `Submitted to the configured ${generationProvider.model} RunPod endpoint.`);
    }
    const deadline = Date.now() + 30 * 60 * 1000;
    while (Date.now() < deadline) {
      const remote = await generationProvider.getStatus(remoteId);
      if (remote.status === "failed") throw new VideoWorkerError(502, remote.error || "Image-to-video generation failed.");
      if (remote.status === "completed") {
        const output = remote.output;
        if (!output || output.videoMimeType !== "video/mp4"
          || output.videoBase64.length > Math.ceil(maxGeneratedVideoBytes * 4 / 3) + 8
          || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(output.videoBase64)) {
          throw new VideoWorkerError(502, "Image-to-video provider returned an invalid MP4 result.");
        }
        const bytes = Buffer.from(output.videoBase64, "base64");
        const detected = await fileTypeFromBuffer(bytes);
        if (bytes.length > maxGeneratedVideoBytes || detected?.mime !== "video/mp4") {
          throw new VideoWorkerError(502, "Image-to-video provider output failed MP4 signature validation.");
        }
        await unlink(resolveKey(job.output_key)).catch(() => undefined);
        await writeFile(resolveKey(job.output_key), bytes, { flag: "wx" });
        await database.prepare(`
          UPDATE video_worker_jobs SET model_name = ?, model_version = ? WHERE id = ?
        `).run(output.modelName ?? generationProvider.model, output.modelVersion ?? null, job.id);
        return;
      }
      await updateProgress(job.id, remote.status === "running" ? 30 : 10);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
    }
    throw new VideoWorkerError(504, "Image-to-video generation exceeded the 30-minute worker timeout.");
  };

  const scheduleRetry = async (id: string, attempt: number, message: string) => {
    const delay = Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt - 1));
    await database.prepare(`
      UPDATE video_worker_jobs SET status = 'queued', error_message = ?, remote_job_id = NULL, updated_at = ? WHERE id = ?
    `).run(message, new Date().toISOString(), id);
    await log(id, "warning", `Attempt ${attempt} failed; retry scheduled.`);
    setTimeout(() => enqueue(id), delay);
  };
  const processJob = async (id: string) => {
    const job = await getJob(id);
    if (!job || !["queued", "running"].includes(job.status)) return;
    const submission = jobSubmissionSchema.parse(JSON.parse(job.request_json)) as VideoWorkerSubmission;
    if (submission.type === "render" && !renderer) {
      const message = "FFmpeg renderer is not configured. Install FFmpeg on the separate video worker.";
      await database.prepare("UPDATE video_worker_jobs SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?")
        .run(message, new Date().toISOString(), id);
      await log(id, "error", message);
      return;
    }
    if (submission.type === "image-to-video" && !generationProvider?.configured) {
      const message = "Image-to-video generation is disabled. Configure VIDEO_RUNPOD_API_KEY and VIDEO_RUNPOD_ENDPOINT_ID on the worker.";
      await database.prepare("UPDATE video_worker_jobs SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?")
        .run(message, new Date().toISOString(), id);
      await log(id, "error", message);
      return;
    }
    const resumesRemoteGeneration = submission.type === "image-to-video" && Boolean(job.remote_job_id);
    const attempt = job.attempt_count + (job.status === "queued" || !resumesRemoteGeneration ? 1 : 0);
    if (attempt > retryLimit) {
      const message = "Video job exhausted its configured attempt limit during worker recovery.";
      const now = new Date().toISOString();
      await database.prepare(`
        UPDATE video_worker_jobs SET status = 'failed', error_message = ?, completed_at = ?, updated_at = ? WHERE id = ?
      `).run(message, now, now, id);
      await log(id, "error", message);
      return;
    }
    await database.prepare(`
      UPDATE video_worker_jobs SET status = 'running', attempt_count = ?, error_message = NULL, updated_at = ? WHERE id = ?
    `).run(attempt, new Date().toISOString(), id);
    await log(id, "info", submission.type === "render" ? "FFmpeg render started on the video worker." : "Image-to-video generation started.");
    try {
      if (submission.type === "render" && renderer) {
        await renderer.render(submission,  async(value, message) => await updateProgress(id, value, message));
      } else if (submission.type === "image-to-video") {
        await runGeneration(job, submission);
      }
      const latest = await getJob(id);
      if (!latest) throw new VideoWorkerError(404, "Video worker job disappeared during processing.");
      await validateOutput(latest);
      const now = new Date().toISOString();
      await database.prepare(`
        UPDATE video_worker_jobs SET status = 'completed', progress = 100, error_message = NULL,
          completed_at = ?, updated_at = ? WHERE id = ?
      `).run(now, now, id);
      await log(id, "info", "MP4 output verified and ready for review.");
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : "Video processing failed unexpectedly.");
      const latest = await getJob(id);
      if (latest && latest.attempt_count < retryLimit) {
        await unlink(resolveKey(latest.output_key)).catch(() => undefined);
        await scheduleRetry(id, latest.attempt_count, message);
        return;
      }
      const now = new Date().toISOString();
      await database.prepare(`
        UPDATE video_worker_jobs SET status = 'failed', error_message = ?, updated_at = ?, completed_at = ? WHERE id = ?
      `).run(message.slice(0, 1000), now, now, id);
      await log(id, "error", message);
    }
  };
  const drain = async () => {
    while (active.size < maxConcurrentJobs && queue.length > 0) {
      const id = queue.shift();
      if (!id || active.has(id)) continue;
      active.add(id);
      void processJob(id).catch((error: unknown) => {
        console.error("Video job processing failed:", error);
      }).finally(() => {
        active.delete(id);
        void drain().catch((error: unknown) => console.error("Video queue drain failed:", error));
      });
    }
  };
  for (const row of await database.prepare("SELECT id FROM video_worker_jobs WHERE status IN ('queued', 'running')").all() as Array<{ id: string }>) {
    enqueue(row.id);
  }

  app.get("/health", async (_request, response, next) => {
    try {
      await database.prepare("SELECT 1").get();
      await access(storageDirectory, constants.R_OK | constants.W_OK);
      response.json({ status: "ok" });
    } catch (error) {
      next(error);
    }
  });
  app.get("/v1/status", async (_request, response) => {
    const renderConfigured = renderer ? await renderer.isConfigured() : false;
    response.json({
      renderConfigured,
      generationConfigured: Boolean(generationProvider?.configured),
      generationModel: generationProvider?.model ?? null,
      message: renderConfigured
        ? generationProvider?.configured
          ? "FFmpeg rendering and image-to-video generation are configured on the separate worker."
          : "FFmpeg rendering is configured. Image-to-video is disabled until a provider endpoint is added."
        : "FFmpeg is not available on the separate video worker.",
    });
  });
  app.post("/v1/jobs", async (request, response) => {
    const parsed = jobSubmissionSchema.safeParse(request.body);
    if (!parsed.success) throw new VideoWorkerError(400, "Provide valid video job input.");
    const existing = await getJob(parsed.data.id);
    const requestJson = JSON.stringify(parsed.data);
    if (existing) {
      if (existing.request_json !== requestJson) throw new VideoWorkerError(409, "That video job ID is already in use.");
      response.status(200).json({ id: existing.id, status: existing.status });
      return;
    }
    const queued = await database.prepare("SELECT COUNT(*) AS count FROM video_worker_jobs WHERE status IN ('queued', 'running')")
      .get() as { count: number };
    if (queued.count >= 100) throw new VideoWorkerError(429, "Video worker queue is full. Try again after a job completes.");
    const now = new Date().toISOString();
    await database.prepare(`
      INSERT INTO video_worker_jobs (id, type, status, progress, attempt_count, request_json, output_key, created_at, updated_at)
      VALUES (?, ?, 'queued', 0, 0, ?, ?, ?, ?)
    `).run(parsed.data.id, parsed.data.type, requestJson, parsed.data.outputKey, now, now);
    await log(parsed.data.id, "info", "Video job accepted into the persistent worker queue.");
    await enqueue(parsed.data.id);
    response.status(202).json({ id: parsed.data.id, status: "queued" });
  });
  app.get("/v1/jobs/:jobId",  async(request, response) => {
    const job = await getJob(request.params.jobId);
    if (!job) throw new VideoWorkerError(404, "Video job not found.");
    response.json({
      id: job.id,
      status: job.status,
      progress: job.progress,
      attemptCount: job.attempt_count,
      error: job.error_message ?? undefined,
      resultKey: job.status === "completed" ? job.output_key : undefined,
      modelName: job.model_name ?? undefined,
      modelVersion: job.model_version ?? undefined,
    });
  });
  app.get("/v1/jobs/:jobId/logs", async (request, response) => {
    if (!await getJob(request.params.jobId)) throw new VideoWorkerError(404, "Video job not found.");
    response.json(await database.prepare(`
      SELECT id, level, message, created_at AS createdAt
      FROM video_worker_logs WHERE job_id = ? ORDER BY created_at
    `).all(request.params.jobId));
  });
  app.post("/v1/jobs/:jobId/retry", async (request, response) => {
    const job = await getJob(request.params.jobId);
    if (!job) throw new VideoWorkerError(404, "Video job not found.");
    if (job.status !== "failed") throw new VideoWorkerError(409, "Only failed video jobs can be retried.");
    await database.prepare(`
      UPDATE video_worker_jobs SET status = 'queued', progress = 0, attempt_count = 0,
        remote_job_id = NULL, error_message = NULL, completed_at = NULL, updated_at = ? WHERE id = ?
    `).run(new Date().toISOString(), job.id);
    await log(job.id, "info", "Retry requested by the studio.");
    await enqueue(job.id);
    response.json({ id: job.id, status: "queued" });
  });

  const errorHandler: ErrorRequestHandler = (error, _request, response, next) => {
    void next;
    if (response.headersSent) return;
    if (error instanceof VideoWorkerError) {
      response.status(error.status).json({ error: error.message });
      return;
    }
    console.error("Video worker request failed:", redactSecrets(error instanceof Error ? error.message : "Unknown error."));
    response.status(500).json({ error: "Video worker request could not be completed." });
  };
  app.use(errorHandler);
  return app;
}
