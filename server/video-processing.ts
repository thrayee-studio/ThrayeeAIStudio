import { z } from "zod";
import type {
  VideoMotion,
  VideoPreset,
  VideoRenderSettings,
  VideoStudioCapabilities,
  VideoJobStatus,
} from "./types.js";

export type VideoWorkerSubmission =
  | {
      id: string;
      type: "render";
      outputKey: string;
      input: {
        clips: Array<{ storageKey: string; sourceType: "video" | "image"; startSeconds: number; endSeconds: number }>;
        musicStorageKey: string | null;
        voiceoverStorageKey: string | null;
        logoStorageKey: string | null;
        settings: Omit<VideoRenderSettings, "clips" | "musicAssetId" | "voiceoverAssetId">;
      };
    }
  | {
      id: string;
      type: "image-to-video";
      outputKey: string;
      input: {
        sourceStorageKey: string;
        prompt: string;
        motion: VideoMotion;
        durationSeconds: number;
        preset: VideoPreset;
      };
    };

export interface VideoWorkerStatus {
  id: string;
  status: VideoJobStatus;
  progress: number;
  attemptCount: number;
  error?: string;
  resultKey?: string;
  modelName?: string;
  modelVersion?: string;
}

export interface VideoWorkerLog {
  id: string;
  level: "info" | "warning" | "error";
  message: string;
  createdAt: string;
}

export interface VideoProcessingProvider {
  getCapabilities(): Promise<VideoStudioCapabilities>;
  submit(job: VideoWorkerSubmission): Promise<void>;
  getStatus(jobId: string): Promise<VideoWorkerStatus>;
  getLogs(jobId: string): Promise<VideoWorkerLog[]>;
  retry(jobId: string): Promise<void>;
}

const workerStatusSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(["queued", "running", "completed", "failed"]),
  progress: z.number().int().min(0).max(100),
  attemptCount: z.number().int().min(0),
  error: z.string().max(1000).optional(),
  resultKey: z.string().max(255).optional(),
  modelName: z.string().max(200).optional(),
  modelVersion: z.string().max(200).optional(),
});

const workerLogsSchema = z.array(z.object({
  id: z.string().uuid(),
  level: z.enum(["info", "warning", "error"]),
  message: z.string().max(1000),
  createdAt: z.string(),
}));

const capabilitiesSchema = z.object({
  renderConfigured: z.boolean(),
  generationConfigured: z.boolean(),
  message: z.string().max(1000),
  generationModel: z.string().max(200).nullable(),
});

export class HttpVideoProcessingProvider implements VideoProcessingProvider {
  private readonly baseUrl: URL;

  constructor(baseUrl: string, private readonly token: string) {
    this.baseUrl = new URL(baseUrl);
    const localHttp = this.baseUrl.protocol === "http:"
      && ["localhost", "127.0.0.1", "::1"].includes(this.baseUrl.hostname);
    if (this.baseUrl.protocol !== "https:" && !localHttp) {
      throw new Error("VIDEO_SERVICE_URL must use HTTPS except for localhost during development.");
    }
    if (this.baseUrl.username || this.baseUrl.password || this.baseUrl.hash) {
      throw new Error("VIDEO_SERVICE_URL must not contain credentials or a fragment.");
    }
    this.baseUrl.pathname = `${this.baseUrl.pathname.replace(/\/+$/, "")}/`;
  }

  async getCapabilities(): Promise<VideoStudioCapabilities> {
    const parsed = capabilitiesSchema.safeParse(await (await this.request("v1/status")).json());
    if (!parsed.success) throw new Error("Video worker returned invalid capability information.");
    return parsed.data;
  }

  async submit(job: VideoWorkerSubmission): Promise<void> {
    const response = await this.request("v1/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(job),
    });
    const result = await response.json() as { id?: unknown };
    if (result.id !== job.id) throw new Error("Video worker returned an unexpected job ID.");
  }

  async getStatus(jobId: string): Promise<VideoWorkerStatus> {
    const parsed = workerStatusSchema.safeParse(await (await this.request(`v1/jobs/${encodeURIComponent(jobId)}`)).json());
    if (!parsed.success) throw new Error("Video worker returned invalid job status.");
    return {
      id: parsed.data.id,
      status: parsed.data.status,
      progress: parsed.data.progress,
      attemptCount: parsed.data.attemptCount,
      error: parsed.data.error,
      resultKey: parsed.data.resultKey,
      modelName: parsed.data.modelName,
      modelVersion: parsed.data.modelVersion,
    };
  }

  async getLogs(jobId: string): Promise<VideoWorkerLog[]> {
    const parsed = workerLogsSchema.safeParse(await (await this.request(`v1/jobs/${encodeURIComponent(jobId)}/logs`)).json());
    if (!parsed.success) throw new Error("Video worker returned invalid job logs.");
    return parsed.data;
  }

  async retry(jobId: string): Promise<void> {
    await this.request(`v1/jobs/${encodeURIComponent(jobId)}/retry`, { method: "POST" });
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    let response: Response;
    try {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${this.token}`);
      response = await fetch(new URL(path, this.baseUrl), {
        ...init,
        headers,
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error("Video rendering worker is unavailable. Check its URL and network connectivity.");
    }
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: unknown } | null;
      const message = typeof body?.error === "string" ? body.error.slice(0, 500) : "";
      throw new Error(message || `Video rendering worker returned HTTP ${response.status}.`);
    }
    return response;
  }
}

export function createVideoProcessingProviderFromEnv(): VideoProcessingProvider | undefined {
  const url = process.env.VIDEO_SERVICE_URL?.trim();
  const token = process.env.VIDEO_SERVICE_TOKEN?.trim();
  if (!url && !token) return undefined;
  if (!url || !token) {
    throw new Error("Configure both VIDEO_SERVICE_URL and VIDEO_SERVICE_TOKEN to enable video processing.");
  }
  if (token.length < 32) throw new Error("VIDEO_SERVICE_TOKEN must contain at least 32 characters.");
  return new HttpVideoProcessingProvider(url, token);
}
