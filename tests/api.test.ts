import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import Database from "better-sqlite3";
import request from "supertest";
import { createApp } from "../server/app";
import { createDatabase } from "../server/db";
import { adaptSqliteDatabase } from "./sqlite-database-adapter";

const root = mkdtempSync(path.join(tmpdir(), "thrayee-studio-test-"));
const storagePath = path.join(root, "originals");
const database: Database.Database = createDatabase(path.join(root, "studio.sqlite"));
const appDatabase = adaptSqliteDatabase(database);
const setupToken = "phase-one-test-secret-with-at-least-32-characters";
const app = createApp({
  database: appDatabase,
  storagePath,
  maxUploadBytes: 1024 * 1024,
  setupToken,
  secureCookies: false,
});
const client = request.agent(app);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=", "base64");
const secondPng = Buffer.concat([png, Buffer.from([0x00])]);
let projectId = "";
let completedProjectId = "";
let userId = "";
let mediaIds: string[] = [];

before(async () => {
  const firstRun = await request(app).get("/api/auth/setup/status");
  assert.deepEqual(firstRun.body, { setupRequired: true, setupEnabled: true });

  const setup = await client.post("/api/auth/setup").send({
    setupToken,
    email: "shruthi@thrayeestudio.in",
    displayName: "Shruthi",
    password: "GardenStudioPassword!2026",
  });
  assert.equal(setup.status, 201);
  assert.equal(setup.body.user.email, "shruthi@thrayeestudio.in");
  userId = setup.body.user.id as string;
  assert.match(setup.headers["set-cookie"][0], /HttpOnly/);
  assert.match(setup.headers["set-cookie"][0], /SameSite=Lax/);

  const project = await client.post("/api/projects").send({
    name: "Courtyard Garden",
    clientName: "Sample client",
    location: "Jubilee Hills, Hyderabad",
    category: "courtyard-landscaping",
  });
  assert.equal(project.status, 201);
  projectId = project.body.id as string;
});

after(() => {
  database.close();
  rmSync(root, { recursive: true, force: true });
});

test("migrates schema versions and protects unauthenticated project routes", async () => {
  assert.deepEqual(database.prepare("SELECT version FROM schema_migrations ORDER BY version").all(), [
    { version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 },
  ]);
  const secondConnection = createDatabase(path.join(root, "studio.sqlite"));
  assert.equal((secondConnection.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get() as { count: number }).count, 8);
  secondConnection.close();
  const unauthorized = await request(app).get("/api/projects");
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.body.error, "Sign in to continue.");
  const health = await request(app).get("/api/health");
  assert.deepEqual(health.body, { status: "ok" });
  assert.equal(health.headers["access-control-allow-origin"], undefined);
  assert.equal((await request(app).get("/api/auth/setup/status")).body.setupRequired, false);
  assert.equal((await request(app).get("/api/social/status")).status, 401);
  const socialStatus = await client.get("/api/social/status").expect(200);
  assert.equal(socialStatus.body.length, 2);
  assert.equal(socialStatus.body.every((provider: { configured: boolean }) => !provider.configured), true);
  await client.get("/api/social/status").set("Sec-Fetch-Site", "cross-site").expect(403);
  await client.get("/api/social/oauth/instagram/callback")
    .query({ state: "provider-state", code: "authorization-code" })
    .set("Sec-Fetch-Site", "cross-site")
    .set("Origin", "https://www.instagram.com")
    .expect(503);

  const wrongPassword = await request(app).post("/api/auth/login").send({
    email: "shruthi@thrayeestudio.in",
    password: "not-the-right-password",
  });
  assert.equal(wrongPassword.status, 401);
  const repeatedSetup = await request(app).post("/api/auth/setup").send({
    setupToken,
    email: "other@example.com",
    displayName: "Other",
    password: "AnotherPassword!2026",
  });
  assert.equal(repeatedSetup.status, 409);
  const csrf = await client.post("/api/projects").set("Origin", "https://not-thrayee.example").send({ name: "Cross-site" });
  assert.equal(csrf.status, 403);
  assert.equal((await client.get("/api/projects").set("Origin", "https://not-thrayee.example")).status, 403);
  assert.equal((await client.get("/api/projects")
    .set("Origin", "https://127.0.0.1")).status, 403);
  assert.equal((await client.get("/api/projects")
    .set("Origin", "http://127.0.0.1")
    .set("Sec-Fetch-Site", "same-site")).status, 403);
  const forwardedHostSpoof = await client.post("/api/projects")
    .set("Origin", "https://not-thrayee.example")
    .set("X-Forwarded-Host", "not-thrayee.example")
    .send({ name: "Forwarded host spoof" });
  assert.equal(forwardedHostSpoof.status, 403);

  const secondSession = request.agent(app);
  const login = await secondSession.post("/api/auth/login").send({
    email: "shruthi@thrayeestudio.in",
    password: "GardenStudioPassword!2026",
  });
  assert.equal(login.status, 200);
  assert.equal((await secondSession.get("/api/auth/me")).body.user.id, userId);
  await secondSession.post("/api/auth/logout").expect(200);
  assert.equal((await secondSession.get("/api/auth/me")).status, 401);
});

test("creates, edits, searches, filters, archives and restores projects", async () => {
  const created = await client.post("/api/projects").send({
    name: "Terrace garden",
    location: "Banjara Hills, Hyderabad",
    category: "terrace-gardens",
    status: "planning",
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.clientName, "");
  assert.equal(created.body.category, "terrace-gardens");
  assert.equal(created.body.workflowStatus, "draft");
  const otherProjectId = created.body.id as string;
  completedProjectId = otherProjectId;

  const updated = await client.patch(`/api/projects/${otherProjectId}`).send({
    clientName: "Studio client",
    status: "completed",
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.clientName, "Studio client");
  assert.equal(updated.body.status, "completed");
  assert.equal((await client.get("/api/projects?q=Terrace")).body.length, 1);
  const categoryFilter = await client.get("/api/projects?category=terrace-gardens");
  assert.equal(categoryFilter.status, 200, JSON.stringify(categoryFilter.body));
  assert.equal(categoryFilter.body[0]?.id, otherProjectId);

  const archived = await client.post(`/api/projects/${otherProjectId}/archive`).send({ archived: true });
  assert.equal(archived.body.archived, true);
  assert.equal((await client.get("/api/projects")).body.some((item: { id: string }) => item.id === otherProjectId), false);
  assert.equal((await client.get("/api/projects?archived=true")).body[0].archivedAt !== null, true);
  await client.post(`/api/projects/${otherProjectId}/archive`).send({ archived: false }).expect(200);

  const invalid = await client.post("/api/projects").send({ name: " " });
  assert.equal(invalid.status, 400);
});

test("accepts multiple verified images and returns dimensions with unchanged originals", async () => {
  const uploaded = await client.post(`/api/projects/${projectId}/media`)
    .attach("files", png, { filename: "../garden.png", contentType: "image/png" })
    .attach("files", secondPng, { filename: "path-light.png", contentType: "image/png" });
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.body.length, 2);
  assert.equal(uploaded.body[0].width, 1);
  assert.equal(uploaded.body[0].height, 1);
  assert.equal(uploaded.body[0].originalName, "garden.png");
  assert.equal(uploaded.body[0].sha256, createHash("sha256").update(png).digest("hex"));
  assert.equal(uploaded.body[0].uploadStatus, "stored");
  assert.equal((await client.get(`/api/projects/${projectId}`)).body.workflowStatus, "uploaded");
  mediaIds = uploaded.body.map((item: { id: string }) => item.id);

  const original = await client.get(`/api/media/${mediaIds[0]}/original`);
  assert.equal(original.status, 200);
  assert.deepEqual(original.body, png);
  const savedFiles = readdirSync(storagePath).filter((entry) => entry !== ".staging");
  assert.equal(savedFiles.length, 2);
  assert.ok(savedFiles.some((file) => readFileSync(path.join(storagePath, file)).equals(png)));

  const mediaList = await client.get(`/api/projects/${projectId}/media`);
  assert.equal(mediaList.body.length, 2);
  assert.equal(mediaList.body.every((item: { width: number; height: number }) => item.width === 1 && item.height === 1), true);
  assert.equal(mediaList.body.every((item: { uploadStatus: string }) => item.uploadStatus === "stored"), true);
  assert.equal((await client.get("/api/media")).body.length, 2);
  const activity = await client.get(`/api/workflow/projects/${projectId}/activity`);
  assert.equal(activity.status, 200);
  assert.ok(activity.body.some((event: { eventType: string }) => event.eventType === "media.uploaded"));

  await client.post(`/api/projects/${projectId}/archive`).send({ archived: true }).expect(200);
  assert.equal((await client.get(`/api/media/${mediaIds[0]}/original`)).status, 200);
  await client.post(`/api/projects/${projectId}/archive`).send({ archived: false }).expect(200);
});

test("records an honest unavailable state and requires a completed reviewed analysis mask", async () => {
  const status = await client.get("/api/photo-processing/status");
  assert.deepEqual(status.body, {
    configured: false,
    message: "GPU processing service is not configured. Photo analysis and cleaning are unavailable.",
  });
  assert.equal((await request(app).get(`/api/projects/${projectId}/photo-jobs`)).status, 401);

  const analysis = await client.post(`/api/projects/${projectId}/photo-jobs`).send({
    mediaId: mediaIds[0],
    stage: "analysis",
    settings: { exposure: 0, contrast: 0, whiteBalance: 0, sharpness: 0.25, noiseReduction: 0.15, resolutionScale: 1, naturalColor: 0.2 },
    maskEdits: [],
  });
  assert.equal(analysis.status, 201);
  assert.equal(analysis.body.stage, "analysis");
  assert.equal(analysis.body.status, "failed");
  assert.match(analysis.body.errorMessage, /GPU processing service is not configured/);
  assert.equal((await client.get(`/api/photo-jobs/${analysis.body.id}/logs`)).body.some((log: { level: string }) => log.level === "error"), true);

  const retry = await client.post(`/api/photo-jobs/${analysis.body.id}/retry`).send({});
  assert.equal(retry.status, 200);
  assert.equal(retry.body.status, "failed");
  assert.equal(retry.body.attemptCount, 2);
  const photoActivity = await client.get(`/api/workflow/projects/${projectId}/activity`);
  assert.ok(photoActivity.body.some((entry: { eventType: string; targetId: string }) =>
    entry.eventType === "photo-processing.failed" && entry.targetId === analysis.body.id,
  ));
  assert.ok(photoActivity.body.some((entry: { eventType: string; targetId: string }) =>
    entry.eventType === "photo-processing.retry_requested" && entry.targetId === analysis.body.id,
  ));

  const missingParent = await client.post(`/api/projects/${projectId}/photo-jobs`).send({
    mediaId: mediaIds[0],
    stage: "cleaning",
    settings: { exposure: 0, contrast: 0, whiteBalance: 0, sharpness: 0.25, noiseReduction: 0.15, resolutionScale: 1, naturalColor: 0.2 },
    maskEdits: [],
  });
  assert.equal(missingParent.status, 400);
  const incompleteAnalysis = await client.post(`/api/projects/${projectId}/photo-jobs`).send({
    mediaId: mediaIds[0],
    stage: "cleaning",
    parentJobId: analysis.body.id,
    settings: { exposure: 0, contrast: 0, whiteBalance: 0, sharpness: 0.25, noiseReduction: 0.15, resolutionScale: 1, naturalColor: 0.2 },
    maskEdits: [],
  });
  assert.equal(incompleteAnalysis.status, 409);
});

test("enforces account ownership for project and original media access", async () => {
  const otherUserId = randomUUID();
  const now = new Date().toISOString();
  database.prepare(`
    INSERT INTO users (id, email, display_name, password_hash, role, created_at, updated_at)
    VALUES (?, 'another@example.com', 'Another User', 'unused-test-hash', 'member', ?, ?)
  `).run(otherUserId, now, now);
  const token = randomBytes(32).toString("base64url");
  database.prepare(`
    INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_used_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(createHash("sha256").update(token).digest("hex"), otherUserId, now, Date.now() + 60_000, Date.now());
  const cookie = `thrayee_session=${token}`;

  assert.deepEqual((await request(app).get("/api/projects").set("Cookie", cookie)).body, []);
  assert.equal((await request(app).get(`/api/projects/${projectId}`).set("Cookie", cookie)).status, 404);
  assert.equal((await request(app).get(`/api/media/${mediaIds[0]}/original`).set("Cookie", cookie)).status, 404);
  assert.equal((await request(app).get(`/api/projects/${completedProjectId}/media`).set("Cookie", cookie)).status, 404);
  const photoJob = database.prepare("SELECT id FROM processing_jobs WHERE stage = 'analysis' LIMIT 1").get() as { id: string };
  assert.equal((await request(app).get(`/api/photo-jobs/${photoJob.id}/logs`).set("Cookie", cookie)).status, 404);
  assert.equal((await request(app).get(`/api/photo-jobs/${photoJob.id}/assets/mask`).set("Cookie", cookie)).status, 404);
});

test("rejects duplicate, spoofed, oversized, and non-image uploads", async () => {
  const duplicate = await client.post(`/api/projects/${projectId}/media`)
    .attach("files", png, { filename: "duplicate.png", contentType: "image/png" });
  assert.equal(duplicate.status, 409);

  const fakeImage = await client.post(`/api/projects/${projectId}/media`)
    .attach("files", Buffer.from("<script>alert(1)</script>"), { filename: "not-an-image.png", contentType: "image/png" });
  assert.equal(fakeImage.status, 415);

  const wrongFormat = await client.post(`/api/projects/${projectId}/media`)
    .attach("files", Buffer.from("GIF89a"), { filename: "animated.gif", contentType: "image/gif" });
  assert.equal(wrongFormat.status, 415);

  const tooLarge = await client.post(`/api/projects/${projectId}/media`)
    .attach("files", Buffer.alloc(1024 * 1024 + 1), { filename: "large.png", contentType: "image/png" });
  assert.equal(tooLarge.status, 413);
  assert.equal((await client.get(`/api/projects/${projectId}/media`)).body.length, 2);

  let maxPhotos = client.post(`/api/projects/${projectId}/media`);
  for (let index = 0; index < 29; index += 1) {
    maxPhotos = maxPhotos.attach("files", Buffer.concat([png, Buffer.from([index + 1])]), {
      filename: `extra-${index}.png`,
      contentType: "image/png",
    });
  }
  assert.equal((await maxPhotos).status, 413);
  assert.equal((await client.get(`/api/projects/${projectId}/media`)).body.length, 2);
});

test("refuses deletion after a processing job is created and permits pre-processing deletion", async () => {
  const media = await client.get(`/api/projects/${projectId}/media`);
  const processingMediaId = mediaIds[0];
  const removableMediaId = mediaIds[1];
  const processingItem = media.body.find((item: { id: string }) => item.id === processingMediaId);
  assert.ok(processingItem);

  database.prepare(`
    INSERT INTO processing_jobs (id, project_id, media_id, job_type, status, created_at, updated_at)
    VALUES (?, ?, ?, 'test', 'queued', ?, ?)
  `).run(randomUUID(), projectId, processingMediaId, new Date().toISOString(), new Date().toISOString());
  const blocked = await client.delete(`/api/media/${processingMediaId}`);
  assert.equal(blocked.status, 409);
  assert.equal(processingItem.isProcessing, true);
  assert.equal((await client.get(`/api/projects/${projectId}/media`)).body.find((item: { id: string }) => item.id === processingMediaId).isProcessing, true);

  const deleted = await client.delete(`/api/media/${removableMediaId}`);
  assert.equal(deleted.status, 200);
  assert.equal((await client.get(`/api/media/${removableMediaId}/original`)).status, 404);
  assert.equal((await client.get(`/api/projects/${projectId}/media`)).body.length, 1);
  assert.equal(readdirSync(storagePath).filter((entry) => entry !== ".staging").length, 1);
});

test("returns owner-scoped dashboard metrics", async () => {
  database.prepare(`
    INSERT INTO approvals (id, project_id, status, created_at) VALUES (?, ?, 'pending', ?)
  `).run(randomUUID(), projectId, new Date().toISOString());
  const response = await client.get("/api/dashboard");
  assert.equal(response.status, 200);
  assert.equal(response.body.totalProjects, 2);
  assert.equal(response.body.activeProjects, 1);
  assert.equal(response.body.uploadedPhotos, 1);
  assert.equal(response.body.processingJobs, 1);
  assert.equal(response.body.pendingApprovals, 2);
  assert.equal(response.body.completedProjects, 1);
  assert.equal(response.body.recentProjects.length, 2);
});

test("updates account profile and password while retaining the current session", async () => {
  const updated = await client.patch("/api/auth/profile").send({
    email: "studio@example.com",
    displayName: "Thrayee Studio",
  });
  assert.equal(updated.status, 200);
  assert.equal((await client.get("/api/auth/me")).body.user.displayName, "Thrayee Studio");

  const badCurrentPassword = await client.post("/api/auth/password").send({
    currentPassword: "wrong-password",
    newPassword: "NewSecureGardenPassword!2026",
  });
  assert.equal(badCurrentPassword.status, 401);
  const changed = await client.post("/api/auth/password").send({
    currentPassword: "GardenStudioPassword!2026",
    newPassword: "NewSecureGardenPassword!2026",
  });
  assert.equal(changed.status, 200);
  assert.equal((await client.get("/api/auth/me")).status, 200);
  const oldLogin = await request(app).post("/api/auth/login").send({
    email: "studio@example.com",
    password: "GardenStudioPassword!2026",
  });
  assert.equal(oldLogin.status, 401);
  const newLogin = await request(app).post("/api/auth/login").send({
    email: "studio@example.com",
    password: "NewSecureGardenPassword!2026",
  });
  assert.equal(newLogin.status, 200);
});

test("rejects project and media access without an authenticated session", async () => {
  assert.equal((await request(app).get(`/api/projects/${projectId}`)).status, 401);
  assert.equal((await request(app).get(`/api/media/${mediaIds[0]}/original`)).status, 401);
  const unknown = await client.post(`/api/projects/${randomUUID()}/media`);
  assert.equal(unknown.status, 404);
});
