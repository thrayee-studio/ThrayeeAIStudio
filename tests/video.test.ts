import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import Database from "better-sqlite3";
import request from "supertest";
import { createApp } from "../server/app";
import { createDatabase } from "../server/db";
import type {
  VideoProcessingProvider,
  VideoWorkerLog,
  VideoWorkerStatus,
  VideoWorkerSubmission,
} from "../server/video-processing";
import type { AudioAiProvider } from "../server/audio-ai";
import type { VideoStudioCapabilities } from "../server/types";
import { adaptSqliteDatabase } from "./sqlite-database-adapter";

class FakeVideoProvider implements VideoProcessingProvider {
  readonly submissions: VideoWorkerSubmission[] = [];
  private readonly statuses = new Map<string, VideoWorkerStatus>();

  async getCapabilities(): Promise<VideoStudioCapabilities> {
    return {
      renderConfigured: true,
      generationConfigured: true,
      message: "Test worker is ready.",
      generationModel: "test-model",
    };
  }

  async submit(job: VideoWorkerSubmission): Promise<void> {
    this.submissions.push(job);
    this.setStatus(job.id, { id: job.id, status: "queued", progress: 0, attemptCount: 0 });
  }

  async getStatus(jobId: string): Promise<VideoWorkerStatus> {
    return this.statuses.get(jobId) ?? {
      id: jobId,
      status: "queued",
      progress: 0,
      attemptCount: 0,
    };
  }

  async getLogs(): Promise<VideoWorkerLog[]> {
    return [];
  }

  async retry(jobId: string): Promise<void> {
    this.setStatus(jobId, { id: jobId, status: "queued", progress: 0, attemptCount: 0 });
  }

  setStatus(jobId: string, status: VideoWorkerStatus): void {
    this.statuses.set(jobId, status);
  }
}

const root = mkdtempSync(path.join(tmpdir(), "thrayee-video-test-"));
const storagePath = path.join(root, "storage");
const database: Database.Database = createDatabase(path.join(root, "studio.sqlite"));
const appDatabase = adaptSqliteDatabase(database);
const setupToken = "phase-four-test-secret-with-at-least-32-characters";
const mp4 = Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, 0, 105, 115, 111, 109, 105, 115, 111, 50]);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=", "base64");
const mp3 = Buffer.from("fffb9064".repeat(12), "hex");
const generatedMp3 = Buffer.from("fff39064".repeat(12), "hex");
const provider = new FakeVideoProvider();
const app = createApp({
  database: appDatabase,
  storagePath,
  maxUploadBytes: 1024 * 1024,
  maxVideoUploadBytes: 1024 * 1024,
  setupToken,
  secureCookies: false,
  videoProcessor: provider,
});
const client = request.agent(app);
let projectId = "";
let clipId = "";

before(async () => {
  await client.post("/api/auth/setup").send({
    setupToken,
    email: "video-test@thrayeestudio.in",
    displayName: "Video Test",
    password: "GardenStudioPassword!2026",
  }).expect(201);
  const project = await client.post("/api/projects").send({
    name: "Video test project",
    location: "Hyderabad, India",
    category: "residential-landscaping",
  }).expect(201);
  projectId = project.body.id as string;
});

after(() => {
  database.close();
  rmSync(root, { recursive: true, force: true });
});

test("protects video APIs and stores verified uploads immutably with duplicate detection", async () => {
  assert.equal((await request(app).get(`/api/video/projects/${projectId}/assets`)).status, 401);
  const uploaded = await client.post(`/api/video/projects/${projectId}/clips`)
    .attach("files", mp4, { filename: "courtyard.mp4", contentType: "video/mp4" })
    .expect(201);
  assert.equal(uploaded.body.length, 1);
  assert.equal(uploaded.body[0].mimeType, "video/mp4");
  assert.equal(uploaded.body[0].sizeBytes, mp4.length);
  clipId = uploaded.body[0].id as string;
  const storedPath = path.join(storagePath, readdirStorageKey(database, clipId));
  assert.deepEqual(readFileSync(storedPath), mp4);

  const duplicate = await client.post(`/api/video/projects/${projectId}/clips`)
    .attach("files", mp4, { filename: "duplicate.mp4", contentType: "video/mp4" });
  assert.equal(duplicate.status, 409);

  const invalid = await client.post(`/api/video/projects/${projectId}/clips`)
    .attach("files", Buffer.from("not a video"), { filename: "bad.mp4", contentType: "video/mp4" });
  assert.equal(invalid.status, 415);
  const spoofed = await client.post(`/api/video/projects/${projectId}/clips`)
    .attach("files", png, { filename: "spoof.mp4", contentType: "video/mp4" });
  assert.equal(spoofed.status, 415);
  assert.equal((await client.get(`/api/video/projects/${projectId}/assets`)).body.length, 1);
});

test("validates project-scoped timelines, submits render jobs, polls results, and records review", async () => {
  const otherProject = await client.post("/api/projects").send({
    name: "Separate video project",
    location: "Hyderabad, India",
    category: "other",
  }).expect(201);
  const crossProject = await client.post(`/api/video/projects/${otherProject.body.id}/jobs/render`)
    .send(renderSettings([{ assetId: clipId, sourceType: "video", startSeconds: 0, endSeconds: 3 }]));
  assert.equal(crossProject.status, 400);

  const invalid = await client.post(`/api/video/projects/${projectId}/jobs/render`).send(renderSettings([{
    assetId: randomUUID(),
    sourceType: "video",
    startSeconds: 0,
    endSeconds: 3,
  }]));
  assert.equal(invalid.status, 400);

  const created = await client.post(`/api/video/projects/${projectId}/jobs/render`)
    .send({
      ...renderSettings([{ assetId: clipId, sourceType: "video", startSeconds: 0, endSeconds: 3 }]),
      subtitleSrt: "1\n00:00:00,000 --> 00:00:01,000\nGarden",
    })
    .expect(202);
  assert.equal(created.body.status, "queued");
  const submission = provider.submissions.at(-1);
  assert.ok(submission && submission.type === "render");
  assert.equal(submission.input.clips[0].storageKey, readdirStorageKey(database, clipId));
  assert.match(submission.input.settings.subtitleSrt, /Garden/);
  provider.setStatus(created.body.id, {
    id: created.body.id,
    status: "completed",
    progress: 100,
    attemptCount: 1,
    resultKey: submission.outputKey,
  });
  writeFileSync(path.join(storagePath, submission.outputKey), mp4);
  assert.equal((await client.get(`/api/video/jobs/${created.body.id}`)).body.status, "queued");
  const ready = await client.post(`/api/video/jobs/${created.body.id}/refresh`).send({}).expect(200);
  assert.equal(ready.body.status, "completed");
  const downloaded = await client.get(ready.body.resultUrl).expect(200);
  assert.deepEqual(downloaded.body, mp4);
  const outputReview = (await client.get("/api/workflow/approvals")).body.items.find(
    (item: { versionId: string }) => item.versionId === created.body.id,
  );
  assert.equal(outputReview.assetType, "video");
  assert.equal(outputReview.status, "pending");
  const reviewed = await client.patch(`/api/video/jobs/${created.body.id}/review`).send({ status: "approved" });
  assert.equal(reviewed.body.reviewStatus, "approved");
  assert.equal((await client.get(`/api/workflow/reviews/${outputReview.id}/history`)).body[0].status, "approved");

  const failedJob = await client.post(`/api/video/projects/${projectId}/jobs/render`)
    .send(renderSettings([{ assetId: clipId, sourceType: "video", startSeconds: 0, endSeconds: 3 }]))
    .expect(202);
  provider.setStatus(failedJob.body.id, {
    id: failedJob.body.id,
    status: "failed",
    progress: 0,
    attemptCount: 1,
    error: "Worker failure.",
  });
  assert.equal((await client.get(`/api/video/jobs/${failedJob.body.id}`)).body.status, "queued");
  assert.equal((await client.post(`/api/video/jobs/${failedJob.body.id}/refresh`).send({})).body.status, "failed");
  const failedQueue = await client.get("/api/workflow/approvals");
  assert.equal(failedQueue.body.failures.some((failure: { id: string }) => failure.id === failedJob.body.id), true);
  const retried = await client.post(`/api/video/jobs/${failedJob.body.id}/retry`).send({});
  assert.equal(retried.status, 200);
  assert.equal(retried.body.status, "queued");
  const retriedQueue = await client.get("/api/workflow/approvals");
  assert.equal(retriedQueue.body.failures.some((failure: { id: string }) => failure.id === failedJob.body.id), false);
  const projectActivity = await client.get(`/api/workflow/projects/${projectId}/activity`).expect(200);
  assert.ok(projectActivity.body.some((entry: { eventType: string; targetId: string }) =>
    entry.eventType === "video.processing.failed" && entry.targetId === failedJob.body.id,
  ));
  assert.ok(projectActivity.body.some((entry: { eventType: string; targetId: string }) =>
    entry.eventType === "video.processing.retry_requested" && entry.targetId === failedJob.body.id,
  ));

  await client.post(`/api/projects/${projectId}/archive`).send({ archived: true }).expect(200);
  assert.equal((await client.get(`/api/video/projects/${projectId}/assets`)).body.length, 1);
  await client.post(`/api/projects/${projectId}/archive`).send({ archived: false }).expect(200);
});

test("queues generation only for an explicitly selected original and reports unavailable mode honestly", async () => {
  const photo = await client.post(`/api/projects/${projectId}/media`)
    .attach("files", png, { filename: "garden.png", contentType: "image/png" })
    .expect(201);
  const generated = await client.post(`/api/video/projects/${projectId}/jobs/image-to-video`).send({
    imageId: photo.body[0].id,
    sourceType: "original",
    prompt: "Slow reveal",
    motion: "slow-reveal",
    durationSeconds: 3,
    preset: "instagram-reels",
  }).expect(202);
  const submission = provider.submissions.at(-1);
  assert.ok(submission && submission.type === "image-to-video");
  assert.match(submission.input.prompt, /cannot guarantee exact preservation/i);
  assert.equal(generated.body.reviewStatus, "pending");
  assert.equal((await client.delete(`/api/media/${photo.body[0].id}`)).status, 409);

  const withoutWorker = createApp({
    database: appDatabase,
    storagePath,
    maxUploadBytes: 1024 * 1024,
    setupToken,
    secureCookies: false,
    videoProcessor: null,
  });
  const noWorkerClient = request.agent(withoutWorker);
  await noWorkerClient.post("/api/auth/login").send({
    email: "video-test@thrayeestudio.in",
    password: "GardenStudioPassword!2026",
  }).expect(200);
  const status = await noWorkerClient.get("/api/video/status").expect(200);
  assert.equal(status.body.renderConfigured, false);
  assert.equal(status.body.generationConfigured, false);
});

test("supports project-owned voice-over upload, speech generation, and editable transcription subtitles", async () => {
  const unavailable = await client.get("/api/video/audio/status").expect(200);
  assert.equal(unavailable.body.speechConfigured, false);
  await client.post(`/api/video/projects/${projectId}/voiceovers/generate`).send({
    text: "Welcome to the garden.",
    voice: "alloy",
    speed: 1,
  }).expect(503);

  const audioProvider: AudioAiProvider = {
    transcriptionModel: "test-transcription",
    speechModel: "test-speech",
    async generateSpeech() { return generatedMp3; },
    async transcribe(input) {
      assert.deepEqual(input.bytes, generatedMp3);
      return {
        text: "Welcome to the garden.",
        language: "en",
        segments: [{ start: 0, end: 2, text: "Welcome to the garden." }],
      };
    },
  };
  const audioApp = createApp({
    database: appDatabase,
    storagePath,
    maxUploadBytes: 1024 * 1024,
    maxVideoUploadBytes: 1024 * 1024,
    setupToken,
    secureCookies: false,
    videoProcessor: provider,
    audioProvider,
  });
  const audioClient = request.agent(audioApp);
  await audioClient.post("/api/auth/login").send({
    email: "video-test@thrayeestudio.in",
    password: "GardenStudioPassword!2026",
  }).expect(200);

  const uploaded = await audioClient.post(`/api/video/projects/${projectId}/voiceovers/upload`)
    .attach("file", mp3, { filename: "narration.mp3", contentType: "audio/mpeg" })
    .expect(201);
  assert.equal(uploaded.body[0].kind, "voiceover");
  assert.deepEqual(readFileSync(path.join(storagePath, readdirStorageKey(database, uploaded.body[0].id))), mp3);

  const generated = await audioClient.post(`/api/video/projects/${projectId}/voiceovers/generate`).send({
    text: "Welcome to the garden.",
    voice: "alloy",
    speed: 1,
    style: "",
  }).expect(201);
  assert.equal(generated.body.kind, "voiceover");

  const transcription = await audioClient.post(`/api/video/projects/${projectId}/transcriptions`)
    .send({ assetId: generated.body.id })
    .expect(201);
  assert.equal(transcription.body.text, "Welcome to the garden.");
  assert.match(transcription.body.subtitlesSrt, /00:00:00,000 --> 00:00:02,000/);
  assert.equal((await audioClient.get(`/api/video/projects/${projectId}/transcriptions`).expect(200)).body.length, 1);
  const renderSettingsWithVoiceover = renderSettings([{
    assetId: clipId,
    sourceType: "video",
    startSeconds: 0,
    endSeconds: 3,
  }]);
  renderSettingsWithVoiceover.voiceoverAssetId = generated.body.id;
  renderSettingsWithVoiceover.subtitleSrt = transcription.body.subtitlesSrt;
  await audioClient.post(`/api/video/projects/${projectId}/jobs/render`)
    .send(renderSettingsWithVoiceover).expect(202);
  const renderSubmission = provider.submissions.at(-1);
  assert.ok(renderSubmission && renderSubmission.type === "render");
  assert.equal(renderSubmission.input.voiceoverStorageKey, readdirStorageKey(database, generated.body.id));

  await audioClient.post(`/api/video/projects/${projectId}/jobs/render`).send({
    ...renderSettings([{
      assetId: clipId,
      sourceType: "video",
      startSeconds: 0,
      endSeconds: 3,
    }]),
    subtitleSrt: "1\n00:00:00,000 --> 00:00:04,000\nToo long",
  }).expect(400);
  const otherProject = await audioClient.post("/api/projects").send({
    name: "Other transcription project",
    location: "Hyderabad, India",
    category: "other",
  }).expect(201);
  await audioClient.post(`/api/video/projects/${otherProject.body.id}/transcriptions`)
    .send({ assetId: generated.body.id }).expect(404);
});

function renderSettings(clips: Array<{
  assetId: string;
  sourceType: "video" | "approved" | "original";
  startSeconds: number;
  endSeconds: number;
}>) {
  return {
    clips,
    preset: "instagram-reels",
    transition: "cut",
    stabilize: false,
    exposure: 0,
    contrast: 1,
    saturation: 1,
    musicAssetId: null,
    musicVolume: 0.6,
    voiceoverAssetId: null,
    voiceoverVolume: 1,
    includeSourceAudio: true,
    sourceAudioVolume: 1,
    cleanAudio: false,
    normalizeAudio: false,
    subtitleSrt: "",
    textOverlay: "",
    textPosition: "bottom",
    includeBrandLogo: false,
    logoPosition: "bottom-right",
  };
}

function readdirStorageKey(db: Database.Database, assetId: string): string {
  const row = db.prepare("SELECT storage_key AS storageKey FROM video_assets WHERE id = ?")
    .get(assetId) as { storageKey: string };
  return row.storageKey;
}
