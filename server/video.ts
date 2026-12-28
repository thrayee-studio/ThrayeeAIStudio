import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import multer from "multer";
import { fileTypeFromBuffer, fileTypeFromFile } from "file-type";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { z } from "zod";
import type {
  AuthUser,
  VideoAsset,
  VideoAssetKind,
  VideoJob,
  VideoJobLog,
  VideoPreset,
  VideoRenderSettings,
} from "./types.js";
import type { StorageAdapter } from "./storage.js";
import type { DatabaseClient } from "./database-client.js";
import type {
  VideoProcessingProvider,
  VideoWorkerSubmission,
  VideoWorkerStatus,
} from "./video-processing.js";
import {
  createAssetReview,
  projectReviewWorkflowStatus,
  setProjectWorkflowStatus,
} from "./review-store.js";
import { logActivity } from "./activity.js";
import type { AudioAiProvider } from "./audio-ai.js";
import { ttsVoiceIds } from "./audio-ai.js";
import { parseSubRip, subtitlesFromSegments } from "./subtitles.js";

const maxClipsPerProject = 30;
const maxClipsPerRender = 8;
const allowedClipTypes = new Map([
  ["video/mp4", "mp4"],
  ["video/quicktime", "mov"],
  ["video/webm", "webm"],
  ["video/3gpp", "3gp"],
]);
const allowedAudioTypes = new Map([
  ["audio/mpeg", "mp3"],
  ["audio/mp4", "m4a"],
  ["audio/aac", "aac"],
  ["audio/wav", "wav"],
  ["audio/ogg", "ogg"],
  ["audio/flac", "flac"],
  ["audio/webm", "webm"],
]);
const transcribableAudioTypes = new Set([
  "audio/mpeg", "audio/mp4", "audio/wav", "audio/webm",
]);
const presets: VideoPreset[] = ["instagram-reels", "youtube-shorts", "youtube-video", "square"];
const videoAssetSelect = `
  SELECT a.id, a.project_id AS projectId, a.kind, a.original_name AS originalName,
    a.storage_key AS storageKey, a.mime_type AS mimeType,
    a.size_bytes AS sizeBytes, a.sha256, a.created_at AS createdAt
  FROM video_assets a
`;
const videoJobSelect = `
  SELECT j.id, j.project_id AS projectId, p.name AS projectName, j.job_type AS type,
    j.status, j.progress, j.attempt_count AS attemptCount, j.error_message AS errorMessage,
    j.request_json AS requestJson, j.result_storage_key AS resultStorageKey, j.model_name AS modelName,
    j.model_version AS modelVersion, j.review_status AS reviewStatus, j.workflow_key AS workflowKey,
    j.created_at AS createdAt, j.updated_at AS updatedAt, j.completed_at AS completedAt
  FROM video_jobs j JOIN projects p ON p.id = j.project_id
`;
const renderInputSchema = z.object({
  clips: z.array(z.object({
    assetId: z.string().uuid(),
    sourceType: z.enum(["video", "approved", "original"]),
    startSeconds: z.number().min(0).max(600),
    endSeconds: z.number().min(0.25).max(600),
  }).strict()).min(1).max(maxClipsPerRender),
  preset: z.enum(presets),
  transition: z.enum(["cut", "fade"]),
  stabilize: z.boolean(),
  exposure: z.number().min(-1).max(1),
  contrast: z.number().min(0.5).max(1.5),
  saturation: z.number().min(0.5).max(1.5),
  musicAssetId: z.string().uuid().nullable(),
  musicVolume: z.number().min(0).max(1),
  voiceoverAssetId: z.string().uuid().nullable(),
  voiceoverVolume: z.number().min(0).max(1),
  includeSourceAudio: z.boolean(),
  sourceAudioVolume: z.number().min(0).max(1),
  cleanAudio: z.boolean(),
  normalizeAudio: z.boolean(),
  subtitleSrt: z.string().max(24_000),
  textOverlay: z.string().trim().max(180),
  textPosition: z.enum(["top", "center", "bottom"]),
  includeBrandLogo: z.boolean(),
  logoPosition: z.enum(["top-left", "top-right", "bottom-left", "bottom-right"]),
}).strict().superRefine((value, context) => {
  for (const [index, clip] of value.clips.entries()) {
    if (clip.endSeconds <= clip.startSeconds) {
      context.addIssue({ code: "custom", path: ["clips", index, "endSeconds"], message: "Clip end must be after its start." });
    }
    if (clip.endSeconds - clip.startSeconds < 0.25) {
      context.addIssue({ code: "custom", path: ["clips", index], message: "Each clip must contribute at least 0.25 seconds." });
    }
  }
  if (new Set(value.clips.map((clip) => `${clip.sourceType}:${clip.assetId}`)).size !== value.clips.length) {
    context.addIssue({ code: "custom", path: ["clips"], message: "A clip can only appear once in the timeline." });
  }
  if (value.transition === "fade" && value.clips.some((clip) => clip.endSeconds - clip.startSeconds < 1)) {
    context.addIssue({ code: "custom", path: ["clips"], message: "Fade transitions require each timeline segment to be at least one second." });
  }
  if (value.clips.some((clip) => clip.sourceType !== "video" && clip.startSeconds !== 0)) {
    context.addIssue({ code: "custom", path: ["clips"], message: "Photo slides must start at zero seconds." });
  }
  if (value.clips.some((clip) => clip.sourceType !== "video" && clip.endSeconds > 10)) {
    context.addIssue({ code: "custom", path: ["clips"], message: "Photo slides can last at most 10 seconds." });
  }
  if (value.clips.reduce((total, clip) => total + clip.endSeconds - clip.startSeconds, 0) > 180) {
    context.addIssue({ code: "custom", path: ["clips"], message: "A rendered video can contain at most 180 seconds of source footage." });
  }
});
const generationInputSchema = z.object({
  imageId: z.string().uuid(),
  sourceType: z.enum(["approved", "original"]),
  prompt: z.string().trim().max(1000).default(""),
  motion: z.enum(["slow-reveal", "gentle-pan", "foliage-water"]),
  durationSeconds: z.union([z.literal(3), z.literal(4), z.literal(5)]),
  preset: z.enum(presets),
}).strict();

interface VideoRouteOptions {
  database: DatabaseClient;
  storage: StorageAdapter;
  stagingDirectory: string;
  maxUploadBytes: number;
  requireAuth: RequestHandler;
  currentUser: (response: Response) => AuthUser;
  provider?: VideoProcessingProvider;
  audioProvider?: AudioAiProvider;
}

interface VideoPhotoSourceRef {
  sourceType: "original" | "approved";
  mediaId: string | null;
  processingJobId: string | null;
}

class VideoApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "VideoApiError";
  }
}

export function createVideoRouter({
  database,
  storage,
  stagingDirectory,
  maxUploadBytes,
  requireAuth,
  currentUser,
  provider,
  audioProvider,
}: VideoRouteOptions) {
  const router = express.Router();
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_request, _file, callback) => callback(null, stagingDirectory),
      filename: (_request, _file, callback) => callback(null, randomUUID()),
    }),
    limits: { fileSize: maxUploadBytes, files: 10, fields: 0 },
  });
  const generationLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
  });
  const audioLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
  });
  router.use(requireAuth);

  const ownerProject = async (projectId: string, ownerId: string, requireActive = false) => {
    const project = await database.prepare(`
      SELECT id, archived_at AS archivedAt FROM projects WHERE id = ? AND owner_id = ?
    `).get(projectId, ownerId) as { id: string; archivedAt: string | null } | undefined;
    if (!project || (requireActive && project.archivedAt)) {
      throw new VideoApiError(404, requireActive ? "Active project not found." : "Project not found.");
    }
    return project;
  };
  const ownerAsset = async (assetId: string, ownerId: string, projectId?: string) => {
    const row = await database.prepare(`
      ${videoAssetSelect}
      JOIN projects p ON p.id = a.project_id
      WHERE a.id = ? AND p.owner_id = ? ${projectId ? "AND a.project_id = ?" : ""}
    `).get(...(projectId ? [assetId, ownerId, projectId] : [assetId, ownerId])) as Record<string, unknown> | undefined;
    if (!row) throw new VideoApiError(404, "Video asset not found.");
    return row;
  };
  const mapAsset = (row: Record<string, unknown>): VideoAsset => ({
    id: String(row.id),
    projectId: String(row.projectId),
    kind: row.kind as VideoAssetKind,
    originalName: String(row.originalName),
    mimeType: String(row.mimeType),
    sizeBytes: Number(row.sizeBytes),
    sha256: String(row.sha256),
    createdAt: String(row.createdAt),
    fileUrl: `/api/video/assets/${String(row.id)}/file`,
  });
  const mapJob = (row: Record<string, unknown>): VideoJob => ({
    id: String(row.id),
    projectId: String(row.projectId),
    projectName: String(row.projectName),
    type: row.type as VideoJob["type"],
    status: row.status as VideoJob["status"],
    progress: Number(row.progress),
    attemptCount: Number(row.attemptCount),
    errorMessage: row.errorMessage ? String(row.errorMessage) : null,
    resultUrl: row.resultStorageKey ? `/api/video/jobs/${String(row.id)}/result` : null,
    modelName: row.modelName ? String(row.modelName) : null,
    modelVersion: row.modelVersion ? String(row.modelVersion) : null,
    reviewStatus: row.reviewStatus as VideoJob["reviewStatus"],
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
    completedAt: row.completedAt ? String(row.completedAt) : null,
  });
  const appendLog = async (jobId: string, level: VideoJobLog["level"], message: string) => {
    await database.prepare(`
      INSERT INTO video_job_logs (id, job_id, level, message, created_at) VALUES (?, ?, ?, ?, ?)
    `).run(randomUUID(), jobId, level, message.slice(0, 1000), new Date().toISOString());
  };
  const getJobForOwner = async (jobId: string, ownerId: string) => {
    const row = await database.prepare(`${videoJobSelect}
      WHERE j.id = ? AND j.owner_id = ?`).get(jobId, ownerId) as Record<string, unknown> | undefined;
    if (!row) throw new VideoApiError(404, "Video job not found.");
    return row;
  };
  const refreshJob = async (jobId: string, ownerId: string) => {
    const row = await getJobForOwner(jobId, ownerId);
    if (!provider || !["queued", "running"].includes(String(row.status))) return mapJob(row);
    let remote: VideoWorkerStatus;
    try {
      remote = await provider.getStatus(jobId);
    } catch (error) {
      throw new VideoApiError(502, error instanceof Error ? error.message : "The video worker could not refresh this job.");
    }
    const expected = JSON.parse(String(row.requestJson ?? "{}")) as { outputKey?: string };
    if (remote.id !== jobId) throw new VideoApiError(502, "Video worker returned a mismatched job.");
    if (remote.status === "completed" && remote.resultKey !== expected.outputKey) {
      throw new VideoApiError(502, "Video worker completed without the expected immutable result.");
    }
    const now = new Date().toISOString();
    await database.prepare(`
      UPDATE video_jobs SET status = ?, progress = ?, attempt_count = ?,
        error_message = ?, result_storage_key = ?, result_mime_type = ?,
        model_name = ?, model_version = ?, completed_at = ?, updated_at = ?
      WHERE id = ? AND owner_id = ?
    `).run(
      remote.status,
      remote.progress,
      remote.attemptCount,
      remote.status === "failed" ? remote.error ?? "The video worker failed this job." : null,
      remote.status === "completed" ? remote.resultKey : null,
      remote.status === "completed" ? "video/mp4" : null,
      remote.modelName ?? null,
      remote.modelVersion ?? null,
      remote.status === "completed" || remote.status === "failed" ? now : null,
      now,
      jobId,
      ownerId,
    );
    if (remote.status === "failed") {
      const message = remote.error ?? "The video worker failed this job.";
      await appendLog(jobId, "error", message);
      await logActivity(database, ownerId, "video.processing.failed", "video-job", jobId, {
        projectId: String(row.projectId),
        jobType: String(row.type),
      });
    }
    if (remote.status === "completed") {
      await appendLog(jobId, "info", "Video output is ready for human review.");
      const current = await getJobForOwner(jobId, ownerId);
      if (current.resultStorageKey && !await database.prepare("SELECT 1 FROM asset_reviews WHERE version_id = ?")
        .get(jobId)) {
        const type = String(current.type);
        await createAssetReview(database, {
          projectId: String(current.projectId),
          ownerId,
          assetType: "video",
          assetId: jobId,
          versionId: jobId,
          familyId: String(current.workflowKey),
          storageKey: String(current.resultStorageKey),
          filename: `thrayee-${type}-${jobId}.mp4`,
          mimeType: "video/mp4",
          metadata: {
            jobType: type,
            modelName: current.modelName ?? null,
            modelVersion: current.modelVersion ?? null,
          },
          createdAt: String(current.completedAt ?? current.createdAt),
        });
        await setProjectWorkflowStatus(database, String(current.projectId), "ready-for-review");
        await logActivity(database, ownerId, "video.processing.completed", "video-job", jobId, {
          projectId: String(current.projectId),
          jobType: type,
        });
      }
    }
    return mapJob(await getJobForOwner(jobId, ownerId));
  };
  const createJob = async (
    user: AuthUser,
    projectId: string,
    type: VideoJob["type"],
    submission: VideoWorkerSubmission,
    assetIds: string[],
    photoSourceRefs: VideoPhotoSourceRef[] = [],
  ): Promise<VideoJob> => {
    const now = new Date().toISOString();
    const jobId = submission.id;
    const requestJson = JSON.stringify(submission);
    const workflowKey = `video:${projectId}:${createHash("sha256").update(JSON.stringify({
      type,
      input: submission.input,
    })).digest("hex")}`;
    await database.transaction(async () => {
      await database.prepare(`
        INSERT INTO video_jobs (
          id, owner_id, project_id, job_type, status, progress, attempt_count,
          request_json, workflow_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'queued', 0, 0, ?, ?, ?, ?)
      `).run(jobId, user.id, projectId, type, requestJson, workflowKey, now, now);
      for (const assetId of assetIds) {
        await database.prepare("INSERT INTO video_job_assets (job_id, asset_id) VALUES (?, ?)")
          .run(jobId, assetId);
      }
      for (const source of photoSourceRefs) {
        await database.prepare(`
          INSERT INTO video_job_photo_sources (job_id, source_type, media_id, processing_job_id)
          VALUES (?, ?, ?, ?)
        `).run(jobId, source.sourceType, source.mediaId, source.processingJobId);
      }
      await setProjectWorkflowStatus(database, projectId, "processing");
      await logActivity(database, user.id, "video.processing.requested", "video-job", jobId, {
        projectId,
        jobType: type,
      });
    })();
    await appendLog(jobId, "info", type === "render" ? "Render submitted by the user." : "Image-to-video generation submitted by the user.");
    if (!provider) {
      const message = "Video worker is not configured. Set VIDEO_SERVICE_URL and VIDEO_SERVICE_TOKEN; no render or generation was started.";
      await database.prepare(`
        UPDATE video_jobs SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?
      `).run(message, new Date().toISOString(), jobId);
      await appendLog(jobId, "error", message);
      await logActivity(database, user.id, "video.processing.failed", "video-job", jobId, { projectId, jobType: type });
    } else {
      try {
        await provider.submit(submission);
      } catch (error) {
        const message = error instanceof Error ? error.message : "The video worker could not accept this job.";
        await database.prepare(`
          UPDATE video_jobs SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?
        `).run(message, new Date().toISOString(), jobId);
        await appendLog(jobId, "error", message);
        await logActivity(database, user.id, "video.processing.failed", "video-job", jobId, { projectId, jobType: type });
      }
    }
    return mapJob(await getJobForOwner(jobId, user.id));
  };

  router.get("/status", async (_request, response) => {
    if (!provider) {
      response.json({
        renderConfigured: false,
        generationConfigured: false,
        generationModel: null,
        message: "Separate video rendering and generation worker is not configured.",
      });
      return;
    }
    try {
      response.json(await provider.getCapabilities());
    } catch (error) {
      response.json({
        renderConfigured: false,
        generationConfigured: false,
        generationModel: null,
        message: error instanceof Error ? error.message : "Video worker is unavailable.",
      });
    }
  });

  const handleUpload = (kind: VideoAssetKind, endpoint: "clips" | "music" | "voiceovers") => async(
    request: express.Request,
    response: express.Response,
    next: express.NextFunction,
  ) => {
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    try {
      await ownerProject(projectId, user.id, true);
    } catch (error) {
      next(error);
      return;
    }
    const singleUpload = endpoint === "clips" ? upload.array("files", 10) : upload.single("file");
    singleUpload(request, response, async (uploadError) => {
      const files = endpoint === "clips"
        ? Array.isArray(request.files) ? request.files as Express.Multer.File[] : []
        : request.file ? [request.file] : [];
      if (uploadError) {
        await Promise.all(files.map((file) => unlink(file.path).catch(() => undefined)));
        const status = uploadError instanceof multer.MulterError
          ? uploadError.code === "LIMIT_FILE_SIZE" ? 413 : 400
          : 500;
        next(status === 500 ? uploadError : new VideoApiError(status, status === 413
          ? `Each video/audio file must be at most ${Math.floor(maxUploadBytes / 1024 / 1024)} MB.`
          : endpoint === "clips" ? "Choose between 1 and 10 video clips." : "Choose one supported audio file."));
        return;
      }
      if (!files.length) {
        next(new VideoApiError(400, endpoint === "clips" ? "Choose at least one video clip." : "Choose one audio file."));
        return;
      }
      try {
        const existing = await database.prepare("SELECT COUNT(*) AS count FROM video_assets WHERE project_id = ? AND kind = ?")
          .get(projectId, kind) as { count: number };
        if (existing.count + files.length > (kind === "clip" ? maxClipsPerProject : 10)) {
          throw new VideoApiError(413, kind === "clip"
            ? `A project can contain at most ${maxClipsPerProject} video clips.`
            : `A project can contain at most 10 ${kind === "music" ? "background music" : "voiceover"} files.`);
        }
        const seenHashes = new Set<string>();
        const staged: Array<{ id: string; key: string; file: Express.Multer.File; mimeType: string; sha256: string }> = [];
        for (const file of files) {
          const detected = await fileTypeFromFile(file.path);
          const allowed = kind === "clip" ? allowedClipTypes : allowedAudioTypes;
          if (!detected || !allowed.has(detected.mime) || detected.mime !== file.mimetype) {
            throw new VideoApiError(415, kind === "clip"
              ? "Only verified MP4, MOV, WebM, and 3GP clips are supported."
              : "Only verified MP3, M4A, AAC, WAV, OGG, FLAC, and WebM audio files are supported.");
          }
          const sha256 = await hashFile(file.path);
          const duplicate = await database.prepare("SELECT 1 FROM video_assets WHERE project_id = ? AND sha256 = ?")
            .get(projectId, sha256);
          if (duplicate || seenHashes.has(sha256)) {
            throw new VideoApiError(409, `${safeOriginalName(file.originalname)} is already in this project.`);
          }
          seenHashes.add(sha256);
          staged.push({
            id: randomUUID(),
            key: `${randomUUID()}.${allowed.get(detected.mime)}`,
            file,
            mimeType: detected.mime,
            sha256,
          });
        }
        const storedKeys: string[] = [];
        try {
          for (const item of staged) {
            await storage.putFile(item.file.path, item.key);
            storedKeys.push(item.key);
          }
          const now = new Date().toISOString();
          await database.transaction(async () => {
            for (const item of staged) {
              await database.prepare(`
                INSERT INTO video_assets (id, project_id, kind, original_name, storage_key, mime_type, size_bytes, sha256, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(item.id, projectId, kind, safeOriginalName(item.file.originalname), item.key, item.mimeType, item.file.size, item.sha256, now);
            }
            await setProjectWorkflowStatus(database, projectId, "uploaded");
            await logActivity(database, user.id, kind === "clip" ? "video.clips_uploaded" : kind === "music" ? "video.music_uploaded" : "video.voiceovers_uploaded", "project", projectId, {
              count: staged.length,
              projectId,
            });
          })();
        } catch (error) {
          await Promise.all(storedKeys.map((key) => storage.delete(key)));
          throw error;
        }
        const assets = await Promise.all(staged.map(async (item) => mapAsset(
          await database.prepare(`${videoAssetSelect} WHERE a.id = ?`).get(item.id) as Record<string, unknown>,
        )));
        response.status(201).json(assets);
      } catch (error) {
        await Promise.all(files.map((file) => unlink(file.path).catch(() => undefined)));
        if (error instanceof VideoApiError) {
          response.status(error.status).json({ error: error.message });
          return;
        }
        next(error);
      }
    });
  };

  router.get("/projects/:projectId/assets", async (request, response) => {
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    await ownerProject(projectId, user.id);
    const rows = await database.prepare(`${videoAssetSelect}
      WHERE a.project_id = ? ORDER BY a.created_at DESC`).all(projectId) as Array<Record<string, unknown>>;
    response.json(rows.map(mapAsset));
  });
  router.post("/projects/:projectId/clips", handleUpload("clip", "clips"));
  router.post("/projects/:projectId/music", handleUpload("music", "music"));
  router.post("/projects/:projectId/voiceovers/upload", handleUpload("voiceover", "voiceovers"));

  router.get("/audio/status", (_request, response) => {
    response.json({
      transcriptionConfigured: Boolean(audioProvider),
      speechConfigured: Boolean(audioProvider),
      message: audioProvider
        ? "OpenAI audio transcription and speech generation are configured."
        : "Audio AI is unavailable. Configure OPENAI_API_KEY on the server to enable transcription and generated voice-over.",
    });
  });

  router.post("/projects/:projectId/voiceovers/generate", audioLimiter, async (request, response) => {
    if (!audioProvider) throw new VideoApiError(503, "Voice-over generation is not configured. Set OPENAI_API_KEY on the server.");
    const parsed = z.object({
      text: z.string().trim().min(1).max(4000),
      voice: z.enum(ttsVoiceIds),
      speed: z.number().min(0.25).max(4),
      style: z.string().trim().max(500).default(""),
    }).strict().safeParse(request.body);
    if (!parsed.success) throw new VideoApiError(400, "Provide valid voice-over text, voice, speed, and style.");
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    await ownerProject(projectId, user.id, true);
    let bytes: Buffer;
    try {
      bytes = await audioProvider.generateSpeech(parsed.data);
    } catch (error) {
      throw new VideoApiError(502, error instanceof Error ? error.message : "The speech provider failed.");
    }
    const detected = await fileTypeFromBuffer(bytes);
    if (detected?.mime !== "audio/mpeg") {
      throw new VideoApiError(502, "The speech provider did not return a verified MP3 file.");
    }
    const id = randomUUID();
    const key = `${id}.mp3`;
    const temporaryPath = path.join(stagingDirectory, `${id}.mp3`);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const duplicate = await database.prepare("SELECT 1 FROM video_assets WHERE project_id = ? AND sha256 = ?")
      .get(projectId, sha256);
    if (duplicate) throw new VideoApiError(409, "This voice-over already exists in the project.");
    await writeFile(temporaryPath, bytes, { flag: "wx" });
    let stagingFilePresent = true;
    try {
      await storage.putFile(temporaryPath, key);
      stagingFilePresent = false;
      await database.prepare(`
        INSERT INTO video_assets (id, project_id, kind, original_name, storage_key, mime_type, size_bytes, sha256, created_at)
        VALUES (?, ?, 'voiceover', ?, ?, 'audio/mpeg', ?, ?, ?)
      `).run(id, projectId, `voiceover-${id}.mp3`, key, bytes.length, sha256, new Date().toISOString());
      await logActivity(database, user.id, "video.voiceover_generated", "video-asset", id, { projectId });
    } catch (error) {
      await storage.delete(key);
      throw error;
    } finally {
      if (stagingFilePresent) await unlink(temporaryPath);
    }
    response.status(201).json(mapAsset(await database.prepare(`${videoAssetSelect} WHERE a.id = ?`).get(id) as Record<string, unknown>));
  });

  router.post("/projects/:projectId/transcriptions", audioLimiter, async (request, response) => {
    if (!audioProvider) throw new VideoApiError(503, "Transcription is not configured. Set OPENAI_API_KEY on the server.");
    const parsed = z.object({
      assetId: z.string().uuid(),
      language: z.string().regex(/^[a-z]{2,3}$/).optional(),
    }).strict().safeParse(request.body);
    if (!parsed.success) throw new VideoApiError(400, "Choose a supported project audio asset.");
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    await ownerProject(projectId, user.id);
    const asset = await ownerAsset(parsed.data.assetId, user.id, projectId) as Record<string, unknown> & {
      kind: VideoAssetKind;
      mimeType: string;
      originalName: string;
      sizeBytes: number;
      id: string;
      storageKey: string;
    };
    if (asset.kind === "clip" || !transcribableAudioTypes.has(asset.mimeType)) {
      throw new VideoApiError(415, "Transcription supports MP3, M4A, WAV, or WebM audio files.");
    }
    if (asset.sizeBytes > 25 * 1024 * 1024) {
      throw new VideoApiError(413, "Transcription uploads must be at most 25 MB.");
    }
    const bytes = await readStreamWithLimit(storage.openReadStream(asset.storageKey), 25 * 1024 * 1024);
    let transcription;
    try {
      transcription = await audioProvider.transcribe({
        bytes,
        filename: asset.originalName,
        mimeType: asset.mimeType,
        language: parsed.data.language,
      });
    } catch (error) {
      throw new VideoApiError(502, error instanceof Error ? error.message : "The transcription provider failed.");
    }
    if (!transcription.text) throw new VideoApiError(502, "The transcription provider returned no transcript.");
    let subtitlesSrt: string;
    try {
      subtitlesSrt = subtitlesFromSegments(transcription.segments);
    } catch (error) {
      throw new VideoApiError(502, error instanceof Error ? error.message : "The transcription provider returned invalid subtitle timings.");
    }
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    await database.prepare(`
      INSERT INTO audio_transcriptions (
        id, owner_id, project_id, source_asset_id, transcript_text, subtitles_srt, language, model_name, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, user.id, projectId, asset.id, transcription.text, subtitlesSrt, transcription.language, audioProvider.transcriptionModel, createdAt);
    await logActivity(database, user.id, "video.audio_transcribed", "audio-transcription", id, { projectId, assetId: asset.id });
    response.status(201).json({
      id,
      projectId,
      sourceAssetId: asset.id,
      text: transcription.text,
      subtitlesSrt,
      language: transcription.language,
      model: audioProvider.transcriptionModel,
      createdAt,
    });
  });

  router.get("/projects/:projectId/transcriptions", async (request, response) => {
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    await ownerProject(projectId, user.id);
    const rows = await database.prepare(`
      SELECT id, project_id AS projectId, source_asset_id AS sourceAssetId,
        transcript_text AS text, subtitles_srt AS subtitlesSrt, language,
        model_name AS model, created_at AS createdAt
      FROM audio_transcriptions
      WHERE project_id = ? AND owner_id = ?
      ORDER BY created_at DESC LIMIT 50
    `).all(projectId, user.id);
    response.json(rows);
  });

  router.get("/assets/:assetId/file",  async(request, response, next) => {
    const user = currentUser(response);
    const row = await ownerAsset(routeParam(request, "assetId"), user.id) as Record<string, unknown> & { storageKey: string };
    response.set({
      "Content-Type": String(row.mimeType),
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    const stream = storage.openReadStream(row.storageKey);
    stream.on("error", next);
    stream.pipe(response);
  });

  router.post("/projects/:projectId/jobs/render", async (request, response) => {
    const parsed = renderInputSchema.safeParse(request.body);
    if (!parsed.success) throw new VideoApiError(400, "Provide valid clips, trim points, and render settings.");
    let subtitleTrack: ReturnType<typeof parseSubRip>;
    try {
      subtitleTrack = parseSubRip(parsed.data.subtitleSrt);
    } catch (error) {
      throw new VideoApiError(400, error instanceof Error ? error.message : "Provide valid SubRip subtitles.");
    }
    const outputDuration = parsed.data.clips.reduce(
      (total, clip) => total + clip.endSeconds - clip.startSeconds,
      0,
    ) - (parsed.data.transition === "fade" ? parsed.data.clips.length - 1 : 0);
    if (subtitleTrack.cues.some((cue) => cue.end > outputDuration * 1000 + 50)) {
      throw new VideoApiError(400, "Subtitle cues must finish within the rendered video duration.");
    }
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    await ownerProject(projectId, user.id, true);
    const videoClipIds = parsed.data.clips.filter((clip) => clip.sourceType === "video").map((clip) => clip.assetId);
    if (parsed.data.musicAssetId && parsed.data.musicAssetId === parsed.data.voiceoverAssetId) {
      throw new VideoApiError(400, "Choose different audio assets for background music and voice-over.");
    }
    const audioAssetIds = [parsed.data.musicAssetId, parsed.data.voiceoverAssetId]
      .filter((id): id is string => Boolean(id));
    const assetIds = [...videoClipIds, ...audioAssetIds];
    const assetRows = assetIds.length ? await database.prepare(`
      SELECT id, kind, storage_key AS storageKey FROM video_assets
      WHERE project_id = ? AND id IN (${assetIds.map(() => "?").join(",")})
    `).all(projectId, ...assetIds) as Array<{ id: string; kind: VideoAssetKind; storageKey: string }> : [];
    if (assetRows.length !== new Set(assetIds).size) throw new VideoApiError(400, "Each selected clip and audio track must belong to this project.");
    const assetById = new Map(assetRows.map((asset) => [asset.id, asset]));
    const imageStorageKeys = new Map<string, string>();
    const photoSourceRefs: VideoPhotoSourceRef[] = [];
    for (const clip of parsed.data.clips) {
      if (clip.sourceType === "video") {
        if (assetById.get(clip.assetId)?.kind !== "clip") throw new VideoApiError(400, "Choose an uploaded video clip for the timeline.");
      } else {
        const image = clip.sourceType === "approved"
          ? await database.prepare(`
              SELECT result_storage_key AS storageKey FROM processing_jobs j
              JOIN projects p ON p.id = j.project_id
              WHERE j.id = ? AND j.project_id = ? AND p.owner_id = ? AND j.stage = 'cleaning'
                AND j.status = 'completed' AND j.approval_status = 'approved'
            `).get(clip.assetId, projectId, user.id) as { storageKey: string | null } | undefined
          : await database.prepare(`
              SELECT m.storage_key AS storageKey FROM media m JOIN projects p ON p.id = m.project_id
              WHERE m.id = ? AND m.project_id = ? AND p.owner_id = ?
            `).get(clip.assetId, projectId, user.id) as { storageKey: string } | undefined;
        if (!image?.storageKey) throw new VideoApiError(400, "Each photo slide must belong to this project; approved edits require approval.");
        imageStorageKeys.set(`${clip.sourceType}:${clip.assetId}`, image.storageKey);
        photoSourceRefs.push(clip.sourceType === "original"
          ? { sourceType: "original", mediaId: clip.assetId, processingJobId: null }
          : { sourceType: "approved", mediaId: null, processingJobId: clip.assetId });
      }
    }
    if (parsed.data.musicAssetId && assetById.get(parsed.data.musicAssetId)?.kind !== "music") {
      throw new VideoApiError(400, "Select a background music asset.");
    }
    if (parsed.data.voiceoverAssetId && assetById.get(parsed.data.voiceoverAssetId)?.kind !== "voiceover") {
      throw new VideoApiError(400, "Select a voice-over asset.");
    }
    let logoStorageKey: string | null = null;
    if (parsed.data.includeBrandLogo) {
      const brand = await database.prepare("SELECT logo_storage_key AS logoStorageKey FROM brand_settings WHERE owner_id = ?")
        .get(user.id) as { logoStorageKey: string | null } | undefined;
      if (!brand?.logoStorageKey) throw new VideoApiError(400, "Upload an official brand logo before enabling the logo overlay.");
      logoStorageKey = brand.logoStorageKey;
    }
    const byId = new Map(assetRows.map((asset) => [asset.id, asset.storageKey]));
    const jobId = randomUUID();
    const outputKey = `${jobId}_render.mp4`;
    const settings: Omit<VideoRenderSettings, "clips" | "musicAssetId" | "voiceoverAssetId"> = {
      preset: parsed.data.preset,
      transition: parsed.data.transition,
      stabilize: parsed.data.stabilize,
      exposure: parsed.data.exposure,
      contrast: parsed.data.contrast,
      saturation: parsed.data.saturation,
      musicVolume: parsed.data.musicVolume,
      voiceoverVolume: parsed.data.voiceoverVolume,
      includeSourceAudio: parsed.data.includeSourceAudio,
      sourceAudioVolume: parsed.data.sourceAudioVolume,
      cleanAudio: parsed.data.cleanAudio,
      normalizeAudio: parsed.data.normalizeAudio,
      subtitleSrt: subtitleTrack.normalized,
      textOverlay: parsed.data.textOverlay,
      textPosition: parsed.data.textPosition,
      includeBrandLogo: parsed.data.includeBrandLogo,
      logoPosition: parsed.data.logoPosition,
    };
    const submission: VideoWorkerSubmission = {
      id: jobId,
      type: "render",
      outputKey,
      input: {
        clips: parsed.data.clips.map((clip) => ({
          storageKey: clip.sourceType === "video"
            ? byId.get(clip.assetId) as string
            : imageStorageKeys.get(`${clip.sourceType}:${clip.assetId}`) as string,
          sourceType: clip.sourceType === "video" ? "video" : "image",
          startSeconds: clip.startSeconds,
          endSeconds: clip.endSeconds,
        })),
        musicStorageKey: parsed.data.musicAssetId ? byId.get(parsed.data.musicAssetId) ?? null : null,
        voiceoverStorageKey: parsed.data.voiceoverAssetId ? byId.get(parsed.data.voiceoverAssetId) ?? null : null,
        logoStorageKey,
        settings,
      },
    };
    response.status(202).json(await createJob(user, projectId, "render", submission, assetIds, photoSourceRefs));
  });

  router.post("/projects/:projectId/jobs/image-to-video", generationLimiter, async (request, response) => {
    const parsed = generationInputSchema.safeParse(request.body);
    if (!parsed.success) throw new VideoApiError(400, "Choose a project image and valid generation settings.");
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    await ownerProject(projectId, user.id, true);
    const image = parsed.data.sourceType === "approved"
      ? await database.prepare(`
          SELECT result_storage_key AS storageKey FROM processing_jobs j
          JOIN projects p ON p.id = j.project_id
          WHERE j.id = ? AND j.project_id = ? AND p.owner_id = ? AND j.stage = 'cleaning'
            AND j.status = 'completed' AND j.approval_status = 'approved'
        `).get(parsed.data.imageId, projectId, user.id) as { storageKey: string | null } | undefined
      : await database.prepare(`
          SELECT m.storage_key AS storageKey FROM media m JOIN projects p ON p.id = m.project_id
          WHERE m.id = ? AND m.project_id = ? AND p.owner_id = ?
        `).get(parsed.data.imageId, projectId, user.id) as { storageKey: string } | undefined;
    if (!image?.storageKey) throw new VideoApiError(400, "Choose an approved processed image or explicitly select an original from this project.");
    const motionText: Record<typeof parsed.data.motion, string> = {
      "slow-reveal": "A slow, gentle cinematic reveal with subtle camera movement.",
      "gentle-pan": "A very gentle lateral camera pan; keep all objects and structures fixed.",
      "foliage-water": "Only subtle natural foliage movement and water ripples; keep architecture, plants, paths, boundaries, and geometry in their exact original positions.",
    };
    const prompt = [
      parsed.data.prompt,
      motionText[parsed.data.motion],
      "Use a restrained documentary style. Preserve the source landscape composition and building geometry as much as the model permits. Do not add, remove, relocate, or redesign landscape elements. Generative output cannot guarantee exact preservation and must be reviewed by a person.",
    ].filter(Boolean).join(" ");
    const jobId = randomUUID();
    const outputKey = `${jobId}_generated.mp4`;
    const submission: VideoWorkerSubmission = {
      id: jobId,
      type: "image-to-video",
      outputKey,
      input: {
        sourceStorageKey: image.storageKey,
        prompt,
        motion: parsed.data.motion,
        durationSeconds: parsed.data.durationSeconds,
        preset: parsed.data.preset,
      },
    };
    response.status(202).json(await createJob(user, projectId, "image-to-video", submission, [], [{
      sourceType: parsed.data.sourceType,
      mediaId: parsed.data.sourceType === "original" ? parsed.data.imageId : null,
      processingJobId: parsed.data.sourceType === "approved" ? parsed.data.imageId : null,
    }]));
  });

  router.get("/projects/:projectId/jobs", async (request, response) => {
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    await ownerProject(projectId, user.id);
    const rows = await database.prepare(`${videoJobSelect}
      WHERE j.project_id = ? AND j.owner_id = ? ORDER BY j.created_at DESC LIMIT 50`)
      .all(projectId, user.id) as Array<Record<string, unknown>>;
    response.json(rows.map(mapJob));
  });
  router.get("/jobs/:jobId",  async(request, response) => {
    const user = currentUser(response);
    response.json(mapJob(await getJobForOwner(routeParam(request, "jobId"), user.id)));
  });
  router.post("/jobs/:jobId/refresh", async (request, response) => {
    const user = currentUser(response);
    response.json(await refreshJob(routeParam(request, "jobId"), user.id));
  });
  router.get("/jobs/:jobId/logs", async (request, response) => {
    const user = currentUser(response);
    await getJobForOwner(routeParam(request, "jobId"), user.id);
    if (provider) {
      response.json(await provider.getLogs(routeParam(request, "jobId")));
      return;
    }
    const rows = await database.prepare(`
      SELECT id, level, message, created_at AS createdAt FROM video_job_logs
      WHERE job_id = ? ORDER BY created_at
    `).all(routeParam(request, "jobId")) as VideoJobLog[];
    response.json(rows);
  });
  router.post("/jobs/:jobId/retry", async (request, response) => {
    const user = currentUser(response);
    const row = await getJobForOwner(routeParam(request, "jobId"), user.id);
    if (row.status !== "failed") throw new VideoApiError(409, "Only failed video jobs can be retried.");
    if (!provider) throw new VideoApiError(503, "Video worker is not configured.");
    try {
      await provider.retry(routeParam(request, "jobId"));
    } catch (error) {
      throw new VideoApiError(502, error instanceof Error ? error.message : "The video worker could not retry this job.");
    }
    await database.prepare(`
      UPDATE video_jobs SET status = 'queued', progress = 0, error_message = NULL, updated_at = ?
      WHERE id = ? AND owner_id = ?
    `).run(new Date().toISOString(), routeParam(request, "jobId"), user.id);
    await appendLog(routeParam(request, "jobId"), "info", "Retry requested by the user.");
    await logActivity(database, user.id, "video.processing.retry_requested", "video-job", routeParam(request, "jobId"), {
      projectId: String(row.projectId),
      jobType: String(row.type),
    });
    response.json(await refreshJob(routeParam(request, "jobId"), user.id));
  });
  router.post("/jobs/:jobId/regenerate", async (request, response) => {
    const user = currentUser(response);
    const previous = await getJobForOwner(routeParam(request, "jobId"), user.id);
    if (previous.status !== "completed" || !previous.resultStorageKey) {
      throw new VideoApiError(409, "Only completed video outputs can be regenerated.");
    }
    const previousSubmission = JSON.parse(String(previous.requestJson)) as VideoWorkerSubmission;
    const submission: VideoWorkerSubmission = {
      ...previousSubmission,
      id: randomUUID(),
      outputKey: `${randomUUID()}.mp4`,
    };
    const assetIds = (await database.prepare(`
      SELECT asset_id AS assetId FROM video_job_assets WHERE job_id = ?
    `).all(previous.id) as Array<{ assetId: string }>).map((asset) => asset.assetId);
    const photoSources = await database.prepare(`
      SELECT source_type AS sourceType, media_id AS mediaId, processing_job_id AS processingJobId
      FROM video_job_photo_sources WHERE job_id = ?
    `).all(previous.id) as VideoPhotoSourceRef[];
    response.status(202).json(await createJob(
      user,
      String(previous.projectId),
      previous.type as VideoJob["type"],
      submission,
      assetIds,
      photoSources,
    ));
  });
  router.patch("/jobs/:jobId/review", async (request, response) => {
    const parsed = z.object({ status: z.enum(["approved", "rejected"]) }).strict().safeParse(request.body);
    if (!parsed.success) throw new VideoApiError(400, "Choose approved or rejected.");
    const user = currentUser(response);
    const row = await getJobForOwner(routeParam(request, "jobId"), user.id);
    if (row.status !== "completed") throw new VideoApiError(409, "Only completed video outputs can be reviewed.");
    const now = new Date().toISOString();
    await database.transaction(async () => {
      await database.prepare(`
        UPDATE video_jobs SET review_status = ?, updated_at = ? WHERE id = ? AND owner_id = ?
      `).run(parsed.data.status, now, routeParam(request, "jobId"), user.id);
      await database.prepare(`
        UPDATE asset_reviews SET status = ?, reviewed_at = ?, reviewed_by = ?, updated_at = ?
        WHERE version_id = ? AND owner_id = ?
      `).run(parsed.data.status, now, user.id, now, routeParam(request, "jobId"), user.id);
      if (parsed.data.status === "rejected") {
        await setProjectWorkflowStatus(database, String(row.projectId), "changes-requested");
      } else {
        await setProjectWorkflowStatus(database, String(row.projectId), await projectReviewWorkflowStatus(database, String(row.projectId)));
      }
      await logActivity(database, user.id, `video.review.${parsed.data.status}`, "video-job", routeParam(request, "jobId"), {
        projectId: String(row.projectId),
      });
    })();
    await appendLog(routeParam(request, "jobId"), "info", `Video output ${parsed.data.status} by a user.`);
    response.json(mapJob(await getJobForOwner(routeParam(request, "jobId"), user.id)));
  });
  router.get("/jobs/:jobId/result",  async(request, response, next) => {
    const user = currentUser(response);
    const row = await getJobForOwner(routeParam(request, "jobId"), user.id);
    if (row.status !== "completed" || !row.resultStorageKey) {
      next(new VideoApiError(404, "Completed video output not found."));
      return;
    }
    response.set({
      "Content-Type": "video/mp4",
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    const stream = storage.openReadStream(String(row.resultStorageKey));
    stream.on("error", next);
    stream.pipe(response);
  });

  router.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (response.headersSent) return;
    if (error instanceof VideoApiError) {
      response.status(error.status).json({ error: error.message });
      return;
    }
    if (error instanceof multer.MulterError) {
      response.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({
        error: error.code === "LIMIT_FILE_SIZE"
          ? `Each video/audio file must be at most ${Math.floor(maxUploadBytes / 1024 / 1024)} MB.`
          : "Choose between 1 and 10 video/audio files.",
      });
      return;
    }
    next(error);
  });
  return router;
}

function routeParam(request: Request, name: string): string {
  const value = request.params[name];
  return typeof value === "string" ? value : "";
}

async function hashFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function readStreamWithLimit(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += bytes.length;
    if (totalBytes > maxBytes) {
      stream.destroy();
      throw new VideoApiError(413, "Transcription audio exceeds the 25 MB limit.");
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, totalBytes);
}

function safeOriginalName(name: string): string {
  const base = path.basename(name.replace(/\\/g, "/")).replace(/\p{Cc}/gu, "").trim();
  return (base || "upload").slice(0, 255);
}
