export type ProjectStatus = "planning" | "in-progress" | "completed";
export type ProjectWorkflowStatus =
  | "draft"
  | "uploaded"
  | "processing"
  | "ready-for-review"
  | "changes-requested"
  | "approved"
  | "exported"
  | "published";
export type ProjectCategory =
  | "residential-landscaping"
  | "villa-landscaping"
  | "rooftop-gardens"
  | "terrace-gardens"
  | "balcony-gardens"
  | "commercial-landscaping"
  | "courtyard-landscaping"
  | "other";

export interface Project {
  id: string;
  name: string;
  clientName: string;
  location: string;
  category: ProjectCategory;
  status: ProjectStatus;
  workflowStatus: ProjectWorkflowStatus;
  description: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  mediaCount: number;
  coverMediaId: string | null;
}

export interface MediaItem {
  id: string;
  projectId: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  width: number | null;
  height: number | null;
  createdAt: string;
  uploadStatus: "stored";
  projectName?: string;
  isProcessing?: boolean;
}

export type PhotoJobStage = "analysis" | "cleaning";
export type PhotoJobStatus = "queued" | "running" | "completed" | "failed";
export type PhotoApprovalStatus = "pending" | "approved" | "rejected";

export interface PhotoEnhancementSettings {
  exposure: number;
  contrast: number;
  whiteBalance: number;
  sharpness: number;
  noiseReduction: number;
  resolutionScale: 1 | 2;
  naturalColor: number;
}

export interface MaskStroke {
  mode: "include" | "protect";
  points: Array<{ x: number; y: number }>;
  width: number;
}

export interface PhotoProcessingJob {
  id: string;
  projectId: string;
  mediaId: string;
  parentJobId: string | null;
  stage: PhotoJobStage;
  status: PhotoJobStatus;
  attemptCount: number;
  errorMessage: string | null;
  settings: PhotoEnhancementSettings;
  maskEdits: MaskStroke[];
  modelName: string | null;
  modelVersion: string | null;
  analysisUrl: string | null;
  maskUrl: string | null;
  resultUrl: string | null;
  approvalStatus: PhotoApprovalStatus;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface ProcessingJobLog {
  id: string;
  level: "info" | "warning" | "error";
  message: string;
  createdAt: string;
}

export type CreativePlatform = "instagram" | "youtube";
export type CreativeFormat =
  | "instagram-portrait"
  | "instagram-story"
  | "instagram-square"
  | "youtube-thumbnail"
  | "youtube-community"
  | "carousel"
  | "before-after";
export type CampaignStatus = "draft" | "ready" | "exported" | "archived";
export type CreativeTextKind =
  | "instagram-caption"
  | "youtube-title"
  | "youtube-description"
  | "instagram-hashtags"
  | "youtube-hashtags"
  | "project-description"
  | "advertising-copy"
  | "lead-cta"
  | "seo-description";
export type CreativeFont = "Manrope" | "DM Sans" | "Georgia" | "Playfair Display";

export interface BrandSettings {
  brandName: "Thrayee Studio";
  logoUrl: string | null;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  backgroundColor: string;
  fontFamily: CreativeFont;
  phone: string;
  email: string;
  website: string;
  location: string;
  standardCta: string;
  updatedAt: string;
}

export interface CreativeImageRef {
  id: string;
  sourceType: "approved" | "original";
}

export interface CreativeImage {
  id: string;
  sourceType: "approved" | "original";
  projectId: string;
  mediaId: string;
  name: string;
  imageUrl: string;
  originalUrl: string;
  width: number | null;
  height: number | null;
  isApproved: boolean;
  createdAt: string;
}

export interface CreativeLayout {
  headlineX: number;
  headlineY: number;
  headlineSize: number;
  alignment: "left" | "center" | "right";
  overlayOpacity: number;
}

export interface CreativeTemplate {
  id: string;
  name: string;
  format: CreativeFormat;
  layout: CreativeLayout;
  builtIn: boolean;
  createdAt?: string;
}

export interface MarketingCampaign {
  id: string;
  projectId: string;
  projectName: string;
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
  templateId: string | null;
  layout: CreativeLayout;
  currentRevisionId: string | null;
  revisionNumber: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreativeExportResult {
  id: string;
  reviewId: string;
  versionNumber: number;
  filename: string;
  previewUrl: string;
  downloadUrl: string;
}

export type AssetReviewType = "photo-original" | "photo-processed" | "creative" | "video";
export type AssetReviewStatus = "pending" | "approved" | "rejected" | "changes_requested";

export interface ReviewComment {
  id: string;
  body: string;
  actorName: string;
  createdAt: string;
}

export interface AssetReviewItem {
  id: string;
  projectId: string;
  projectName: string;
  assetType: AssetReviewType;
  assetId: string;
  versionId: string;
  familyId: string;
  versionNumber: number;
  status: AssetReviewStatus;
  filename: string;
  mimeType: string;
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  reviewedAt: string | null;
  isCurrent: boolean;
  previewUrl: string;
  downloadUrl: string;
  comments: ReviewComment[];
}

export interface ApprovalCounts {
  pending: number;
  approved: number;
  rejected: number;
  changesRequested: number;
  failures: number;
}

export interface ApprovalCenterData {
  items: AssetReviewItem[];
  counts: ApprovalCounts;
  failures: WorkflowFailure[];
}

export interface WorkflowFailure {
  id: string;
  projectId: string;
  projectName: string;
  assetType: "photo" | "video";
  errorMessage: string;
  createdAt: string;
}

export interface ProjectActivity {
  id: string;
  eventType: string;
  targetType: string;
  targetId: string | null;
  actorName: string;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  role: "admin" | "member";
}

export interface DashboardMetrics {
  totalProjects: number;
  activeProjects: number;
  uploadedPhotos: number;
  processingJobs: number;
  pendingApprovals: number;
  completedProjects: number;
  recentProjects: Project[];
}

export type VideoAssetKind = "clip" | "music" | "voiceover";
export type VideoPreset = "instagram-reels" | "youtube-shorts" | "youtube-video" | "square";
export type VideoJobType = "render" | "image-to-video";
export type VideoJobStatus = "queued" | "running" | "completed" | "failed";
export type VideoReviewStatus = "pending" | "approved" | "rejected";
export type VideoMotion = "slow-reveal" | "gentle-pan" | "foliage-water";

export interface VideoAsset {
  id: string;
  projectId: string;
  kind: VideoAssetKind;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  fileUrl: string;
}

export interface AudioTranscriptionRecord {
  id: string;
  projectId: string;
  sourceAssetId: string;
  text: string;
  subtitlesSrt: string;
  language: string | null;
  model: string;
  createdAt: string;
}

export interface AudioStudioCapabilities {
  transcriptionConfigured: boolean;
  speechConfigured: boolean;
  message: string;
}

export type SocialProvider = "instagram" | "youtube";

export interface SocialProviderCapability {
  provider: SocialProvider;
  configured: boolean;
  oauthConfigured: boolean;
  publishingConfigured: boolean;
  connected: boolean;
  message: string;
}

export interface SocialAccount {
  id: string;
  provider: SocialProvider;
  providerAccountId: string;
  displayName: string;
  connectedAt: string;
}

export interface SocialPostContent {
  text: string;
  mediaUrls?: string[];
}

export interface SocialPost {
  id: string;
  accountId: string;
  provider: SocialProvider;
  content: SocialPostContent;
  contentHash: string;
  status: "draft" | "scheduled" | "queued" | "published" | "failed";
  scheduledAt: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SocialPublicationJob {
  id: string;
  postId: string;
  status: "queued" | "running" | "published" | "failed";
  errorMessage: string | null;
  providerPostId: string | null;
  providerPostUrl: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface SocialPublishingAnalytics {
  postsByStatus: Record<SocialPost["status"], number>;
  jobsByStatus: Record<SocialPublicationJob["status"], number>;
  totalPosts: number;
  totalJobs: number;
}

export interface VideoClipEdit {
  assetId: string;
  sourceType: "video" | "approved" | "original";
  startSeconds: number;
  endSeconds: number;
}

export interface VideoRenderSettings {
  clips: VideoClipEdit[];
  preset: VideoPreset;
  transition: "cut" | "fade";
  stabilize: boolean;
  exposure: number;
  contrast: number;
  saturation: number;
  musicAssetId: string | null;
  musicVolume: number;
  voiceoverAssetId: string | null;
  voiceoverVolume: number;
  includeSourceAudio: boolean;
  sourceAudioVolume: number;
  cleanAudio: boolean;
  normalizeAudio: boolean;
  subtitleSrt: string;
  textOverlay: string;
  textPosition: "top" | "center" | "bottom";
  includeBrandLogo: boolean;
  logoPosition: "top-left" | "top-right" | "bottom-left" | "bottom-right";
}

export interface VideoGenerationSettings {
  imageId: string;
  sourceType: "approved" | "original";
  prompt: string;
  motion: VideoMotion;
  durationSeconds: 3 | 4 | 5;
  preset: VideoPreset;
}

export interface VideoJob {
  id: string;
  projectId: string;
  projectName: string;
  type: VideoJobType;
  status: VideoJobStatus;
  progress: number;
  attemptCount: number;
  errorMessage: string | null;
  resultUrl: string | null;
  modelName: string | null;
  modelVersion: string | null;
  reviewStatus: VideoReviewStatus;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface VideoJobLog {
  id: string;
  level: "info" | "warning" | "error";
  message: string;
  createdAt: string;
}

export interface VideoStudioCapabilities {
  renderConfigured: boolean;
  generationConfigured: boolean;
  message: string;
  generationModel: string | null;
}
