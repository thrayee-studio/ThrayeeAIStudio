import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import request from "supertest";
import { createApp } from "../server/app";
import { createDatabase } from "../server/db";
import { adaptSqliteDatabase } from "./sqlite-database-adapter";
import { createLocalStorageAdapter } from "../server/storage";
import {
  OpenAiCompatibleTextProvider,
  type TextGenerationRequest,
  type TextGenerationProvider,
} from "../server/creative";

const root = mkdtempSync(path.join(tmpdir(), "thrayee-creative-test-"));
const storagePath = path.join(root, "storage");
const database: Database.Database = createDatabase(path.join(root, "creative.sqlite"));
const appDatabase = adaptSqliteDatabase(database);
const storage = createLocalStorageAdapter(storagePath);
const setupToken = "creative-test-setup-secret-at-least-32-characters";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=", "base64");
const secondPng = Buffer.concat([png, Buffer.from([0])]);
const noProviderApp = createApp({
  database: appDatabase,
  storagePath,
  storage,
  maxUploadBytes: 1024 * 1024,
  setupToken,
  secureCookies: false,
  textProvider: null,
});
const client = request.agent(noProviderApp);
const generationRequests: TextGenerationRequest[] = [];
const textProvider: TextGenerationProvider = {
  async generate(input) {
    generationRequests.push(input);
    return "A considered garden for living outdoors.";
  },
};
let projectId = "";
let approvedJobId = "";
let mediaId = "";

after(() => {
  database.close();
  rmSync(root, { recursive: true, force: true });
});

test("uses a server-side OpenAI-compatible text endpoint over HTTPS or local development HTTP", async () => {
  let authorization = "";
  let contentType = "";
  let receivedPayload: { model: string; messages: Array<{ role: string; content: string }> } | undefined;
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      authorization = request.headers.authorization ?? "";
      contentType = request.headers["content-type"] ?? "";
      receivedPayload = JSON.parse(body) as typeof receivedPayload;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: "A measured garden for everyday living." } }] }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const provider = new OpenAiCompatibleTextProvider(
      `http://127.0.0.1:${address.port}/v1/chat/completions`,
      "private-test-token",
      "test-model",
    );
    const content = await provider.generate({
      kind: "instagram-caption",
      instructions: "",
      project: { name: "Courtyard", category: "courtyard landscaping", location: "Hyderabad", description: "" },
      brand: {
        brandName: "Thrayee Studio",
        phone: "+91 96769 43498",
        email: "shruthi@thrayeestudio.in",
        website: "https://thrayeestudio.in",
        location: "Hyderabad, India",
        standardCta: "Begin your landscape story.",
      },
    });
    assert.equal(content, "A measured garden for everyday living.");
    assert.equal(authorization, "Bearer private-test-token");
    assert.equal(contentType, "application/json");
    assert.equal(receivedPayload?.model, "test-model");
    assert.match(receivedPayload?.messages[0]?.content ?? "", /Thrayee Studio/);
    assert.match(receivedPayload?.messages[0]?.content ?? "", /\+91 96769 43498/);
    assert.throws(
      () => new OpenAiCompatibleTextProvider("http://example.com/v1/chat/completions", "token", "model"),
      /must use HTTPS/,
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("manages exact brand defaults, verified logo, approved images, templates, campaigns, and text provider", async () => {
  const setup = await client.post("/api/auth/setup").send({
    setupToken,
    email: "creative@example.test",
    displayName: "Creative Studio",
    password: "GardenCreativePassword!2026",
  });
  assert.equal(setup.status, 201);
  const sessionCookie = setup.headers["set-cookie"][0].split(";")[0];

  const brand = await client.get("/api/creative/brand");
  assert.equal(brand.body.brandName, "Thrayee Studio");
  assert.equal(brand.body.phone, "+91 96769 43498");
  assert.equal(brand.body.email, "shruthi@thrayeestudio.in");
  assert.equal(brand.body.website, "https://thrayeestudio.in");
  assert.equal(brand.body.location, "Hyderabad, India");
  assert.equal((await client.get("/api/creative/status")).body.configured, false);
  const unavailable = await client.post("/api/creative/generate").send({
    projectId: randomUUID(),
    kind: "instagram-caption",
  });
  assert.equal(unavailable.status, 503);
  assert.match(unavailable.body.error, /AI text generation is not configured/);

  const updatedBrand = await client.patch("/api/creative/brand").send({
    primaryColor: "#42614b",
    standardCta: "Plan an outdoor space with us.",
  });
  assert.equal(updatedBrand.status, 200);
  assert.equal(updatedBrand.body.primaryColor, "#42614b");
  assert.equal(updatedBrand.body.brandName, "Thrayee Studio");
  const invalidBrand = await client.patch("/api/creative/brand").send({ brandName: "Thrayee AI" });
  assert.equal(invalidBrand.status, 400);
  const invalidColor = await client.patch("/api/creative/brand").send({ primaryColor: "green" });
  assert.equal(invalidColor.status, 400);

  const logo = await client.post("/api/creative/brand/logo")
    .attach("logo", png, { filename: "thrayee-logo.png", contentType: "image/png" });
  assert.equal(logo.status, 201);
  assert.ok(logo.body.logoUrl);
  assert.deepEqual((await client.get("/api/creative/brand/logo")).body, png);
  const spoofedLogo = await client.post("/api/creative/brand/logo")
    .attach("logo", Buffer.from("not an image"), { filename: "logo.png", contentType: "image/png" });
  assert.equal(spoofedLogo.status, 415);

  const project = await client.post("/api/projects").send({
    name: "Courtyard renewal",
    location: "Hyderabad, India",
    category: "courtyard-landscaping",
    description: "A planted courtyard designed for quiet outdoor living.",
  });
  assert.equal(project.status, 201);
  projectId = project.body.id as string;
  const uploaded = await client.post(`/api/projects/${projectId}/media`)
    .attach("files", png, { filename: "courtyard.png", contentType: "image/png" })
    .attach("files", secondPng, { filename: "courtyard-detail.png", contentType: "image/png" });
  assert.equal(uploaded.status, 201);
  mediaId = uploaded.body[0].id as string;
  const otherMediaId = uploaded.body[1].id as string;

  const resultKey = `${randomUUID()}.png`;
  const stagedLogo = path.join(root, "approved-result.png");
  writeFileSync(stagedLogo, png);
  await storage.putFile(stagedLogo, resultKey);
  approvedJobId = randomUUID();
  const now = new Date().toISOString();
  database.prepare(`
    INSERT INTO processing_jobs (
      id, project_id, media_id, job_type, status, attempt_count, created_at, updated_at,
      stage, settings_json, mask_edits_json, result_storage_key, result_mime_type,
      completed_at, approval_status
    ) VALUES (?, ?, ?, 'landscape_photo', 'completed', 1, ?, ?, 'cleaning', '{}', '[]', ?, 'image/png', ?, 'approved')
  `).run(approvedJobId, projectId, mediaId, now, now, resultKey, now);

  const approvedImages = await client.get(`/api/creative/images?projectId=${projectId}`);
  assert.equal(approvedImages.status, 200);
  assert.equal(approvedImages.body.length, 1);
  assert.equal(approvedImages.body[0].sourceType, "approved");
  assert.equal(approvedImages.body[0].isApproved, true);
  const allImages = await client.get(`/api/creative/images?projectId=${projectId}&includeOriginals=true`);
  assert.equal(allImages.body.length, 3);
  assert.equal(allImages.body.filter((image: { sourceType: string }) => image.sourceType === "original").length, 2);

  const originalBeforeAfter = await client.post("/api/creative/campaigns").send({
    projectId,
    templateId: null,
    name: "Invalid before and after",
    platform: "instagram",
    format: "before-after",
    headline: "",
    caption: "",
    hashtags: "",
    youtubeHashtags: "",
    cta: "",
    youtubeTitle: "",
    youtubeDescription: "",
    imageRefs: [{ id: otherMediaId, sourceType: "original" }],
    layout: { headlineX: 0.08, headlineY: 0.78, headlineSize: 64, alignment: "left", overlayOpacity: 0.16 },
  });
  assert.equal(originalBeforeAfter.status, 400);

  const customTemplate = await client.post("/api/creative/templates").send({
    name: "Studio custom",
    format: "instagram-portrait",
    layout: { headlineX: 0.08, headlineY: 0.78, headlineSize: 64, alignment: "left", overlayOpacity: 0.16 },
  });
  assert.equal(customTemplate.status, 201);
  const duplicateTemplate = await client.post("/api/creative/templates").send({
    name: "Studio custom",
    format: "instagram-portrait",
    layout: { headlineX: 0.08, headlineY: 0.78, headlineSize: 64, alignment: "left", overlayOpacity: 0.16 },
  });
  assert.equal(duplicateTemplate.status, 409);

  const campaignInput = {
    projectId,
    templateId: "00000000-0000-4000-8000-000000000101",
    name: "Courtyard launch",
    platform: "instagram",
    format: "instagram-portrait",
    headline: "A quieter way to live outdoors",
    caption: "A considered courtyard for everyday living.",
    hashtags: "#ThrayeeStudio #LandscapeDesign",
    youtubeHashtags: "#GardenDesign #OutdoorLiving",
    cta: "Plan your outdoor space.",
    projectDescription: "",
    adCopy: "",
    seoDescription: "",
    youtubeTitle: "",
    youtubeDescription: "",
    status: "draft",
    imageRefs: [{ id: approvedJobId, sourceType: "approved" }],
    layout: { headlineX: 0.08, headlineY: 0.78, headlineSize: 64, alignment: "left", overlayOpacity: 0.16 },
  };
  const campaign = await client.post("/api/creative/campaigns").send(campaignInput);
  assert.equal(campaign.status, 201);
  assert.equal(campaign.body.status, "draft");
  assert.equal(campaign.body.platform, "instagram");
  assert.equal(campaign.body.imageRefs[0].sourceType, "approved");
  assert.equal(campaign.body.youtubeHashtags, "#GardenDesign #OutdoorLiving");

  database.prepare("UPDATE marketing_campaigns SET current_revision_id = NULL WHERE id = ?").run(campaign.body.id);
  const revisionsBeforeRead = (database.prepare("SELECT COUNT(*) AS count FROM campaign_revisions")
    .get() as { count: number }).count;
  assert.equal((await client.get("/api/creative/campaigns")).body
    .find((item: { id: string }) => item.id === campaign.body.id).currentRevisionId, null);
  assert.equal((await client.get(`/api/creative/campaigns/${campaign.body.id}`)).body.currentRevisionId, null);
  assert.equal((database.prepare("SELECT COUNT(*) AS count FROM campaign_revisions")
    .get() as { count: number }).count, revisionsBeforeRead);

  const updatedCopy = await client.patch(`/api/creative/campaigns/${campaign.body.id}`).send({
    ...campaignInput,
    projectDescription: "A measured courtyard planting scheme.",
    adCopy: "Make more of your outdoor space.",
    seoDescription: "Landscape design and execution in Hyderabad.",
    youtubeTitle: "A garden shaped for everyday living",
    youtubeDescription: "A courtyard transformation by Thrayee Studio.",
    youtubeHashtags: "#HyderabadLandscaping",
  });
  assert.equal(updatedCopy.status, 200);
  assert.equal(updatedCopy.body.projectDescription, "A measured courtyard planting scheme.");
  assert.equal(updatedCopy.body.adCopy, "Make more of your outdoor space.");
  assert.equal(updatedCopy.body.seoDescription, "Landscape design and execution in Hyderabad.");
  assert.equal(updatedCopy.body.youtubeTitle, "A garden shaped for everyday living");
  assert.equal(updatedCopy.body.youtubeDescription, "A courtyard transformation by Thrayee Studio.");
  assert.equal(updatedCopy.body.youtubeHashtags, "#HyderabadLandscaping");

  const ready = await client.patch(`/api/creative/campaigns/${campaign.body.id}`).send({
    ...campaignInput,
    status: "ready",
  });
  assert.equal(ready.status, 200);
  assert.equal(ready.body.status, "ready");

  const generationApp = createApp({
    database: appDatabase,
    storagePath,
    storage,
    maxUploadBytes: 1024 * 1024,
    secureCookies: false,
    textProvider,
  });
  assert.equal((await request(generationApp).get("/api/creative/status").set("Cookie", sessionCookie)).body.configured, true);
  const generated = await request(generationApp).post("/api/creative/generate")
    .set("Cookie", sessionCookie)
    .send({ projectId, kind: "instagram-caption", instructions: "Keep it concise and warm." });
  assert.equal(generated.status, 200);
  assert.equal(generated.body.content, "A considered garden for living outdoors.");
  assert.equal(generationRequests[0].project.name, "Courtyard renewal");
  assert.equal(generationRequests[0].brand.brandName, "Thrayee Studio");
  assert.equal(generationRequests[0].brand.phone, "+91 96769 43498");

  const otherUserId = randomUUID();
  const otherToken = randomBytes(32).toString("base64url");
  const otherNow = new Date().toISOString();
  database.prepare(`
    INSERT INTO users (id, email, display_name, password_hash, role, created_at, updated_at)
    VALUES (?, 'another-creative@example.test', 'Another', 'unused-test-hash', 'member', ?, ?)
  `).run(otherUserId, otherNow, otherNow);
  database.prepare(`
    INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_used_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(createHash("sha256").update(otherToken).digest("hex"), otherUserId, otherNow, Date.now() + 60_000, Date.now());
  const otherCookie = `thrayee_session=${otherToken}`;
  assert.deepEqual((await request(generationApp).get("/api/creative/campaigns").set("Cookie", otherCookie)).body, []);
  assert.equal((await request(generationApp).get(`/api/creative/campaigns/${campaign.body.id}`).set("Cookie", otherCookie)).status, 404);
  assert.equal((await request(generationApp).get(`/api/creative/images?projectId=${projectId}`).set("Cookie", otherCookie)).status, 404);
  assert.equal((await request(noProviderApp).get("/api/creative/campaigns")).status, 401);
});
