import type {
  AuthUser,
  AudioStudioCapabilities,
  AudioTranscriptionRecord,
  ApprovalCenterData,
  AssetReviewItem,
  BrandSettings,
  CampaignStatus,
  CreativeFormat,
  CreativeImage,
  CreativeImageRef,
  CreativeExportResult,
  CreativeLayout,
  CreativePlatform,
  CreativeTemplate,
  CreativeTextKind,
  DashboardMetrics,
  MarketingCampaign,
  MaskStroke,
  MediaItem,
  PhotoEnhancementSettings,
  PhotoProcessingJob,
  ProcessingJobLog,
  Project,
  ProjectCategory,
  ProjectActivity,
  ProjectStatus,
  SocialAccount,
  SocialPost,
  SocialPostContent,
  SocialProvider,
  SocialProviderCapability,
  SocialPublishingAnalytics,
  SocialPublicationJob,
  VideoAsset,
  VideoGenerationSettings,
  VideoJob,
  VideoJobLog,
  VideoRenderSettings,
  VideoStudioCapabilities,
} from "../server/types";
import type { TtsVoiceId } from "../server/audio-ai";

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", ...init });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new ApiRequestError(response.status, body?.error || `Request failed (${response.status}).`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export class ApiRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export interface ProjectInput {
  name: string;
  clientName: string;
  location: string;
  category: ProjectCategory;
  status: ProjectStatus;
  description: string;
}

export interface ProjectFilters {
  q?: string;
  status?: ProjectStatus | "";
  category?: ProjectCategory | "";
  archived?: boolean;
}

export interface SetupStatus {
  setupRequired: boolean;
  setupEnabled: boolean;
}

export interface RuntimeStatus {
  databaseMode: "disabled" | "sqlite";
  persistentData: boolean;
}

export const api = {
  getRuntimeStatus: () => request<RuntimeStatus>("/api/runtime-status"),
  getSetupStatus: () => request<SetupStatus>("/api/auth/setup/status"),
  setup: (values: { setupToken: string; email: string; displayName: string; password: string }) =>
    request<{ user: AuthUser }>("/api/auth/setup", jsonPost(values)),
  login: (values: { email: string; password: string }) =>
    request<{ user: AuthUser }>("/api/auth/login", jsonPost(values)),
  getCurrentUser: () => request<{ user: AuthUser }>("/api/auth/me"),
  logout: () => request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  updateProfile: (values: { email: string; displayName: string }) =>
    request<{ user: AuthUser }>("/api/auth/profile", { ...jsonPost(values), method: "PATCH" }),
  changePassword: (values: { currentPassword: string; newPassword: string }) =>
    request<{ ok: boolean }>("/api/auth/password", jsonPost(values)),
  getDashboard: () => request<DashboardMetrics>("/api/dashboard"),
  listProjects: (filters: ProjectFilters = {}) => {
    const query = new URLSearchParams();
    if (filters.q) query.set("q", filters.q);
    if (filters.status) query.set("status", filters.status);
    if (filters.category) query.set("category", filters.category);
    if (filters.archived) query.set("archived", "true");
    const suffix = query.size ? `?${query.toString()}` : "";
    return request<Project[]>(`/api/projects${suffix}`);
  },
  getProject: (id: string) => request<Project>(`/api/projects/${id}`),
  createProject: (values: ProjectInput) => request<Project>("/api/projects", jsonPost(values)),
  updateProject: (id: string, values: Partial<ProjectInput> & { coverMediaId?: string | null }) =>
    request<Project>(`/api/projects/${id}`, { ...jsonPost(values), method: "PATCH" }),
  archiveProject: (id: string, archived: boolean) =>
    request<{ ok: boolean; archived: boolean }>(`/api/projects/${id}/archive`, jsonPost({ archived })),
  listMedia: (projectId: string) => request<MediaItem[]>(`/api/projects/${projectId}/media`),
  listAllMedia: () => request<MediaItem[]>("/api/media"),
  getPhotoProcessingStatus: () => request<{ configured: boolean; message: string }>("/api/photo-processing/status"),
  listPhotoJobs: (projectId: string) => request<PhotoProcessingJob[]>(`/api/projects/${projectId}/photo-jobs`),
  createPhotoJob: (projectId: string, values: {
    mediaId: string;
    stage: "analysis" | "cleaning";
    parentJobId?: string;
    settings: PhotoEnhancementSettings;
    maskEdits: MaskStroke[];
  }) => request<PhotoProcessingJob>(`/api/projects/${projectId}/photo-jobs`, jsonPost(values)),
  getPhotoJob: (jobId: string) => request<PhotoProcessingJob>(`/api/photo-jobs/${jobId}`),
  refreshPhotoJob: (jobId: string) => request<PhotoProcessingJob>(`/api/photo-jobs/${jobId}/refresh`, jsonPost({})),
  retryPhotoJob: (jobId: string) => request<PhotoProcessingJob>(`/api/photo-jobs/${jobId}/retry`, jsonPost({})),
  decidePhotoJob: (jobId: string, status: "approved" | "rejected") =>
    request<PhotoProcessingJob>(`/api/photo-jobs/${jobId}/approval`, { ...jsonPost({ status }), method: "PATCH" }),
  regeneratePhotoJob: (jobId: string) =>
    request<PhotoProcessingJob>(`/api/photo-jobs/${jobId}/regenerate`, jsonPost({})),
  getPhotoJobLogs: (jobId: string) => request<ProcessingJobLog[]>(`/api/photo-jobs/${jobId}/logs`),
  getCreativeStatus: () => request<{ configured: boolean; message: string }>("/api/creative/status"),
  getBrandSettings: () => request<BrandSettings>("/api/creative/brand"),
  updateBrandSettings: (values: Partial<Omit<BrandSettings, "logoUrl" | "updatedAt">>) =>
    request<BrandSettings>("/api/creative/brand", { ...jsonPost(values), method: "PATCH" }),
  uploadBrandLogo: (file: File, onProgress: (progress: number) => void) =>
    uploadSingleFile<BrandSettings>("/api/creative/brand/logo", "logo", file, onProgress),
  listCreativeImages: (projectId: string, includeOriginals = false) => {
    const query = new URLSearchParams({ projectId });
    if (includeOriginals) query.set("includeOriginals", "true");
    return request<CreativeImage[]>(`/api/creative/images?${query}`);
  },
  listCreativeTemplates: () => request<CreativeTemplate[]>("/api/creative/templates"),
  createCreativeTemplate: (values: { name: string; format: CreativeFormat; layout: CreativeLayout }) =>
    request<CreativeTemplate>("/api/creative/templates", jsonPost(values)),
  deleteCreativeTemplate: (id: string) =>
    request<{ ok: boolean }>(`/api/creative/templates/${id}`, { method: "DELETE" }),
  listCampaigns: () => request<MarketingCampaign[]>("/api/creative/campaigns"),
  saveCampaign: (
    values: {
      projectId: string;
      templateId: string | null;
      name: string;
      platform: CreativePlatform;
      format: CreativeFormat;
      headline: string;
      caption: string;
      hashtags: string;
      youtubeHashtags: string;
      cta: string;
      projectDescription: string;
      adCopy: string;
      seoDescription: string;
      youtubeTitle: string;
      youtubeDescription: string;
      status: CampaignStatus;
      imageRefs: CreativeImageRef[];
      layout: CreativeLayout;
    },
    id?: string,
  ) => request<MarketingCampaign>(id ? `/api/creative/campaigns/${id}` : "/api/creative/campaigns", {
    ...jsonPost(values),
    method: id ? "PATCH" : "POST",
  }),
  saveCampaignExport: (campaignId: string, file: File, slot: string, onProgress: (progress: number) => void) =>
    uploadSingleFile<CreativeExportResult>(
      `/api/creative/campaigns/${campaignId}/export`,
      "file",
      file,
      onProgress,
      { slot },
    ),
  generateCreativeText: (values: { projectId: string; kind: CreativeTextKind; instructions: string }) =>
    request<{ content: string }>("/api/creative/generate", jsonPost(values)),
  getVideoCapabilities: () => request<VideoStudioCapabilities>("/api/video/status"),
  listVideoAssets: (projectId: string) => request<VideoAsset[]>(`/api/video/projects/${projectId}/assets`),
  uploadVideoClips: (projectId: string, files: File[], onProgress: (progress: number) => void) =>
    uploadFiles<VideoAsset[]>(`/api/video/projects/${projectId}/clips`, files, onProgress),
  uploadVideoMusic: (projectId: string, file: File, onProgress: (progress: number) => void) =>
    uploadSingleFile<VideoAsset[]>(`/api/video/projects/${projectId}/music`, "file", file, onProgress),
  getAudioStudioCapabilities: () => request<AudioStudioCapabilities>("/api/video/audio/status"),
  uploadVideoVoiceover: (projectId: string, file: File, onProgress: (progress: number) => void) =>
    uploadSingleFile<VideoAsset[]>(`/api/video/projects/${projectId}/voiceovers/upload`, "file", file, onProgress),
  generateVideoVoiceover: (projectId: string, values: { text: string; voice: TtsVoiceId; speed: number; style: string }) =>
    request<VideoAsset>(`/api/video/projects/${projectId}/voiceovers/generate`, jsonPost(values)),
  transcribeVideoAudio: (projectId: string, values: { assetId: string; language?: string }) =>
    request<AudioTranscriptionRecord>(`/api/video/projects/${projectId}/transcriptions`, jsonPost(values)),
  listVideoTranscriptions: (projectId: string) =>
    request<AudioTranscriptionRecord[]>(`/api/video/projects/${projectId}/transcriptions`),
  getSocialCapabilities: () => request<SocialProviderCapability[]>("/api/social/status"),
  listSocialAccounts: () => request<SocialAccount[]>("/api/social/accounts"),
  startSocialOAuth: (provider: SocialProvider) =>
    request<{ authorizationUrl: string; expiresAt: string }>(`/api/social/accounts/${provider}/oauth`, jsonPost({})),
  disconnectSocialAccount: (accountId: string) =>
    request<{ ok: boolean }>(`/api/social/accounts/${accountId}`, { method: "DELETE" }),
  listSocialPosts: () => request<SocialPost[]>("/api/social/posts"),
  createSocialPost: (values: {
    accountId: string;
    content: SocialPostContent;
    scheduledAt: string | null;
    idempotencyKey: string;
  }) => request<SocialPost>("/api/social/posts", jsonPost(values)),
  updateSocialPost: (postId: string, values: { content: SocialPostContent; scheduledAt: string | null }) =>
    request<SocialPost>(`/api/social/posts/${postId}`, { ...jsonPost(values), method: "PATCH" }),
  approveSocialPost: (postId: string) =>
    request<SocialPost>(`/api/social/posts/${postId}/approve`, jsonPost({})),
  queueSocialPost: (postId: string, idempotencyKey: string) =>
    request<SocialPublicationJob>(`/api/social/posts/${postId}/publish`, jsonPost({ idempotencyKey })),
  listSocialJobs: () => request<SocialPublicationJob[]>("/api/social/jobs"),
  getSocialAnalytics: () => request<SocialPublishingAnalytics>("/api/social/analytics"),
  getAdminSocialAnalytics: () => request<SocialPublishingAnalytics>("/api/social/admin/analytics"),
  processSocialJob: (jobId: string) =>
    request<SocialPublicationJob>(`/api/social/jobs/${jobId}/process`, jsonPost({})),
  createVideoRenderJob: (projectId: string, values: VideoRenderSettings) =>
    request<VideoJob>(`/api/video/projects/${projectId}/jobs/render`, jsonPost(values)),
  createImageToVideoJob: (projectId: string, values: VideoGenerationSettings) =>
    request<VideoJob>(`/api/video/projects/${projectId}/jobs/image-to-video`, jsonPost(values)),
  listVideoJobs: (projectId: string) => request<VideoJob[]>(`/api/video/projects/${projectId}/jobs`),
  getVideoJob: (jobId: string) => request<VideoJob>(`/api/video/jobs/${jobId}`),
  refreshVideoJob: (jobId: string) => request<VideoJob>(`/api/video/jobs/${jobId}/refresh`, jsonPost({})),
  getVideoJobLogs: (jobId: string) => request<VideoJobLog[]>(`/api/video/jobs/${jobId}/logs`),
  retryVideoJob: (jobId: string) => request<VideoJob>(`/api/video/jobs/${jobId}/retry`, jsonPost({})),
  regenerateVideoJob: (jobId: string) =>
    request<VideoJob>(`/api/video/jobs/${jobId}/regenerate`, jsonPost({})),
  reviewVideoJob: (jobId: string, status: "approved" | "rejected") =>
    request<VideoJob>(`/api/video/jobs/${jobId}/review`, { ...jsonPost({ status }), method: "PATCH" }),
  uploadMedia: async (projectId: string, file: File, onProgress: (progress: number) => void) => {
    const uploaded = await uploadFiles<MediaItem[]>(`/api/projects/${projectId}/media`, [file], onProgress);
    if (!uploaded[0]) throw new Error("The server did not confirm the uploaded image.");
    return uploaded[0];
  },
  deleteMedia: (mediaId: string) => request<{ ok: boolean }>(`/api/media/${mediaId}`, { method: "DELETE" }),
  getApprovalCenter: () => request<ApprovalCenterData>("/api/workflow/approvals"),
  reviewAsset: (reviewId: string, status: "approved" | "rejected" | "changes_requested", comment?: string) =>
    request<AssetReviewItem>(`/api/workflow/reviews/${reviewId}`, {
      ...jsonPost({ status, comment }),
      method: "PATCH",
    }),
  addReviewComment: (reviewId: string, body: string) =>
    request<{ id: string; body: string; actorName: string; createdAt: string }>(
      `/api/workflow/reviews/${reviewId}/comments`,
      jsonPost({ body }),
    ),
  getReviewHistory: (reviewId: string) =>
    request<AssetReviewItem[]>(`/api/workflow/reviews/${reviewId}/history`),
  getProjectActivity: (projectId: string) =>
    request<ProjectActivity[]>(`/api/workflow/projects/${projectId}/activity`),
  downloadProjectPackage: async (projectId: string, reviewIds?: string[]) => {
    const url = `/api/workflow/projects/${projectId}/package`;
    const response = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reviewIds ? { reviewIds } : {}),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: string } | null;
      throw new ApiRequestError(response.status, body?.error || `Request failed (${response.status}).`);
    }
    return response.blob();
  },
};

function jsonPost(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

function uploadFiles<T>(url: string, files: File[], onProgress: (progress: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const body = new FormData();
    for (const file of files) body.append("files", file);
    xhr.open("POST", url);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onerror = () => reject(new Error("Upload connection failed. Check your connection and try again."));
    xhr.onabort = () => reject(new Error("Upload was cancelled."));
    xhr.onload = () => {
      let payload: unknown;
      try {
        payload = JSON.parse(xhr.responseText) as unknown;
      } catch {
        reject(new Error("The server returned an invalid upload response."));
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        const message = typeof payload === "object" && payload !== null && "error" in payload && typeof payload.error === "string"
          ? payload.error
          : "Upload failed.";
        reject(new ApiRequestError(xhr.status, message));
        return;
      }
      resolve(payload as T);
    };
    xhr.send(body);
  });
}

function uploadSingleFile<T>(
  url: string,
  fieldName: string,
  file: File,
  onProgress: (progress: number) => void,
  fields: Record<string, string> = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const body = new FormData();
    body.append(fieldName, file);
    for (const [name, value] of Object.entries(fields)) body.append(name, value);
    xhr.open("POST", url);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onerror = () => reject(new Error("Upload connection failed. Check your connection and try again."));
    xhr.onload = () => {
      let payload: unknown;
      try {
        payload = JSON.parse(xhr.responseText) as unknown;
      } catch {
        reject(new Error("The server returned an invalid upload response."));
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        const message = typeof payload === "object" && payload !== null && "error" in payload && typeof payload.error === "string"
          ? payload.error
          : "Upload failed.";
        reject(new ApiRequestError(xhr.status, message));
        return;
      }
      resolve(payload as T);
    };
    xhr.send(body);
  });
}

export const originalUrl = (mediaId: string) => `/api/media/${mediaId}/original`;
export const photoJobAssetUrl = (jobId: string, role: "analysis" | "mask" | "processed") =>
  `/api/photo-jobs/${jobId}/assets/${role}`;
