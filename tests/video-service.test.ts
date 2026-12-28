import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import request from "supertest";
import { createVideoServiceApp } from "../video-service/app";
import { buildFfmpegArgs, type VideoRenderer } from "../video-service/ffmpeg";
import { RunpodWanProvider } from "../video-service/runpod";
import type { VideoWorkerSubmission } from "../server/video-processing";
import { adaptSqliteDatabase } from "./sqlite-database-adapter";

const root = mkdtempSync(path.join(tmpdir(), "thrayee-video-worker-test-"));
const storagePath = path.join(root, "storage");
const database = new Database(path.join(root, "worker.sqlite"));
const token = "video-worker-test-token-with-at-least-32-characters";
const mp4 = Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, 0, 105, 115, 111, 109, 105, 115, 111, 50]);

after(() => {
  database.close();
  rmSync(root, { recursive: true, force: true });
});

test("authenticates worker access, persists jobs, validates MP4 output, and supports failure retry", async () => {
  const invalidTokenDatabase = new Database(":memory:");
  await assert.rejects(createVideoServiceApp({
    database: adaptSqliteDatabase(invalidTokenDatabase),
    storagePath: path.join(root, "invalid-token"),
    token: "",
  }), /token must contain at least 32 characters/i);
  await assert.rejects(createVideoServiceApp({
    database: adaptSqliteDatabase(invalidTokenDatabase),
    storagePath: path.join(root, "blank-token"),
    token: " ".repeat(32),
  }), /token must contain at least 32 characters/i);
  invalidTokenDatabase.close();
  assert.equal((await request(app).get("/health")).status, 401);
  const submission = renderSubmission("6db283fc-c625-42c7-a1ab-b1fe5230cc7a");
  await request(app).post("/v1/jobs").set("Authorization", `Bearer ${token}`).send(submission).expect(202);
  await request(app).post("/v1/jobs").set("Authorization", `Bearer ${token}`).send(submission).expect(200);
  await request(app).post("/v1/jobs").set("Authorization", `Bearer ${token}`)
    .send({ ...submission, outputKey: "different-output.mp4" }).expect(409);
  await request(app).post("/v1/jobs").set("Authorization", `Bearer ${token}`)
    .send({ ...submission, outputKey: submission.input.clips[0].storageKey }).expect(400);
  const complete = await waitForStatus(app, submission.id, "completed");
  assert.equal(complete.progress, 100);
  assert.equal(complete.resultKey, submission.outputKey);
  assert.equal(renderer.calls, 1);
  const logs = await request(app).get(`/v1/jobs/${submission.id}/logs`).set("Authorization", `Bearer ${token}`).expect(200);
  assert.ok(logs.body.some((entry: { message: string }) => entry.message.includes("verified")));

  renderer.failNext = true;
  const failedSubmission = renderSubmission("ac842645-fd13-43b5-8a5a-d406d364cc23");
  await request(app).post("/v1/jobs").set("Authorization", `Bearer ${token}`).send(failedSubmission).expect(202);
  const failed = await waitForStatus(app, failedSubmission.id, "failed");
  assert.match(failed.error ?? "", /simulated render failure/i);
  await request(app).post(`/v1/jobs/${failedSubmission.id}/retry`).set("Authorization", `Bearer ${token}`).expect(200);
  const retried = await waitForStatus(app, failedSubmission.id, "completed");
  assert.equal(retried.attemptCount, 1);
});

test("does not exceed the retry limit when recovering an interrupted worker job", async () => {
  const recoveryDatabase = new Database(path.join(root, "recovery.sqlite"));
  const recoveryStorage = path.join(root, "recovery-storage");
  await createVideoServiceApp({ database: adaptSqliteDatabase(recoveryDatabase), storagePath: recoveryStorage, token });
  const submission = renderSubmission("a9169406-e250-4408-8eec-a036a9fa55fd");
  recoveryDatabase.prepare(`
    INSERT INTO video_worker_jobs (
      id, type, status, progress, attempt_count, request_json, output_key, created_at, updated_at
    ) VALUES (?, 'render', 'running', 45, 1, ?, ?, ?, ?)
  `).run(
    submission.id,
    JSON.stringify(submission),
    submission.outputKey,
    new Date().toISOString(),
    new Date().toISOString(),
  );
  const recoveryRenderer = new FakeRenderer(recoveryStorage);
  const recoveredApp = await createVideoServiceApp({
    database: adaptSqliteDatabase(recoveryDatabase),
    storagePath: recoveryStorage,
    token,
    renderer: recoveryRenderer,
    retryLimit: 1,
  });
  const failed = await waitForStatus(recoveredApp, submission.id, "failed");
  assert.match(failed.error ?? "", /attempt limit during worker recovery/i);
  assert.equal(recoveryRenderer.calls, 0);
  recoveryDatabase.close();
});

test("builds safe FFmpeg arguments for photo slides, branding, transitions, and soundtrack", () => {
  const submission = renderSubmission("70a9df76-cd75-4a2d-b928-776dd44c57ad");
  assert.equal(submission.type, "render");
  if (submission.type !== "render") throw new Error("Expected render submission.");
  submission.input.clips = [
    { storageKey: "original-photo.png", sourceType: "image", startSeconds: 0, endSeconds: 4 },
    { storageKey: "approved-photo.png", sourceType: "image", startSeconds: 0, endSeconds: 5 },
  ];
  submission.input.settings.transition = "fade";
  submission.input.settings.includeBrandLogo = true;
  submission.input.settings.textOverlay = "Courtyard garden";
  submission.input.settings.subtitleSrt = "1\n00:00:00,000 --> 00:00:01,000\nGarden";
  submission.input.voiceoverStorageKey = "voiceover.mp3";
  const args = buildFfmpegArgs(
    submission,
    ["C:\\shared\\original-photo.png", "C:\\shared\\approved-photo.png"],
    "C:\\shared\\result.mp4",
    [4, 5],
    {
      logoPath: "C:\\shared\\official-logo.png",
      musicPath: "C:\\shared\\music.mp3",
      voiceoverPath: "C:\\shared\\voiceover.mp3",
      textPath: "C:\\temp\\caption.txt",
      subtitlePath: "C:\\temp\\captions.srt",
      fontPath: "C:\\fonts\\DejaVuSans.ttf",
    },
  );
  assert.ok(args.includes("-max_pixels"));
  assert.ok(args.includes("50000000"));
  const filterGraph = args[args.indexOf("-filter_complex") + 1];
  assert.match(filterGraph, /setpts=PTS-STARTPTS/);
  assert.match(filterGraph, /scale=1080:1920/);
  assert.match(filterGraph, /xfade=transition=fade/);
  assert.match(filterGraph, /drawtext=/);
  assert.match(filterGraph, /subtitles=filename=/);
  assert.match(filterGraph, /overlay=/);
  assert.match(filterGraph, /\[3:a\]/);
  assert.match(filterGraph, /\[4:a\]/);
  assert.match(filterGraph, /amix=inputs=2/);
  assert.ok(args.includes("[aout]"));
});

test("mixes source audio, music, voice-over, subtitles, and loudness processing in one render graph", () => {
  const submission = renderSubmission("d37b4c32-5bc5-4952-9c52-7e754006524b");
  assert.equal(submission.type, "render");
  if (submission.type !== "render") throw new Error("Expected render submission.");
  submission.input.clips = [
    { storageKey: "clip-one.mp4", sourceType: "video", startSeconds: 0, endSeconds: 3 },
    { storageKey: "clip-two.mp4", sourceType: "video", startSeconds: 0, endSeconds: 4 },
  ];
  submission.input.settings.transition = "fade";
  submission.input.settings.cleanAudio = true;
  submission.input.settings.normalizeAudio = true;
  submission.input.settings.subtitleSrt = "1\n00:00:00,000 --> 00:00:01,000\nNarration";
  const args = buildFfmpegArgs(
    submission,
    ["C:\\shared\\clip-one.mp4", "C:\\shared\\clip-two.mp4"],
    "C:\\shared\\render.mp4",
    [3, 4],
    {
      musicPath: "C:\\shared\\music.mp3",
      voiceoverPath: "C:\\shared\\voiceover.mp3",
      subtitlePath: "C:\\temp\\captions.srt",
      sourceHasAudio: [true, true],
      fontPath: "C:\\fonts\\DejaVuSans.ttf",
    },
  );
  const filterGraph = args[args.indexOf("-filter_complex") + 1];
  assert.match(filterGraph, /\[0:a\].*highpass=f=80,lowpass=f=12000/s);
  assert.match(filterGraph, /acrossfade=d=1/);
  assert.match(filterGraph, /amix=inputs=3/);
  assert.match(filterGraph, /loudnorm=I=-16:TP=-1\.5:LRA=11/);
  assert.ok(args.includes("[aout]"));
});

test("bounds and validates the RunPod result contract", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/run")) return Response.json({ id: "runpod-job-1" });
      return Response.json({ status: "COMPLETED", output: { videoBase64: mp4.toString("base64"), videoMimeType: "video/mp4" } });
    };
    const provider = new RunpodWanProvider("test-key", "endpoint-123", "Wan2.2-TI2V-5B");
    const id = await provider.submit({
      jobId: "job-id",
      model: provider.model,
      imageBase64: "AA==",
      mimeType: "image/png",
      prompt: "Preserve the original layout.",
      motion: "slow-reveal",
      durationSeconds: 3,
      preset: "instagram-reels",
    });
    assert.equal(id, "runpod-job-1");
    const status = await provider.getStatus(id);
    assert.equal(status.status, "completed");
    assert.equal(status.output?.videoMimeType, "video/mp4");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function renderSubmission(id: string): Extract<VideoWorkerSubmission, { type: "render" }> {
  return {
    id,
    type: "render",
    outputKey: `${id}_render.mp4`,
    input: {
      clips: [{
        storageKey: "source-clip.mp4",
        sourceType: "video",
        startSeconds: 0,
        endSeconds: 3,
      }],
      musicStorageKey: null,
      voiceoverStorageKey: null,
      logoStorageKey: null,
      settings: {
        preset: "instagram-reels",
        transition: "cut",
        stabilize: false,
        exposure: 0,
        contrast: 1,
        saturation: 1,
        musicVolume: 0.6,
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
      },
    },
  };
}

interface WorkerStatusResponse {
  id: string;
  status: string;
  progress: number;
  attemptCount: number;
  error?: string;
  resultKey?: string;
}

async function waitForStatus(
  service: Awaited<ReturnType<typeof createVideoServiceApp>>,
  id: string,
  expected: string,
): Promise<WorkerStatusResponse> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await request(service).get(`/v1/jobs/${id}`).set("Authorization", `Bearer ${token}`);
    const body = response.body as WorkerStatusResponse;
    if (body.status === expected) return body;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Video worker job ${id} did not reach ${expected}.`);
}

class FakeRenderer implements VideoRenderer {
  calls = 0;
  failNext = false;

  constructor(private readonly storageDirectory: string) {}

  async isConfigured(): Promise<boolean> {
    return true;
  }

  async render(job: Extract<VideoWorkerSubmission, { type: "render" }>, progress: (value: number, message?: string) => void): Promise<void> {
    this.calls += 1;
    progress(50, "Mock render is running.");
    if (this.failNext) {
      this.failNext = false;
      throw new Error("Simulated render failure.");
    }
    writeFileSync(path.join(this.storageDirectory, job.outputKey), mp4);
  }
}

const renderer = new FakeRenderer(storagePath);
const app = await createVideoServiceApp({ database: adaptSqliteDatabase(database), storagePath, token, renderer, retryLimit: 1 });
