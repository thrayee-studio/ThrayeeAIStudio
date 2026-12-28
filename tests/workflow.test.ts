import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import request from "supertest";
import { createApp } from "../server/app";
import { createDatabase } from "../server/db";
import { createAssetReview } from "../server/review-store";
import type {
  VideoProcessingProvider,
  VideoWorkerLog,
  VideoWorkerStatus,
  VideoWorkerSubmission,
} from "../server/video-processing";
import type { VideoStudioCapabilities } from "../server/types";
import { adaptSqliteDatabase } from "./sqlite-database-adapter";

const root = mkdtempSync(path.join(tmpdir(), "thrayee-workflow-test-"));
const storagePath = path.join(root, "storage");
const database = createDatabase(path.join(root, "studio.sqlite"));
const appDatabase = adaptSqliteDatabase(database);
const setupToken = "workflow-test-setup-secret-at-least-32-characters";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=",
  "base64",
);
const secondPng = Buffer.concat([png, Buffer.from([1])]);
const mp4 = Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, 0, 105, 115, 111, 109, 105, 115, 111, 50]);

class WorkflowVideoProvider implements VideoProcessingProvider {
  readonly submissions: VideoWorkerSubmission[] = [];
  readonly statuses = new Map<string, VideoWorkerStatus>();

  async getCapabilities(): Promise<VideoStudioCapabilities> {
    return {
      renderConfigured: true,
      generationConfigured: false,
      message: "Test video worker.",
      generationModel: null,
    };
  }

  async submit(job: VideoWorkerSubmission): Promise<void> {
    this.submissions.push(job);
    this.statuses.set(job.id, { id: job.id, status: "queued", progress: 0, attemptCount: 0 });
  }

  async getStatus(jobId: string): Promise<VideoWorkerStatus> {
    return this.statuses.get(jobId) ?? { id: jobId, status: "queued", progress: 0, attemptCount: 0 };
  }

  async getLogs(): Promise<VideoWorkerLog[]> {
    return [];
  }

  async retry(jobId: string): Promise<void> {
    this.statuses.set(jobId, { id: jobId, status: "queued", progress: 0, attemptCount: 0 });
  }
}

const videoProvider = new WorkflowVideoProvider();
const app = createApp({
  database: appDatabase,
  storagePath,
  maxUploadBytes: 1024 * 1024,
  setupToken,
  secureCookies: false,
  videoProcessor: videoProvider,
});
const client = request.agent(app);

after(() => {
  database.close();
  rmSync(root, { recursive: true, force: true });
});

test("binds reviews to exact creative versions and exports only current approved assets", async () => {
  assert.equal((await request(app).get("/api/workflow/approvals")).status, 401);
  await client.post("/api/auth/setup").send({
    setupToken,
    email: "workflow@example.test",
    displayName: "Workflow reviewer",
    password: "GardenWorkflowPassword!2026",
  }).expect(201);

  const project = await client.post("/api/projects").send({
    name: "Courtyard / South",
    location: "Hyderabad, India",
    category: "courtyard-landscaping",
  }).expect(201);
  const projectId = project.body.id as string;
  const projectOwnerId = (database.prepare("SELECT owner_id FROM projects WHERE id = ?")
    .get(projectId) as { owner_id: string }).owner_id;
  const uploaded = await client.post(`/api/projects/${projectId}/media`)
    .attach("files", png, { filename: "courtyard.png", contentType: "image/png" })
    .attach("files", secondPng, { filename: "courtyard-detail.png", contentType: "image/png" })
    .expect(201);
  const mediaId = uploaded.body[0].id as string;
  const secondMediaId = uploaded.body[1].id as string;
  const originalHash = database.prepare("SELECT sha256 FROM media WHERE id = ?")
    .get(mediaId) as { sha256: string };
  const uploadedClips = await client.post(`/api/video/projects/${projectId}/clips`)
    .attach("files", mp4, { filename: "courtyard-overview.mp4", contentType: "video/mp4" })
    .attach("files", Buffer.from([...mp4, 1]), { filename: "courtyard-detail.mp4", contentType: "video/mp4" })
    .expect(201);
  assert.equal(uploadedClips.body.length, 2);

  const campaignInput = {
    projectId,
    templateId: null,
    name: "Courtyard launch",
    platform: "instagram",
    format: "instagram-portrait",
    headline: "A quieter way to live outdoors",
    caption: "A considered courtyard for everyday living.",
    hashtags: "#ThrayeeStudio #LandscapeDesign",
    youtubeHashtags: "",
    cta: "Plan your outdoor space.",
    projectDescription: "",
    adCopy: "",
    seoDescription: "",
    youtubeTitle: "",
    youtubeDescription: "",
    status: "draft",
    imageRefs: [{ id: mediaId, sourceType: "original" }],
    layout: { headlineX: 0.08, headlineY: 0.78, headlineSize: 64, alignment: "left", overlayOpacity: 0.16 },
  };
  const campaign = await client.post("/api/creative/campaigns").send(campaignInput).expect(201);
  assert.ok(campaign.body.currentRevisionId);
  assert.equal(campaign.body.revisionNumber, 1);
  const videoJob = await client.post(`/api/video/projects/${projectId}/jobs/render`).send({
    clips: uploadedClips.body.map((asset: { id: string }) => ({
      assetId: asset.id,
      sourceType: "video",
      startSeconds: 0,
      endSeconds: 2,
    })),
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
  }).expect(202);
  const videoSubmission = videoProvider.submissions.at(-1);
  assert.ok(videoSubmission && videoSubmission.type === "render");
  assert.equal(videoSubmission.input.clips.length, 2);
  videoProvider.statuses.set(videoJob.body.id, {
    id: videoJob.body.id,
    status: "completed",
    progress: 100,
    attemptCount: 1,
    resultKey: videoSubmission.outputKey,
  });
  writeFileSync(path.join(storagePath, videoSubmission.outputKey), mp4);
  await client.post(`/api/video/jobs/${videoJob.body.id}/refresh`).send({}).expect(200);
  const videoReview = (await client.get("/api/workflow/approvals")).body.items.find(
    (item: { versionId: string }) => item.versionId === videoJob.body.id,
  );
  assert.equal(videoReview.assetType, "video");
  assert.equal(videoReview.status, "pending");

  const firstExport = await uploadCreative(client, campaign.body.id as string);
  assert.equal(firstExport.versionNumber, 1);
  assert.deepEqual((await client.get(firstExport.previewUrl)).body, png);
  const firstApproval = await client.patch(`/api/workflow/reviews/${firstExport.reviewId}`)
    .send({ status: "approved" }).expect(200);
  assert.equal(firstApproval.body.status, "approved");
  assert.equal(firstApproval.body.isCurrent, true);
  assert.equal((await client.get(firstExport.downloadUrl)).status, 200);

  const approvals = await client.get("/api/workflow/approvals").expect(200);
  assert.equal(approvals.body.items.some((item: { id: string }) => item.id === firstExport.reviewId), true);
  assert.equal(approvals.body.items.find((item: { versionId: string }) => item.versionId === mediaId)?.status, "pending");

  const projectStatusBeforeGet = (database.prepare("SELECT workflow_status AS status FROM projects WHERE id = ?")
    .get(projectId) as { status: string }).status;
  const packageExportsBeforeGet = (database.prepare(`
    SELECT COUNT(*) AS count FROM activity_logs
    WHERE event_type = 'marketing-package.exported' AND target_id = ?
  `).get(projectId) as { count: number }).count;
  await getZip(client, `/api/workflow/projects/${projectId}/package`, undefined, "GET");
  assert.equal((database.prepare("SELECT workflow_status AS status FROM projects WHERE id = ?")
    .get(projectId) as { status: string }).status, projectStatusBeforeGet);
  assert.equal((database.prepare(`
    SELECT COUNT(*) AS count FROM activity_logs
    WHERE event_type = 'marketing-package.exported' AND target_id = ?
  `).get(projectId) as { count: number }).count, packageExportsBeforeGet);

  const firstPackage = await getZip(client, `/api/workflow/projects/${projectId}/package`);
  const firstFiles = readZip(firstPackage);
  assert.equal(firstFiles.has("approved/creatives/courtyard-launch.png"), true, [...firstFiles.keys()].join(", "));
  assert.equal([...firstFiles.keys()].some((name) => name.includes("original-photos")), false);
  const firstMetadata = JSON.parse(firstFiles.get("export-metadata.json")?.toString("utf8") ?? "{}") as {
    publication: string;
    files: Array<{ reviewId: string; versionNumber: number }>;
  };
  assert.match(firstMetadata.publication, /Not published/);
  assert.deepEqual(firstMetadata.files.map((file) => [file.reviewId, file.versionNumber]), [[firstExport.reviewId, 1]]);

  const secondCampaign = await client.patch(`/api/creative/campaigns/${campaign.body.id}`)
    .send({ ...campaignInput, caption: "A new approved caption for this garden." }).expect(200);
  assert.notEqual(secondCampaign.body.currentRevisionId, campaign.body.currentRevisionId);
  assert.equal((await client.get(firstExport.downloadUrl)).status, 409);
  assert.equal((await client.patch(`/api/workflow/reviews/${firstExport.reviewId}`).send({ status: "rejected" })).status, 409);

  const secondExport = await uploadCreative(client, campaign.body.id as string);
  assert.equal(secondExport.versionNumber, 2);
  await client.patch(`/api/workflow/reviews/${secondExport.reviewId}`)
    .send({ status: "rejected", comment: "Headline needs another edit." }).expect(200);
  assert.equal((database.prepare("SELECT workflow_status AS status FROM projects WHERE id = ?")
    .get(projectId) as { status: string }).status, "changes-requested");
  assert.equal((await client.get(`/api/workflow/projects/${projectId}/package`)).status, 409);

  const thirdCampaign = await client.patch(`/api/creative/campaigns/${campaign.body.id}`)
    .send({ ...campaignInput, caption: "A final considered courtyard caption." }).expect(200);
  assert.notEqual(thirdCampaign.body.currentRevisionId, secondCampaign.body.currentRevisionId);
  const thirdExport = await uploadCreative(client, campaign.body.id as string);
  assert.equal(thirdExport.versionNumber, 3);
  const requestChangesWithoutComment = await client.patch(`/api/workflow/reviews/${thirdExport.reviewId}`)
    .send({ status: "changes_requested" });
  assert.equal(requestChangesWithoutComment.status, 400);
  const changesRequested = await client.patch(`/api/workflow/reviews/${thirdExport.reviewId}`)
    .send({ status: "changes_requested", comment: "Please review the final caption in context." }).expect(200);
  assert.equal(changesRequested.body.status, "changes_requested");
  await client.patch(`/api/workflow/reviews/${thirdExport.reviewId}`)
    .send({ status: "approved" }).expect(200);
  assert.equal((database.prepare("SELECT workflow_status AS status FROM projects WHERE id = ?")
    .get(projectId) as { status: string }).status, "ready-for-review");

  const history = await client.get(`/api/workflow/reviews/${thirdExport.reviewId}/history`).expect(200);
  assert.deepEqual(history.body.map((item: { versionNumber: number }) => item.versionNumber), [3, 2, 1]);
  assert.equal(history.body[0].comments[0].body, "Please review the final caption in context.");
  assert.equal(history.body[1].status, "rejected");
  const allReviews = (await client.get("/api/workflow/approvals")).body.items;
  const originalReview = allReviews.find(
    (item: { assetType: string; versionId: string }) => item.assetType === "photo-original" && item.versionId === mediaId,
  );
  assert.ok(originalReview);
  await client.patch(`/api/workflow/reviews/${originalReview.id}`)
    .send({ status: "approved" }).expect(200);
  const secondOriginalReview = allReviews.find(
    (item: { assetType: string; versionId: string }) =>
      item.assetType === "photo-original" && item.versionId === secondMediaId,
  );
  assert.ok(secondOriginalReview);
  await client.patch(`/api/workflow/reviews/${secondOriginalReview.id}`)
    .send({ status: "approved" }).expect(200);
  await client.patch(`/api/workflow/reviews/${videoReview.id}`)
    .send({ status: "approved" }).expect(200);
  const processedReviewIds: string[] = [];
  for (const [assetId, filename] of [
    [mediaId, "courtyard-cleaned.png"],
    [secondMediaId, "courtyard-detail-cleaned.png"],
  ]) {
    const versionId = randomUUID();
    const storageKey = `${versionId}.png`;
    writeFileSync(path.join(storagePath, storageKey), png);
    await createAssetReview(appDatabase, {
      projectId,
      ownerId: projectOwnerId,
      assetType: "photo-processed",
      assetId,
      versionId,
      familyId: `photo-processed:${assetId}`,
      storageKey,
      filename,
      mimeType: "image/png",
      sizeBytes: png.length,
    });
    const processedReview = (await client.get("/api/workflow/approvals")).body.items.find(
      (item: { versionId: string }) => item.versionId === versionId,
    );
    processedReviewIds.push(processedReview.id as string);
    await client.patch(`/api/workflow/reviews/${processedReview.id}`)
      .send({ status: "approved" }).expect(200);
  }

  assert.equal((database.prepare("SELECT workflow_status AS status FROM projects WHERE id = ?")
    .get(projectId) as { status: string }).status, "approved");
  const selectedFiles = readZip(await getZip(client, `/api/workflow/projects/${projectId}/package`, [
    thirdExport.reviewId,
    originalReview.id,
    processedReviewIds[0],
    videoReview.id,
  ]));
  assert.equal(selectedFiles.has("approved/creatives/courtyard-launch.png"), true);
  assert.equal(selectedFiles.has(`approved/videos/thrayee-render-${videoJob.body.id}.mp4`), true);
  assert.equal([...selectedFiles.keys()].filter((name) => name.startsWith("approved/before-after/")).length, 2);
  const metadata = JSON.parse(selectedFiles.get("export-metadata.json")?.toString("utf8") ?? "{}") as {
    files: Array<{ reviewId: string; versionNumber: number }>;
  };
  assert.deepEqual(
    metadata.files.filter((file) => file.reviewId).map((file) => file.reviewId).sort(),
    [originalReview.id, processedReviewIds[0], thirdExport.reviewId, videoReview.id].sort(),
  );
  const processedOnlyFiles = readZip(await getZip(client, `/api/workflow/projects/${projectId}/package`, [
    processedReviewIds[0],
    videoReview.id,
  ]));
  assert.equal([...processedOnlyFiles.keys()].some((name) => name.startsWith("approved/before-after/")), false);
  const originalOnlyFiles = readZip(await getZip(client, `/api/workflow/projects/${projectId}/package`, [
    originalReview.id,
  ]));
  assert.equal([...originalOnlyFiles.keys()].some((name) => name.startsWith("approved/before-after/")), false);
  assert.equal((await client.get(`/api/workflow/reviews/${secondExport.reviewId}/download`)).status, 409);

  const completePackage = readZip(await getZip(client, `/api/workflow/projects/${projectId}/package`));
  assert.equal(completePackage.has("approved/creatives/courtyard-launch.png"), true);
  assert.equal(completePackage.has("approved/original-photos/courtyard.png"), true);
  assert.equal(completePackage.has(`approved/videos/thrayee-render-${videoJob.body.id}.mp4`), true);
  const beforeAfterFiles = [...completePackage.keys()].filter((name) => name.startsWith("approved/before-after/"));
  assert.equal(beforeAfterFiles.length, 4);
  assert.equal(new Set(beforeAfterFiles).size, 4);
  const completeMetadata = JSON.parse(completePackage.get("export-metadata.json")?.toString("utf8") ?? "{}") as {
    files: Array<{ assetType: string }>;
  };
  assert.deepEqual(
    new Set(completeMetadata.files.map((file) => file.assetType)),
    new Set(["creative", "photo-original", "photo-processed", "before-after-source", "video"]),
  );

  const activity = await client.get(`/api/workflow/projects/${projectId}/activity`).expect(200);
  assert.ok(activity.body.some((entry: { eventType: string }) => entry.eventType === "marketing-package.exported"));
  assert.ok(activity.body.some((entry: { eventType: string; targetId: string }) =>
    entry.eventType === "asset.exported" && entry.targetId === firstExport.reviewId,
  ));
  assert.ok(activity.body.some((entry: { eventType: string; targetId: string }) =>
    entry.eventType === "asset-review.approved" && entry.targetId === thirdExport.reviewId,
  ));
  assert.ok(activity.body.some((entry: { eventType: string; targetId: string }) =>
    entry.eventType === "asset-review.rejected" && entry.targetId === secondExport.reviewId,
  ));
  assert.equal((database.prepare(`
    SELECT COUNT(*) AS count FROM activity_logs
    WHERE event_type = 'asset-review.comment_added' AND target_id = ?
  `).get(thirdExport.reviewId) as { count: number }).count, 1);
  const storedOriginal = await client.get(`/api/media/${mediaId}/original`).expect(200);
  assert.deepEqual(storedOriginal.body, png);
  assert.equal(
    (database.prepare("SELECT sha256 FROM media WHERE id = ?").get(mediaId) as { sha256: string }).sha256,
    originalHash.sha256,
  );
  const workflowStatus = database.prepare("SELECT workflow_status AS status FROM projects WHERE id = ?")
    .get(projectId) as { status: string };
  assert.equal(workflowStatus.status, "exported");
});

async function uploadCreative(clientAgent: typeof client, campaignId: string) {
  const response = await clientAgent.post(`/api/creative/campaigns/${campaignId}/export`)
    .field("slot", "main")
    .attach("file", png, { filename: "rendered-creative.png", contentType: "image/png" })
    .expect(201);
  return response.body as { id: string; reviewId: string; versionNumber: number; previewUrl: string; downloadUrl: string };
}

async function getZip(
  clientAgent: typeof client,
  url: string,
  reviewIds?: string[],
  method: "GET" | "POST" = "POST",
): Promise<Buffer> {
  const requestBuilder = method === "GET"
    ? clientAgent.get(url)
    : clientAgent.post(url).send(reviewIds ? { reviewIds } : {});
  const response = await requestBuilder.buffer(true).parse((stream, callback) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer | Uint8Array) => chunks.push(Buffer.from(chunk)));
    stream.on("end", () => callback(null, Buffer.concat(chunks)));
    stream.on("error", callback);
  });
  return response.body as Buffer;
}

function readZip(buffer: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 46 <= buffer.length) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) {
      offset += 1;
      continue;
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    entries.set(name, method === 8 ? inflateRawSync(compressed) : Buffer.from(compressed));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}
