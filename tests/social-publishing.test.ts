import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import BetterSqlite3 from "better-sqlite3";
import { test } from "node:test";
import express from "express";
import request from "supertest";
import type { AuthUser } from "../server/types.js";
import {
  SocialPublishingError,
  SocialPublishingService,
  type SocialProviderAdapter,
} from "../server/social-publishing.js";
import { createSocialPublishingRouter } from "../server/social-publishing-router.js";
import { adaptSqliteDatabase } from "./sqlite-database-adapter.js";

const owner: AuthUser = {
  id: "owner-user",
  email: "owner@example.test",
  displayName: "Owner",
  role: "member",
};
const otherUser: AuthUser = {
  id: "other-user",
  email: "other@example.test",
  displayName: "Other",
  role: "member",
};
const encryptionKey = "a".repeat(64);

function fixture(options: {
  adapter?: SocialProviderAdapter;
  configured?: boolean;
  now?: () => Date;
} = {}) {
  const sqlite = new BetterSqlite3(":memory:");
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY, email TEXT NOT NULL, display_name TEXT NOT NULL, password_hash TEXT NOT NULL,
      role TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO users VALUES
      ('owner-user', 'owner@example.test', 'Owner', 'hash', 'member', 'now', 'now'),
      ('other-user', 'other@example.test', 'Other', 'hash', 'member', 'now', 'now');
    CREATE TABLE social_accounts (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, provider TEXT NOT NULL, provider_account_id TEXT NOT NULL,
      display_name TEXT NOT NULL, encrypted_tokens TEXT NOT NULL, is_connected INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE (id, owner_id), UNIQUE (owner_id, provider, provider_account_id),
      FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE social_oauth_states (
      state_hash TEXT PRIMARY KEY, owner_id TEXT NOT NULL, provider TEXT NOT NULL, expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL, FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE social_posts (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, account_id TEXT NOT NULL, provider TEXT NOT NULL,
      content_json TEXT NOT NULL, content_hash TEXT NOT NULL, status TEXT NOT NULL, scheduled_at TEXT,
      approval_snapshot_hash TEXT, approved_at TEXT, approved_by TEXT, idempotency_key TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE (id, owner_id), UNIQUE (owner_id, idempotency_key),
      FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (account_id, owner_id) REFERENCES social_accounts(id, owner_id) ON DELETE CASCADE,
      FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE TABLE social_publication_jobs (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, post_id TEXT NOT NULL, account_id TEXT NOT NULL,
      provider TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL, error_message TEXT,
      provider_post_id TEXT, provider_post_url TEXT, created_at TEXT NOT NULL, completed_at TEXT,
      UNIQUE (owner_id, idempotency_key),
      FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (post_id, owner_id) REFERENCES social_posts(id, owner_id) ON DELETE CASCADE,
      FOREIGN KEY (account_id, owner_id) REFERENCES social_accounts(id, owner_id) ON DELETE CASCADE
    );
  `);
  const database = adaptSqliteDatabase(sqlite);
  const service = new SocialPublishingService(database, {
    encryptionKey,
    now: options.now,
    providers: options.configured === false ? {} : {
      instagram: {
        clientId: "test-client",
        clientSecret: "test-secret",
        redirectUri: "https://studio.example.test/oauth/instagram/callback",
        ...(options.adapter ? { adapter: options.adapter } : {}),
      },
    },
  });
  return { sqlite, service };
}

function adapter(overrides: Partial<SocialProviderAdapter> = {}): SocialProviderAdapter {
  return {
    async exchangeAuthorizationCode() {
      return {
        tokens: { accessToken: "fixture-access-token", refreshToken: "fixture-refresh-token" },
        account: { providerAccountId: "ig-account-1", displayName: "Studio" },
      };
    },
    async publish() {
      return { providerPostId: "published-1", url: "https://www.instagram.com/p/published-1/" };
    },
    ...overrides,
  };
}

test("OAuth requires configuration, binds one-time expiring state to the authenticated user, and encrypts tokens", async () => {
  const disabled = fixture({ configured: false });
  assert.equal((await disabled.service.capabilities(owner)).find((item) => item.provider === "instagram")?.configured, false);
  await assert.rejects(disabled.service.startOAuth(owner, "instagram"), /not configured/);
  const keyless = new SocialPublishingService(adaptSqliteDatabase(disabled.sqlite), {
    encryptionKey: "",
    providers: {
      instagram: {
        clientId: "test-client",
        redirectUri: "https://studio.example.test/oauth/instagram/callback",
        adapter: adapter(),
      },
    },
  });
  assert.equal((await keyless.capabilities(owner)).find((item) => item.provider === "instagram")?.oauthConfigured, false);
  await assert.rejects(keyless.startOAuth(owner, "instagram"), /SOCIAL_TOKEN_ENCRYPTION_KEY is required/);

  const { sqlite, service } = fixture({ adapter: adapter() });
  const authorization = await service.startOAuth(owner, "instagram");
  const authUrl = new URL(authorization.authorizationUrl);
  assert.equal(authUrl.origin, "https://www.instagram.com");
  assert.equal(authUrl.searchParams.get("response_type"), "code");
  const state = authUrl.searchParams.get("state");
  assert.ok(state);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM social_oauth_states WHERE state_hash = ?")
    .get(state) as { count: number } | undefined)?.count, 0);

  await assert.rejects(
    service.completeOAuth(otherUser, "instagram", state, "auth-code"),
    (error: unknown) => error instanceof SocialPublishingError && error.statusCode === 403,
  );
  const account = await service.completeOAuth(owner, "instagram", state, "auth-code");
  await assert.rejects(service.completeOAuth(owner, "instagram", state, "auth-code"), /invalid, expired/);
  const stored = sqlite.prepare("SELECT encrypted_tokens FROM social_accounts WHERE id = ?")
    .get(account.id) as { encrypted_tokens: string } | undefined;
  assert.ok(stored);
  assert.ok(stored.encrypted_tokens.startsWith("v1."));
  assert.equal(JSON.stringify(stored).includes("fixture-access-token"), false);
  assert.equal(JSON.stringify(stored).includes("fixture-refresh-token"), false);
  assert.deepEqual(await service.listAccounts(otherUser), []);
  assert.equal((await service.listAccounts(owner))[0]?.providerAccountId, "ig-account-1");
  sqlite.close();
});

test("expired OAuth state cannot be redeemed", async () => {
  let current = new Date("2026-12-28T00:00:00.000Z");
  const { service, sqlite } = fixture({ adapter: adapter(), now: () => current });
  const authorization = await service.startOAuth(owner, "instagram");
  const state = new URL(authorization.authorizationUrl).searchParams.get("state");
  assert.ok(state);
  current = new Date(current.getTime() + 10 * 60 * 1000 + 1);
  await assert.rejects(
    service.completeOAuth(owner, "instagram", state, "auth-code"),
    (error: unknown) => error instanceof SocialPublishingError && error.statusCode === 403,
  );
  sqlite.close();
});

test("publishing is owner-scoped, approval is bound to the exact content snapshot, and jobs are idempotent", async () => {
  let publishCalls = 0;
  const { sqlite, service } = fixture({
    adapter: adapter({
      async publish() {
        publishCalls += 1;
        return { providerPostId: "remote-post-1" };
      },
    }),
  });
  const auth = await service.startOAuth(owner, "instagram");
  const account = await service.completeOAuth(owner, "instagram",
    new URL(auth.authorizationUrl).searchParams.get("state") ?? "", "auth-code");
  const post = await service.createPost(owner, {
    accountId: account.id,
    content: { text: "Approved caption" },
    idempotencyKey: "create-once",
  });
  assert.equal((await service.createPost(owner, {
    accountId: account.id, content: { text: "ignored duplicate" }, idempotencyKey: "create-once",
  })).id, post.id);

  await assert.rejects(service.approvePost(otherUser, post.id), /not found/);
  await assert.rejects(service.queuePublication(owner, post.id, "job-before-approval"), /explicit approval/);
  await service.approvePost(owner, post.id);
  const edited = await service.updatePost(owner, post.id, { content: { text: "Changed after approval" } });
  assert.equal(edited.approvedAt, null);
  await assert.rejects(service.queuePublication(owner, post.id, "job-stale-approval"), /explicit approval/);

  await service.approvePost(owner, post.id);
  const queued = await service.queuePublication(owner, post.id, "publish-once");
  assert.equal(queued.status, "queued");
  assert.equal((await service.queuePublication(owner, post.id, "publish-once")).id, queued.id);
  await assert.rejects(service.disconnectAccount(owner, account.id), /queued publication jobs/i);
  await assert.rejects(service.processPublicationJob(randomUUID()), /not queued/);
  const published = await service.processPublicationJob(queued.id);
  assert.equal(published.status, "published");
  assert.equal(published.providerPostId, "remote-post-1");
  assert.equal(publishCalls, 1);
  assert.equal((await service.listJobs(otherUser)).length, 0);
  assert.equal((await service.listPosts(otherUser)).length, 0);
  assert.equal((await service.analytics(otherUser)).totalPosts, 0);
  assert.equal((await service.adminAnalytics({ ...owner, role: "admin" })).totalPosts, 1);
  await assert.rejects(service.adminAnalytics(owner), (error: unknown) =>
    error instanceof SocialPublishingError && error.statusCode === 403);
  assert.equal((await service.listPosts(owner))[0]?.status, "published");
  await assert.rejects(service.disconnectAccount(otherUser, account.id), /not found/);
  assert.equal((await service.listAccounts(owner)).length, 1);
  await service.disconnectAccount(owner, account.id);
  assert.deepEqual(await service.listAccounts(owner), []);
  assert.equal((await service.listPosts(owner)).length, 1);
  assert.equal((sqlite.prepare("SELECT encrypted_tokens FROM social_accounts WHERE id = ?")
    .get(account.id) as { encrypted_tokens: string }).encrypted_tokens, "");
  sqlite.close();
});

test("scheduling and publication fail closed when no adapter exists", async () => {
  const { sqlite, service } = fixture();
  sqlite.prepare(`
    INSERT INTO social_accounts
      (id, owner_id, provider, provider_account_id, display_name, encrypted_tokens, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run("connected", owner.id, "instagram", "ig-account", "Studio", "not-a-token-envelope", "now", "now");
  const post = await service.createPost(owner, {
    accountId: "connected",
    content: { text: "A draft" },
    idempotencyKey: "no-adapter-post",
  });
  await service.approvePost(owner, post.id);
  await assert.rejects(service.queuePublication(owner, post.id, "no-adapter-job"), /not configured/);
  await assert.rejects(service.processPublicationJob("absent-job"), /not queued/);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM social_publication_jobs")
    .get() as { count: number } | undefined)?.count, 0);
  sqlite.close();
});

test("provider errors are persisted without leaking access or client secrets", async () => {
  const { sqlite, service } = fixture({
    adapter: adapter({
      async publish() {
        throw new Error("Remote rejection included fixture-access-token and test-secret");
      },
    }),
  });
  const auth = await service.startOAuth(owner, "instagram");
  const account = await service.completeOAuth(owner, "instagram",
    new URL(auth.authorizationUrl).searchParams.get("state") ?? "", "auth-code");
  const post = await service.createPost(owner, {
    accountId: account.id,
    content: { text: "Fail safely" },
    idempotencyKey: "error-post",
  });
  await service.approvePost(owner, post.id);
  const job = await service.queuePublication(owner, post.id, "error-job");
  await assert.rejects(service.processPublicationJob(job.id), /Remote rejection/);
  const storedError = (sqlite.prepare("SELECT error_message FROM social_publication_jobs WHERE id = ?")
    .get(job.id) as { error_message: string } | undefined)?.error_message;
  assert.ok(storedError);
  assert.equal(storedError.includes("fixture-access-token"), false);
  assert.equal(storedError.includes("test-secret"), false);
  assert.match(storedError, /\[REDACTED\]/);
  sqlite.close();
});

test("authenticated social routes manage account authorization, scheduled drafts, and publication gates", async () => {
  const { sqlite, service } = fixture({ adapter: adapter() });
  const app = express();
  app.use(express.json());
  app.use("/api/social", createSocialPublishingRouter({
    service,
    requireAuth: (_request, _response, next) => next(),
    currentUser: () => owner,
  }));
  const client = request(app);
  const status = await client.get("/api/social/status").expect(200);
  assert.equal(status.body.find((item: { provider: string }) => item.provider === "instagram").configured, true);

  const authorization = await client.post("/api/social/accounts/instagram/oauth").expect(200);
  const state = new URL(authorization.body.authorizationUrl).searchParams.get("state");
  assert.ok(state);
  const account = await client.get("/api/social/oauth/instagram/callback")
    .query({ state, code: "authorization-code" }).expect(201);
  assert.equal(account.body.provider, "instagram");

  const draft = await client.post("/api/social/posts").send({
    accountId: account.body.id,
    content: { text: "A finished garden, ready for evening." },
    scheduledAt: null,
    idempotencyKey: "route-post-once",
  }).expect(201);
  await client.post(`/api/social/posts/${draft.body.id}/publish`)
    .send({ idempotencyKey: "route-job-once" }).expect(409);
  await client.post(`/api/social/posts/${draft.body.id}/approve`).expect(200);
  const queued = await client.post(`/api/social/posts/${draft.body.id}/publish`)
    .send({ idempotencyKey: "route-job-once" }).expect(202);
  const published = await client.post(`/api/social/jobs/${queued.body.id}/process`).expect(200);
  assert.equal(published.body.status, "published");
  assert.equal((await client.get("/api/social/posts").expect(200)).body[0].status, "published");
  const analytics = await client.get("/api/social/analytics").expect(200);
  assert.equal(analytics.body.totalPosts, 1);
  assert.equal(analytics.body.jobsByStatus.published, 1);
  await client.get("/api/social/admin/analytics").expect(403);
  sqlite.close();
});

test("the persistent social worker only publishes due scheduled posts with a current approval", async () => {
  let current = new Date("2026-12-28T00:00:00.000Z");
  const { sqlite, service } = fixture({ adapter: adapter(), now: () => current });
  const authorization = await service.startOAuth(owner, "instagram");
  const account = await service.completeOAuth(owner, "instagram",
    new URL(authorization.authorizationUrl).searchParams.get("state") ?? "", "authorization-code");
  const post = await service.createPost(owner, {
    accountId: account.id,
    content: { text: "Scheduled caption" },
    scheduledAt: new Date(current.getTime() + 60_000).toISOString(),
    idempotencyKey: "scheduled-post-once",
  });
  await service.approvePost(owner, post.id);
  assert.deepEqual(await service.processDueScheduledPosts(), { attempted: 0, failed: 0 });
  current = new Date(current.getTime() + 60_000);
  assert.deepEqual(await service.processDueScheduledPosts(), { attempted: 1, failed: 0 });
  assert.equal((await service.listPosts(owner))[0]?.status, "published");
  assert.equal((await service.listJobs(owner))[0]?.status, "published");
  await service.disconnectAccount(owner, account.id);
  assert.deepEqual(await service.listAccounts(owner), []);
  assert.equal((await service.listPosts(owner))[0]?.status, "published");
  sqlite.close();
});
