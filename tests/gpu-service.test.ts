import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import type { Application } from "express";
import request from "supertest";
import type { GpuPipelineInput, GpuPipelineOutput, RunpodProvider } from "../gpu-service/runpod";
import { createGpuServiceApp } from "../gpu-service/app";
import { adaptSqliteDatabase } from "./sqlite-database-adapter";

const root = mkdtempSync(path.join(tmpdir(), "thrayee-gpu-test-"));
const token = "gpu-service-test-secret-with-at-least-32-characters";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=", "base64");
const submitted: GpuPipelineInput[] = [];
const provider: RunpodProvider = {
  configured: true,
  async submit(input) {
    submitted.push(input);
    return `remote-${input.jobId}`;
  },
  async getStatus(remoteId) {
    const job = submitted.find((input) => `remote-${input.jobId}` === remoteId);
    assert.ok(job);
    const common: GpuPipelineOutput = {
      maskBase64: png.toString("base64"),
      maskMimeType: "image/png",
      modelName: "test-adapter",
      modelVersion: "fixture-1",
    };
    return {
      status: "completed",
      output: job.stage === "analysis"
        ? { ...common, analysisBase64: png.toString("base64"), analysisMimeType: "image/png" }
        : { ...common, processedBase64: png.toString("base64"), processedMimeType: "image/png" },
    };
  },
};

const database = new Database(path.join(root, "queue.sqlite"));
database.pragma("foreign_keys = ON");
const app = await createGpuServiceApp({
  database: adaptSqliteDatabase(database),
  storagePath: path.join(root, "artifacts"),
  token,
  provider,
  maxConcurrentJobs: 1,
  retryLimit: 2,
});

after(() => {
  database.close();
  rmSync(root, { recursive: true, force: true });
});

async function waitForStatus(jobId: string, expected: string): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const response = await request(app).get(`/v1/jobs/${jobId}`).set("Authorization", `Bearer ${token}`);
    if (response.body.status === expected) return response.body as Record<string, unknown>;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`GPU job ${jobId} did not reach ${expected}.`);
}

test("requires service authentication and submits work only when requested", async () => {
  const invalidTokenDatabase = new Database(":memory:");
  await assert.rejects(createGpuServiceApp({
    database: adaptSqliteDatabase(invalidTokenDatabase),
    storagePath: path.join(root, "invalid-token"),
    token: "",
  }), /token must contain at least 32 characters/i);
  await assert.rejects(createGpuServiceApp({
    database: adaptSqliteDatabase(invalidTokenDatabase),
    storagePath: path.join(root, "blank-token"),
    token: " ".repeat(32),
  }), /token must contain at least 32 characters/i);
  invalidTokenDatabase.close();
  assert.equal((await request(app).get("/health")).status, 401);
  assert.equal((await request(app).get("/health").set("Authorization", `Bearer ${token}`)).body.providerConfigured, true);
  assert.equal(submitted.length, 0);

  const missingMask = await request(app).post("/v1/jobs").set("Authorization", `Bearer ${token}`).send({
    id: "89c7332e-69c5-4765-a11a-7aa4c412a0b2",
    stage: "cleaning",
    fileName: "garden.png",
    mimeType: "image/png",
    originalBase64: png.toString("base64"),
    settings: { resolutionScale: 1 },
    maskEdits: [],
  });
  assert.equal(missingMask.status, 400);
  assert.equal(submitted.length, 0);
});

test("validates and stores separate analysis, mask, and cleaned image artifacts", async () => {
  const analysisId = "89c7332e-69c5-4765-a11a-7aa4c412a0b2";
  const analysisSubmission = {
    id: analysisId,
    stage: "analysis",
    fileName: "../garden.png",
    mimeType: "image/png",
    originalBase64: png.toString("base64"),
    settings: { resolutionScale: 1 },
    maskEdits: [],
  };
  const analysisResponse = await request(app).post("/v1/jobs")
    .set("Authorization", `Bearer ${token}`)
    .send(analysisSubmission);
  assert.equal(analysisResponse.status, 202);
  assert.equal((await request(app).post("/v1/jobs").set("Authorization", `Bearer ${token}`).send(analysisSubmission)).status, 200);
  assert.equal((await request(app).post("/v1/jobs").set("Authorization", `Bearer ${token}`)
    .send({ ...analysisSubmission, settings: { resolutionScale: 2 } })).status, 409);
  const analysis = await waitForStatus(analysisId, "completed");
  assert.deepEqual(analysis.assets, ["analysis", "mask"]);
  const analysisAsset = await request(app).get(`/v1/jobs/${analysisId}/assets/analysis`).set("Authorization", `Bearer ${token}`);
  const maskAsset = await request(app).get(`/v1/jobs/${analysisId}/assets/mask`).set("Authorization", `Bearer ${token}`);
  assert.deepEqual(analysisAsset.body, png);
  assert.deepEqual(maskAsset.body, png);
  assert.equal(analysisAsset.headers["content-type"], "image/png");

  const concurrentId = "45d46132-eb09-40c1-adf1-82fbf4943b19";
  const concurrentSubmission = { ...analysisSubmission, id: concurrentId };
  const concurrentResponses = await Promise.all([
    request(app).post("/v1/jobs").set("Authorization", `Bearer ${token}`).send(concurrentSubmission),
    request(app).post("/v1/jobs").set("Authorization", `Bearer ${token}`).send(concurrentSubmission),
  ]);
  assert.deepEqual(concurrentResponses.map((response) => response.status).sort(), [200, 202]);
  await waitForStatus(concurrentId, "completed");
  assert.equal(submitted.filter((input) => input.jobId === concurrentId).length, 1);

  const cleaningId = "c3c2b9fc-bffc-4d82-bced-1a2c079d2c99";
  const cleaningResponse = await request(app).post("/v1/jobs")
    .set("Authorization", `Bearer ${token}`)
    .send({
      id: cleaningId,
      stage: "cleaning",
      fileName: "garden.png",
      mimeType: "image/png",
      originalBase64: png.toString("base64"),
      maskBase64: png.toString("base64"),
      settings: { resolutionScale: 1 },
      maskEdits: [{ mode: "protect", width: 0.02, points: [{ x: 0.5, y: 0.5 }] }],
    });
  assert.equal(cleaningResponse.status, 202);
  const cleaning = await waitForStatus(cleaningId, "completed");
  assert.deepEqual(cleaning.assets, ["mask", "processed"]);
  assert.equal(submitted.length, 3);
  assert.equal(submitted[2].maskBase64, png.toString("base64"));
  assert.ok(submitted[2].protectedElements.length > 0);

  const result = await request(app).get(`/v1/jobs/${cleaningId}/assets/processed`).set("Authorization", `Bearer ${token}`);
  assert.deepEqual(result.body, png);
  const logs = await request(app).get(`/v1/jobs/${cleaningId}/logs`).set("Authorization", `Bearer ${token}`);
  assert.equal(logs.body.some((entry: { message: string }) => entry.message.includes("artifacts stored")), true);
});

test("counts failed provider submissions against the retry limit", async () => {
  const retryDatabase = new Database(path.join(root, "submit-failure.sqlite"));
  let submitCount = 0;
  const failingProvider: RunpodProvider = {
    configured: true,
    async submit() {
      submitCount += 1;
      throw new Error(`Temporary provider submission failure for ${token}.`);
    },
    async getStatus() {
      throw new Error("A status check should not run after submission failure.");
    },
  };
  const retryApp = await createGpuServiceApp({
    database: adaptSqliteDatabase(retryDatabase),
    storagePath: path.join(root, "submit-failure-artifacts"),
    token,
    provider: failingProvider,
    retryLimit: 1,
  });
  const id = "13f58dab-e471-4d7e-a293-ef3d0aaea4bd";
  await request(retryApp).post("/v1/jobs").set("Authorization", `Bearer ${token}`).send({
    id,
    stage: "analysis",
    fileName: "garden.png",
    mimeType: "image/png",
    originalBase64: png.toString("base64"),
    settings: { resolutionScale: 1 },
    maskEdits: [],
  }).expect(202);
  const failed = await waitForStatusWithApp(retryApp, id, token, "failed");
  assert.match(String(failed.error), /Temporary provider submission failure/);
  assert.equal(String(failed.error).includes(token), false);
  assert.equal(submitCount, 1);
  const failureLogs = await request(retryApp).get(`/v1/jobs/${id}/logs`)
    .set("Authorization", `Bearer ${token}`).expect(200);
  assert.equal(failureLogs.body.some((entry: { message: string }) => entry.message.includes(token)), false);
  assert.equal((retryDatabase.prepare("SELECT attempt_count AS count FROM gpu_jobs WHERE id = ?").get(id) as { count: number }).count, 1);
  retryDatabase.close();
});

test("recovers a persisted remote GPU job without resubmitting it", async () => {
  const recoveryDatabase = new Database(path.join(root, "recovery.sqlite"));
  const recoveryStorage = path.join(root, "recovery-artifacts");
  await createGpuServiceApp({ database: adaptSqliteDatabase(recoveryDatabase), storagePath: recoveryStorage, token });
  const id = "df9e8657-8fa9-4303-9ea1-72117a9d160d";
  const inputKey = `${id}_source.png`;
  writeFileSync(path.join(recoveryStorage, inputKey), png);
  const exhaustedId = "d47224a3-4f84-4b9f-867a-7fdcd3842df4";
  const exhaustedInputKey = `${exhaustedId}_source.png`;
  writeFileSync(path.join(recoveryStorage, exhaustedInputKey), png);
  recoveryDatabase.prepare(`
    INSERT INTO gpu_jobs (
      id, stage, status, attempt_count, remote_job_id, input_key, mask_input_key,
      source_mime_type, file_name, settings_json, mask_edits_json, created_at, updated_at
    ) VALUES (?, 'analysis', 'running', 1, 'remote-recovery', ?, NULL, 'image/png', 'garden.png', '{}', '[]', ?, ?)
  `).run(id, inputKey, new Date().toISOString(), new Date().toISOString());
  recoveryDatabase.prepare(`
    INSERT INTO gpu_jobs (
      id, stage, status, attempt_count, input_key, mask_input_key,
      source_mime_type, file_name, settings_json, mask_edits_json, created_at, updated_at
    ) VALUES (?, 'analysis', 'running', 2, ?, NULL, 'image/png', 'garden.png', '{}', '[]', ?, ?)
  `).run(exhaustedId, exhaustedInputKey, new Date().toISOString(), new Date().toISOString());
  let submitCount = 0;
  const recoveryProvider: RunpodProvider = {
    configured: true,
    async submit() {
      submitCount += 1;
      throw new Error("Recovered remote job should not be resubmitted.");
    },
    async getStatus() {
      return {
        status: "completed",
        output: {
          analysisBase64: png.toString("base64"),
          analysisMimeType: "image/png",
          maskBase64: png.toString("base64"),
          maskMimeType: "image/png",
        },
      };
    },
  };
  const recoveredApp = await createGpuServiceApp({
    database: adaptSqliteDatabase(recoveryDatabase),
    storagePath: recoveryStorage,
    token,
    provider: recoveryProvider,
    retryLimit: 2,
  });
  await waitForStatusWithApp(recoveredApp, id, token, "completed");
  const exhausted = await waitForStatusWithApp(recoveredApp, exhaustedId, token, "failed");
  assert.match(String(exhausted.error), /attempt limit during worker recovery/i);
  assert.equal(submitCount, 0);
  assert.equal((recoveryDatabase.prepare("SELECT attempt_count AS count FROM gpu_jobs WHERE id = ?").get(id) as { count: number }).count, 1);
  recoveryDatabase.close();
});

test("reports a missing RunPod configuration as a failed job rather than success", async () => {
  const noProviderDatabase = new Database(path.join(root, "unconfigured.sqlite"));
  const noProviderApp = await createGpuServiceApp({
    database: adaptSqliteDatabase(noProviderDatabase),
    storagePath: path.join(root, "unconfigured-artifacts"),
    token,
  });
  const id = "72605441-527e-43b6-9c84-d57195ea2b0d";
  const accepted = await request(noProviderApp).post("/v1/jobs")
    .set("Authorization", `Bearer ${token}`)
    .send({
      id,
      stage: "analysis",
      fileName: "garden.png",
      mimeType: "image/png",
      originalBase64: png.toString("base64"),
      settings: { resolutionScale: 1 },
      maskEdits: [],
    });
  assert.equal(accepted.status, 202);
  const failed = await waitForStatusWithApp(noProviderApp, id, token, "failed");
  assert.match(String(failed.error), /RunPod is not configured/);
  noProviderDatabase.close();
});

async function waitForStatusWithApp(
  service: Application,
  jobId: string,
  authToken: string,
  expected: string,
): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const response = await request(service).get(`/v1/jobs/${jobId}`).set("Authorization", `Bearer ${authToken}`);
    if (response.body.status === expected) return response.body as Record<string, unknown>;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`GPU job ${jobId} did not reach ${expected}.`);
}
