import express, { type ErrorRequestHandler } from "express";
import { fileTypeFromBuffer } from "file-type";
import { imageSize } from "image-size";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { constants, mkdirSync } from "node:fs";
import { access, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { MaskStroke, PhotoEnhancementSettings, PhotoJobStage } from "../server/types.js";
import type { GpuPipelineInput, GpuPipelineOutput, RunpodProvider } from "./runpod.js";
import type { DatabaseClient } from "../server/database-client.js";

const maxImageBytes = 50 * 1024 * 1024;
const maxImagePixels = 150_000_000;
const allowedTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
const extensionForMime: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};
const protectedElements = [
  "existing trees and plants",
  "lawns and ground covers",
  "landscape geometry and garden pathways",
  "paving, decking, buildings, walls and boundaries",
  "pergolas, water features, furniture, lighting, pools and ponds",
];
const pipelineInstructions = [
  "Never regenerate or alter the whole photograph.",
  "Only remove construction clutter inside the user-reviewed include mask.",
  "Preserve every pixel outside the approved mask.",
  "Do not change architecture, planting, garden geometry, paving, boundaries, water features, furniture or lighting.",
  "Use natural exposure, colour and detail; avoid artificial greenery, oversaturation and HDR effects.",
].join(" ");

const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const gpuJobInput = z.object({
  id: z.string().uuid(),
  stage: z.enum(["analysis", "cleaning"]),
  fileName: z.string().min(1).max(255),
  mimeType: z.string().max(100),
  originalBase64: z.string().min(1).max(70_000_000),
  maskBase64: z.string().min(1).max(70_000_000).optional(),
  settings: z.record(z.string(), z.unknown()),
  maskEdits: z.array(z.unknown()).max(100),
}).superRefine((value, context) => {
  if (value.stage === "cleaning" && !value.maskBase64) {
    context.addIssue({ code: "custom", message: "Cleaning requires an analysis mask." });
  }
});

interface GpuServiceOptions {
  database: DatabaseClient;
  storagePath: string;
  token: string;
  provider?: RunpodProvider;
  maxConcurrentJobs?: number;
  retryLimit?: number;
}

interface GpuJobRow {
  id: string;
  stage: PhotoJobStage;
  status: "queued" | "running" | "completed" | "failed";
  attempt_count: number;
  remote_job_id: string | null;
  input_key: string;
  mask_input_key: string | null;
  source_mime_type: string;
  file_name: string;
  settings_json: string;
  mask_edits_json: string;
  request_hash: string | null;
  error_message: string | null;
  model_name: string | null;
  model_version: string | null;
  analysis_key: string | null;
  analysis_mime_type: string | null;
  mask_key: string | null;
  mask_mime_type: string | null;
  processed_key: string | null;
  processed_mime_type: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

class GpuServiceError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "GpuServiceError";
  }
}

function secureEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export async function createGpuServiceApp({
  database,
  storagePath,
  token,
  provider,
  maxConcurrentJobs = 2,
  retryLimit = 3,
}: GpuServiceOptions) {
  const app = express();
  const storageDirectory = path.resolve(storagePath);
  if (typeof token !== "string" || token.trim() !== token || token.length < 32) {
    throw new Error("GPU service token must contain at least 32 characters.");
  }
  const redactSecrets = (message: string) => [token, process.env.RUNPOD_API_KEY ?? ""]
    .filter(Boolean)
    .reduce((safe, secret) => safe.split(secret).join("[redacted]"), message)
    .slice(0, 1000);
  if (!Number.isSafeInteger(maxConcurrentJobs) || maxConcurrentJobs < 1
    || !Number.isSafeInteger(retryLimit) || retryLimit < 1) {
    throw new Error("GPU concurrency and retry limits must be positive whole numbers.");
  }
  mkdirSync(storageDirectory, { recursive: true });

  database.exec?.(`
    CREATE TABLE IF NOT EXISTS gpu_jobs (
      id TEXT PRIMARY KEY NOT NULL,
      stage TEXT NOT NULL CHECK (stage IN ('analysis', 'cleaning')),
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      remote_job_id TEXT,
      input_key TEXT NOT NULL,
      mask_input_key TEXT,
      source_mime_type TEXT NOT NULL,
      file_name TEXT NOT NULL,
      settings_json TEXT NOT NULL,
      mask_edits_json TEXT NOT NULL,
      request_hash TEXT,
      error_message TEXT,
      model_name TEXT,
      model_version TEXT,
      analysis_key TEXT,
      analysis_mime_type TEXT,
      mask_key TEXT,
      mask_mime_type TEXT,
      processed_key TEXT,
      processed_mime_type TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS gpu_jobs_queue_idx ON gpu_jobs(status, created_at);
    CREATE TABLE IF NOT EXISTS gpu_job_logs (
      id TEXT PRIMARY KEY NOT NULL,
      job_id TEXT NOT NULL REFERENCES gpu_jobs(id) ON DELETE CASCADE,
      level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error')),
      message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gpu_job_logs_job_idx ON gpu_job_logs(job_id, created_at);
  `);
  if (database.pragma) database.pragma("foreign_keys = ON");

  app.disable("x-powered-by");
  app.use((request, response, next) => {
    response.set("Cache-Control", "no-store");
    const authorization = request.get("authorization") ?? "";
    const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (!secureEqual(supplied, token)) {
      response.status(401).json({ error: "GPU service authentication failed." });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "150mb" }));

  const requestFingerprint = (
    input: Pick<z.infer<typeof gpuJobInput>, "stage" | "fileName" | "mimeType" | "settings" | "maskEdits">,
    original: Buffer,
    mask?: Buffer,
  ) => createHash("sha256").update(canonicalJson({
    stage: input.stage,
    fileName: path.basename(input.fileName.replace(/\\/g, "/")),
    mimeType: input.mimeType,
    settings: input.settings,
    maskEdits: input.maskEdits,
    originalSha256: createHash("sha256").update(original).digest("hex"),
    maskSha256: mask ? createHash("sha256").update(mask).digest("hex") : null,
  })).digest("hex");

  const getJob = async (id: string) => await database.prepare("SELECT * FROM gpu_jobs WHERE id = ?")
    .get(id) as GpuJobRow | undefined;
  const log = async (id: string, level: "info" | "warning" | "error", message: string) => {
    await database.prepare(`
      INSERT INTO gpu_job_logs (id, job_id, level, message, created_at) VALUES (?, ?, ?, ?, ?)
    `).run(randomUUID(), id, level, message.slice(0, 1000), new Date().toISOString());
  };
  const storageKey = (id: string, role: string, ext: string) => `${id}_${role}.${ext}`;
  const getPath = (key: string) => {
    if (!/^[A-Za-z0-9._-]+$/.test(key) || key === "." || key === "..") throw new Error("Invalid GPU storage key.");
    return path.join(storageDirectory, key);
  };
  const saveBuffer = async (key: string, buffer: Buffer) => {
    await writeFile(getPath(key), buffer, { flag: "wx" });
  };
  const validatedImage = async (base64: string, mimeType: string, role: string) => {
    if (base64.length > Math.ceil(maxImageBytes * 4 / 3) + 8
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) {
      throw new GpuServiceError(502, `RunPod returned invalid ${role} image data.`);
    }
    const bytes = Buffer.from(base64, "base64");
    const detected = await fileTypeFromBuffer(bytes);
    if (!detected || detected.mime !== mimeType || !allowedTypes.has(detected.mime)) {
      throw new GpuServiceError(502, `RunPod returned an unsupported ${role} image type.`);
    }
    let dimensions: { width?: number; height?: number };
    try {
      dimensions = imageSize(bytes);
    } catch {
      throw new GpuServiceError(502, `RunPod returned an unreadable ${role} image.`);
    }
    if (!dimensions.width || !dimensions.height || dimensions.width * dimensions.height > maxImagePixels) {
      throw new GpuServiceError(502, `RunPod returned an oversized ${role} image.`);
    }
    return { bytes, width: dimensions.width, height: dimensions.height };
  };

  const queue: string[] = [];
  const active = new Set<string>();
  const submissionLocks = new Map<string, Promise<void>>();
  const lockSubmission = async (id: string) => {
    const previous = submissionLocks.get(id) ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    submissionLocks.set(id, queued);
    await previous;
    return () => {
      release();
      if (submissionLocks.get(id) === queued) submissionLocks.delete(id);
    };
  };
  const enqueue = (id: string) => {
    if (queue.includes(id) || active.has(id)) return;
    queue.push(id);
    void drain().catch((error: unknown) => console.error("GPU queue drain failed:", error));
  };

  const persistOutputs = async (job: GpuJobRow, output: GpuPipelineOutput) => {
    const sourcePath = getPath(job.input_key);
    const source = await readFile(sourcePath);
    const sourceDimensions = imageSize(source);
    if (!sourceDimensions.width || !sourceDimensions.height) throw new GpuServiceError(502, "Stored source dimensions are unavailable.");

    const files: Array<{ role: "analysis" | "mask" | "processed"; key: string; mimeType: string; base64: string }> = [];
    if (job.stage === "analysis") {
      if (!output.analysisBase64 || !output.analysisMimeType || !output.maskBase64 || !output.maskMimeType) {
        throw new GpuServiceError(502, "RunPod completed analysis without an analysis image and mask.");
      }
      const analysisExtension = extensionForMime[output.analysisMimeType];
      if (!analysisExtension) throw new GpuServiceError(502, "RunPod returned an unsupported analysis image type.");
      files.push(
        { role: "analysis", key: storageKey(job.id, "analysis", analysisExtension), mimeType: output.analysisMimeType, base64: output.analysisBase64 },
        { role: "mask", key: storageKey(job.id, "mask", "png"), mimeType: output.maskMimeType, base64: output.maskBase64 },
      );
    } else {
      if (!output.processedBase64 || !output.processedMimeType || !output.maskBase64 || !output.maskMimeType) {
        throw new GpuServiceError(502, "RunPod completed cleaning without a processed image and mask.");
      }
      const processedExtension = extensionForMime[output.processedMimeType];
      if (!processedExtension) throw new GpuServiceError(502, "RunPod returned an unsupported processed image type.");
      files.push(
        { role: "processed", key: storageKey(job.id, "processed", processedExtension), mimeType: output.processedMimeType, base64: output.processedBase64 },
        { role: "mask", key: storageKey(job.id, "mask", "png"), mimeType: output.maskMimeType, base64: output.maskBase64 },
      );
    }

    const saved: Array<{ role: "analysis" | "mask" | "processed"; key: string; mimeType: string }> = [];
    try {
      for (const file of files) {
        const image = await validatedImage(file.base64, file.mimeType, file.role);
        if (file.role === "mask" && (file.mimeType !== "image/png"
          || image.width !== sourceDimensions.width || image.height !== sourceDimensions.height)) {
          throw new GpuServiceError(502, "RunPod mask dimensions must match the source image exactly.");
        }
        if (file.role === "analysis"
          && Math.abs(image.width / image.height - sourceDimensions.width / sourceDimensions.height) > 0.01) {
          throw new GpuServiceError(502, "RunPod analysis image must preserve the source aspect ratio.");
        }
        if (file.role === "processed") {
          const settings = JSON.parse(job.settings_json) as PhotoEnhancementSettings;
          if (image.width !== sourceDimensions.width * settings.resolutionScale
            || image.height !== sourceDimensions.height * settings.resolutionScale) {
            throw new GpuServiceError(502, "RunPod output dimensions do not match the selected resolution.");
          }
        }
        await saveBuffer(file.key, image.bytes);
        saved.push({ role: file.role, key: file.key, mimeType: file.mimeType });
      }
      const columns: Record<string, { key: string; mimeType: string }> = {};
      for (const file of saved) columns[file.role] = { key: file.key, mimeType: file.mimeType };
      const now = new Date().toISOString();
      await database.transaction(async () => {
        for (const [role, file] of Object.entries(columns)) {
          const keyColumn = role === "analysis" ? "analysis_key" : role === "mask" ? "mask_key" : "processed_key";
          const mimeColumn = role === "analysis" ? "analysis_mime_type" : role === "mask" ? "mask_mime_type" : "processed_mime_type";
          await database.prepare(`UPDATE gpu_jobs SET ${keyColumn} = ?, ${mimeColumn} = ? WHERE id = ?`)
            .run(file.key, file.mimeType, job.id);
        }
        await database.prepare(`
          UPDATE gpu_jobs SET status = 'completed', model_name = ?, model_version = ?,
            error_message = NULL, completed_at = ?, updated_at = ? WHERE id = ?
        `).run(output.modelName ?? null, output.modelVersion ?? null, now, now, job.id);
      })();
      await log(job.id, "info", `${job.stage === "analysis" ? "Analysis and mask" : "Cleaning"} artifacts stored.`);
    } catch (error) {
      await Promise.all(saved.map((file) => unlink(getPath(file.key)).catch(() => undefined)));
      throw error;
    }
  };

  const scheduleRetry = async (id: string, attempt: number, message: string) => {
    const delay = Math.min(30_000, 1_000 * (2 ** Math.max(0, attempt - 1)));
    await database.prepare(`
      UPDATE gpu_jobs SET status = 'queued', error_message = ?, remote_job_id = NULL, updated_at = ? WHERE id = ?
    `).run(message, new Date().toISOString(), id);
    await log(id, "warning", `Attempt ${attempt} failed; retry scheduled.`);
    setTimeout(() => enqueue(id), delay);
  };

  const processJob = async (id: string) => {
    const job = await getJob(id);
    if (!job || !["queued", "running"].includes(job.status)) return;
    if (!provider?.configured) {
      const message = "RunPod is not configured. Set RUNPOD_API_KEY and RUNPOD_ENDPOINT_ID on the GPU service.";
      await database.prepare(`
        UPDATE gpu_jobs SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?
      `).run(message, new Date().toISOString(), id);
      await log(id, "error", message);
      return;
    }
    if (!job.remote_job_id && job.attempt_count >= retryLimit) {
      const message = "GPU job exhausted its configured attempt limit during worker recovery.";
      await database.prepare(`
        UPDATE gpu_jobs SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?
      `).run(message, new Date().toISOString(), id);
      await log(id, "error", message);
      return;
    }
    try {
      let remoteJobId = job.remote_job_id;
      if (!remoteJobId) {
        await database.prepare(`
          UPDATE gpu_jobs SET status = 'running', attempt_count = attempt_count + 1,
            error_message = NULL, updated_at = ? WHERE id = ?
        `).run(new Date().toISOString(), id);
        const originalBase64 = (await readFile(getPath(job.input_key))).toString("base64");
        const maskBase64 = job.mask_input_key ? (await readFile(getPath(job.mask_input_key))).toString("base64") : undefined;
        const input: GpuPipelineInput = {
          jobId: job.id,
          stage: job.stage,
          fileName: job.file_name,
          mimeType: job.source_mime_type,
          originalBase64,
          settings: JSON.parse(job.settings_json) as Record<string, unknown>,
          maskBase64,
          maskEdits: JSON.parse(job.mask_edits_json) as MaskStroke[],
          protectedElements,
          instructions: pipelineInstructions,
        };
        remoteJobId = await provider.submit(input);
        await database.prepare(`
          UPDATE gpu_jobs SET remote_job_id = ?, status = 'running', updated_at = ? WHERE id = ?
        `).run(remoteJobId, new Date().toISOString(), id);
        await log(id, "info", "Submitted to the configured on-demand RunPod endpoint.");
      }
      const deadline = Date.now() + 30 * 60 * 1000;
      while (Date.now() < deadline) {
        const remote = await provider.getStatus(remoteJobId);
        if (remote.status === "completed") {
          if (!remote.output) throw new GpuServiceError(502, "RunPod completed without output artifacts.");
          await persistOutputs(job, remote.output);
          return;
        }
        if (remote.status === "failed") throw new GpuServiceError(502, remote.error || "RunPod processing failed.");
        await database.prepare(`
          UPDATE gpu_jobs SET status = ?, updated_at = ? WHERE id = ?
        `).run(remote.status, new Date().toISOString(), id);
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      throw new GpuServiceError(504, "GPU processing exceeded the 30-minute service timeout.");
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : "GPU processing failed unexpectedly.");
      const current = await getJob(id);
      if (current && current.attempt_count < retryLimit) {
        await scheduleRetry(id, current.attempt_count, message);
        return;
      }
      await database.prepare(`
        UPDATE gpu_jobs SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?
      `).run(message, new Date().toISOString(), id);
      await log(id, "error", message);
    }
  };

  const drain = async () => {
    while (active.size < maxConcurrentJobs && queue.length > 0) {
      const id = queue.shift();
      if (!id || active.has(id)) continue;
      active.add(id);
      void processJob(id).catch((error: unknown) => {
        console.error("GPU job processing failed:", error);
      }).finally(() => {
        active.delete(id);
        void drain().catch((error: unknown) => console.error("GPU queue drain failed:", error));
      });
    }
  };

  for (const row of await database.prepare("SELECT id FROM gpu_jobs WHERE status = 'queued' OR status = 'running'").all() as Array<{ id: string }>) {
    enqueue(row.id);
  }

  app.get("/health", async (_request, response, next) => {
    try {
      await database.prepare("SELECT 1").get();
      await access(storageDirectory, constants.R_OK | constants.W_OK);
      response.json({ status: "ok", providerConfigured: Boolean(provider?.configured) });
    } catch (error) {
      next(error);
    }
  });

  app.post("/v1/jobs", async (request, response) => {
    const parsed = gpuJobInput.safeParse(request.body);
    if (!parsed.success) throw new GpuServiceError(400, "Provide valid photo job input.");
    if (!base64Pattern.test(parsed.data.originalBase64)
      || (parsed.data.maskBase64 !== undefined && !base64Pattern.test(parsed.data.maskBase64))) {
      throw new GpuServiceError(400, "Photo job image data must use valid base64 encoding.");
    }
    const original = Buffer.from(parsed.data.originalBase64, "base64");
    const mask = parsed.data.maskBase64 ? Buffer.from(parsed.data.maskBase64, "base64") : undefined;
    const fingerprint = requestFingerprint(parsed.data, original, mask);
    const releaseSubmissionLock = await lockSubmission(parsed.data.id);
    try {
    const existing = await getJob(parsed.data.id);
    if (existing) {
      let existingFingerprint = existing.request_hash;
      if (!existingFingerprint) {
        try {
          const storedOriginal = await readFile(getPath(existing.input_key));
          const storedMask = existing.mask_input_key ? await readFile(getPath(existing.mask_input_key)) : undefined;
          existingFingerprint = requestFingerprint({
            stage: existing.stage,
            fileName: existing.file_name,
            mimeType: existing.source_mime_type,
            settings: JSON.parse(existing.settings_json) as Record<string, unknown>,
            maskEdits: JSON.parse(existing.mask_edits_json) as unknown[],
          }, storedOriginal, storedMask);
          await database.prepare("UPDATE gpu_jobs SET request_hash = ? WHERE id = ?").run(existingFingerprint, existing.id);
        } catch {
          throw new GpuServiceError(409, "That GPU job ID cannot be safely matched to the existing job.");
        }
      }
      if (!secureEqual(existingFingerprint, fingerprint)) {
        throw new GpuServiceError(409, "That GPU job ID is already in use for different photo input.");
      }
      response.status(200).json({ id: existing.id, status: existing.status });
      return;
    }
    const detected = await fileTypeFromBuffer(original);
    if (original.length > maxImageBytes || !detected || !allowedTypes.has(detected.mime)
      || detected.mime !== parsed.data.mimeType) {
      throw new GpuServiceError(415, "The original image type or size is invalid.");
    }
    const sourceDimensions = imageSize(original);
    if (!sourceDimensions.width || !sourceDimensions.height
      || sourceDimensions.width * sourceDimensions.height > maxImagePixels) {
      throw new GpuServiceError(413, "The original image exceeds supported dimensions.");
    }
    if (mask) {
      const maskType = await fileTypeFromBuffer(mask);
      const dimensions = imageSize(mask);
      if (mask.length > maxImageBytes || maskType?.mime !== "image/png" || dimensions.width !== sourceDimensions.width
        || dimensions.height !== sourceDimensions.height) {
        throw new GpuServiceError(400, "The analysis mask must be a PNG aligned to the original image.");
      }
    }
    const inputKey = storageKey(parsed.data.id, "source", detected.mime.split("/")[1]);
    const maskInputKey = mask ? storageKey(parsed.data.id, "input_mask", "png") : null;
    const now = new Date().toISOString();
    let inputSaved = false;
    let maskSaved = false;
    try {
      await saveBuffer(inputKey, original);
      inputSaved = true;
      if (mask && maskInputKey) {
        await saveBuffer(maskInputKey, mask);
        maskSaved = true;
      }
      await database.prepare(`
        INSERT INTO gpu_jobs (
          id, stage, status, input_key, mask_input_key, source_mime_type, file_name,
          settings_json, mask_edits_json, request_hash, created_at, updated_at
        ) VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        parsed.data.id, parsed.data.stage, inputKey, maskInputKey, parsed.data.mimeType,
        path.basename(parsed.data.fileName.replace(/\\/g, "/")), JSON.stringify(parsed.data.settings),
        JSON.stringify(parsed.data.maskEdits), fingerprint, now, now,
      );
      await log(parsed.data.id, "info", `${parsed.data.stage === "analysis" ? "Analysis" : "Cleaning"} job accepted.`);
      await enqueue(parsed.data.id);
    } catch (error) {
      if (inputSaved) await unlink(getPath(inputKey)).catch(() => undefined);
      if (maskSaved && maskInputKey) await unlink(getPath(maskInputKey)).catch(() => undefined);
      throw error;
    }
    response.status(202).json({ id: parsed.data.id, status: "queued" });
    } finally {
      releaseSubmissionLock();
    }
  });

  app.get("/v1/jobs/:jobId",  async(request, response) => {
    const job = await getJob(request.params.jobId);
    if (!job) throw new GpuServiceError(404, "GPU job not found.");
    const assets: string[] = [];
    if (job.analysis_key) assets.push("analysis");
    if (job.mask_key) assets.push("mask");
    if (job.processed_key) assets.push("processed");
    response.json({
      id: job.id,
      status: job.status,
      error: job.error_message ?? undefined,
      modelName: job.model_name ?? undefined,
      modelVersion: job.model_version ?? undefined,
      assets,
    });
  });

  app.get("/v1/jobs/:jobId/assets/:role", async (request, response) => {
    const job = await getJob(request.params.jobId);
    if (!job) throw new GpuServiceError(404, "GPU job not found.");
    const columns: Record<string, { key: string | null; mimeType: string | null }> = {
      analysis: { key: job.analysis_key, mimeType: job.analysis_mime_type },
      mask: { key: job.mask_key, mimeType: job.mask_mime_type },
      processed: { key: job.processed_key, mimeType: job.processed_mime_type },
    };
    const asset = columns[request.params.role];
    if (!asset?.key || !asset.mimeType) throw new GpuServiceError(404, "GPU image asset not found.");
    response.set({ "Content-Type": asset.mimeType, "Content-Disposition": "inline", "X-Content-Type-Options": "nosniff" });
    response.send(await readFile(getPath(asset.key)));
  });

  app.get("/v1/jobs/:jobId/logs", async (request, response) => {
    if (!await getJob(request.params.jobId)) throw new GpuServiceError(404, "GPU job not found.");
    const logs = await database.prepare(`
      SELECT id, level, message, created_at AS createdAt
      FROM gpu_job_logs WHERE job_id = ? ORDER BY created_at
    `).all(request.params.jobId);
    response.json(logs);
  });

  app.post("/v1/jobs/:jobId/retry", async (request, response) => {
    const job = await getJob(request.params.jobId);
    if (!job) throw new GpuServiceError(404, "GPU job not found.");
    if (job.status !== "failed") throw new GpuServiceError(409, "Only failed GPU jobs can be retried.");
    await database.prepare(`
      UPDATE gpu_jobs SET status = 'queued', error_message = NULL, remote_job_id = NULL,
        attempt_count = 0, updated_at = ? WHERE id = ?
    `).run(new Date().toISOString(), job.id);
    await log(job.id, "info", "Retry requested by the studio.");
    await enqueue(job.id);
    response.json({ id: job.id, status: "queued" });
  });

  const errorHandler: ErrorRequestHandler = (error, _request, response, next) => {
    void next;
    if (response.headersSent) return;
    if (error instanceof GpuServiceError) {
      response.status(error.status).json({ error: error.message });
      return;
    }
    console.error("GPU service request failed:", redactSecrets(error instanceof Error ? error.message : "Unknown error."));
    response.status(500).json({ error: "GPU service request could not be completed." });
  };
  app.use(errorHandler);
  return app;
}
