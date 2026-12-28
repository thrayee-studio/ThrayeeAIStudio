import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import request from "supertest";
import { createApp } from "../server/app";
import { createDatabase } from "../server/db";
import type { PhotoProcessorRequest, PhotoProcessorResult, PhotoProcessingProvider } from "../server/photo-processing";
import { adaptSqliteDatabase } from "./sqlite-database-adapter";

const root = mkdtempSync(path.join(tmpdir(), "thrayee-photo-api-test-"));
const storagePath = path.join(root, "originals");
const database: Database.Database = createDatabase(path.join(root, "studio.sqlite"));
const appDatabase = adaptSqliteDatabase(database);
const setupToken = "photo-api-test-setup-secret-at-least-32-characters";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=", "base64");
const submitted = new Map<string, PhotoProcessorRequest>();
let nextProviderJob = 0;
const processor: PhotoProcessingProvider = {
  async submit(job) {
    const id = `photo-provider-job-${++nextProviderJob}`;
    submitted.set(id, job);
    return id;
  },
  async getStatus(id): Promise<PhotoProcessorResult> {
    const job = submitted.get(id);
    assert.ok(job);
    const mask = { mimeType: "image/png", base64: png.toString("base64") };
    return {
      status: "completed",
      modelName: "test-photo-adapter",
      modelVersion: "fixture-1",
      assets: job.stage === "analysis"
        ? { analysis: mask, mask }
        : { mask, processed: mask },
    };
  },
  async retry() {},
};
const app = createApp({
  database: appDatabase,
  storagePath,
  maxUploadBytes: 1024 * 1024,
  setupToken,
  secureCookies: false,
  photoProcessor: processor,
});
const client = request.agent(app);

after(() => {
  database.close();
  rmSync(root, { recursive: true, force: true });
});

test("runs analysis, reviewed-mask cleaning, asset delivery, and human approval", async () => {
  const setup = await client.post("/api/auth/setup").send({
    setupToken,
    email: "photo-api@example.test",
    displayName: "Photo API",
    password: "GardenPhotoPassword!2026",
  });
  assert.equal(setup.status, 201);

  const project = await client.post("/api/projects").send({
    name: "Reviewed landscape",
    location: "Hyderabad, India",
    category: "residential-landscaping",
  });
  assert.equal(project.status, 201);
  const uploaded = await client.post(`/api/projects/${project.body.id}/media`)
    .attach("files", png, { filename: "original.png", contentType: "image/png" });
  assert.equal(uploaded.status, 201);
  const mediaId = uploaded.body[0].id as string;

  const analysisSubmission = await client.post(`/api/projects/${project.body.id}/photo-jobs`).send({
    mediaId,
    stage: "analysis",
    maskEdits: [],
  });
  assert.equal(analysisSubmission.status, 201);
  assert.equal(analysisSubmission.body.status, "queued");
  assert.equal((await client.get(`/api/photo-jobs/${analysisSubmission.body.id}`)).body.status, "queued");
  const analysis = await client.post(`/api/photo-jobs/${analysisSubmission.body.id}/refresh`).send({});
  assert.equal(analysis.body.status, "completed");
  assert.equal(analysis.body.modelName, "test-photo-adapter");
  assert.equal((await client.get(analysis.body.maskUrl)).headers["content-type"], "image/png");

  const maskEdits = [{ mode: "include", width: 0.035, points: [{ x: 0.25, y: 0.75 }] }];
  const cleaningSubmission = await client.post(`/api/projects/${project.body.id}/photo-jobs`).send({
    mediaId,
    stage: "cleaning",
    parentJobId: analysis.body.id,
    maskEdits,
    settings: { resolutionScale: 1 },
  });
  assert.equal(cleaningSubmission.status, 201);
  const cleaningRequest = submitted.get("photo-provider-job-2");
  assert.equal(cleaningRequest?.maskBase64, png.toString("base64"));
  assert.deepEqual(cleaningRequest?.maskEdits, maskEdits);

  assert.equal((await client.get(`/api/photo-jobs/${cleaningSubmission.body.id}`)).body.status, "queued");
  const cleaning = await client.post(`/api/photo-jobs/${cleaningSubmission.body.id}/refresh`).send({});
  assert.equal(cleaning.body.status, "completed");
  assert.equal(cleaning.body.approvalStatus, "pending");
  const processed = await client.get(cleaning.body.resultUrl);
  assert.equal(processed.status, 200);
  assert.deepEqual(processed.body, png);
  const firstReview = (await client.get("/api/workflow/approvals")).body.items.find(
    (item: { versionId: string }) => item.versionId === cleaning.body.id,
  );
  assert.equal(firstReview.assetType, "photo-processed");
  assert.equal(firstReview.status, "pending");
  assert.equal(firstReview.versionNumber, 1);
  const original = await client.get(`/api/media/${mediaId}/original`);
  assert.deepEqual(original.body, png);

  const approval = await client.patch(`/api/photo-jobs/${cleaning.body.id}/approval`).send({ status: "approved" });
  assert.equal(approval.status, 200);
  assert.equal(approval.body.approvalStatus, "approved");
  assert.equal((await client.get(`/api/workflow/reviews/${firstReview.id}/history`)).body[0].status, "approved");

  const regenerated = await client.post(`/api/photo-jobs/${cleaning.body.id}/regenerate`).send({}).expect(202);
  assert.equal((await client.get(`/api/photo-jobs/${regenerated.body.id}`)).body.status, "queued");
  const regeneratedJob = await client.post(`/api/photo-jobs/${regenerated.body.id}/refresh`).send({}).expect(200);
  assert.equal(regeneratedJob.body.status, "completed");
  const reviewQueue = await client.get("/api/workflow/approvals").expect(200);
  const versions = reviewQueue.body.items.filter((item: { familyId: string }) =>
    item.familyId === firstReview.familyId,
  );
  assert.deepEqual(versions.map((item: { versionNumber: number }) => item.versionNumber).sort(), [1, 2]);
  assert.equal(versions.find((item: { versionId: string }) => item.versionId === cleaning.body.id).isCurrent, false);
  assert.equal((await client.get(`/api/workflow/reviews/${firstReview.id}/download`)).status, 409);
  const regeneratedReview = versions.find((item: { versionId: string }) => item.versionId === regenerated.body.id);
  assert.equal(regeneratedReview.status, "pending");
  assert.equal(regeneratedReview.versionNumber, 2);

  const secondApproval = await client.patch(`/api/workflow/reviews/${regeneratedReview.id}`)
    .send({ status: "approved" }).expect(200);
  assert.equal(secondApproval.body.status, "approved");
  assert.equal((await client.get(`/api/photo-jobs/${regenerated.body.id}`)).body.approvalStatus, "approved");
  const originalReview = (await client.get("/api/workflow/approvals")).body.items.find(
    (item: { assetType: string; versionId: string }) => item.assetType === "photo-original" && item.versionId === mediaId,
  );
  assert.ok(originalReview);
  await client.patch(`/api/workflow/reviews/${originalReview.id}`)
    .send({ status: "approved" }).expect(200);
  const packageNames = zipEntryNames(await getZip(`/api/workflow/projects/${project.body.id}/package`));
  assert.ok(packageNames.includes("approved/before-after/original-before.png"));
  assert.ok(packageNames.includes("approved/before-after/original-after.png"));
  assert.deepEqual((await client.get(`/api/media/${mediaId}/original`)).body, png);
});

async function getZip(url: string): Promise<Buffer> {
  const response = await client.post(url).send({}).buffer(true).parse((stream, callback) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer | Uint8Array) => chunks.push(Buffer.from(chunk)));
    stream.on("end", () => callback(null, Buffer.concat(chunks)));
    stream.on("error", callback);
  });
  return response.body as Buffer;
}

function zipEntryNames(buffer: Buffer): string[] {
  const names: string[] = [];
  let offset = 0;
  while (offset + 46 <= buffer.length) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) {
      offset += 1;
      continue;
    }
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    names.push(buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8"));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}
