import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import type { DatabaseClient } from "./database-client.js";
import type { AuthUser, SocialPublishingAnalytics } from "./types.js";

export type SocialProvider = "instagram" | "youtube";

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string | null;
  expiresAt?: string | null;
}

export interface SocialAccountIdentity {
  providerAccountId: string;
  displayName: string;
}

export interface SocialProviderAdapter {
  exchangeAuthorizationCode(input: {
    code: string;
    redirectUri: string;
    clientId: string;
    clientSecret?: string;
  }): Promise<{ tokens: OAuthTokens; account: SocialAccountIdentity }>;
  refreshAccessToken?(input: {
    refreshToken: string;
    clientId: string;
    clientSecret?: string;
  }): Promise<OAuthTokens>;
  publish(input: {
    accessToken: string;
    providerAccountId: string;
    content: SocialPostContent;
    idempotencyKey: string;
  }): Promise<{ providerPostId: string; url?: string | null }>;
}

export interface SocialProviderConfiguration {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  adapter?: SocialProviderAdapter;
}

export interface SocialPublishingOptions {
  providers?: Partial<Record<SocialProvider, SocialProviderConfiguration>>;
  encryptionKey?: string;
  now?: () => Date;
  createId?: () => string;
}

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

interface AccountRow {
  id: string;
  owner_id: string;
  provider: SocialProvider;
  provider_account_id: string;
  display_name: string;
  encrypted_tokens: string;
  created_at: string;
}

interface OAuthStateRow {
  owner_id: string;
  provider: SocialProvider;
  expires_at: string;
}

interface PostRow {
  id: string;
  owner_id: string;
  account_id: string;
  provider: SocialProvider;
  content_json: string;
  content_hash: string;
  status: SocialPost["status"];
  scheduled_at: string | null;
  approval_snapshot_hash: string | null;
  approved_at: string | null;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
}

interface JobRow {
  id: string;
  owner_id: string;
  post_id: string;
  account_id: string;
  provider: SocialProvider;
  idempotency_key: string;
  status: SocialPublicationJob["status"];
  error_message: string | null;
  provider_post_id: string | null;
  provider_post_url: string | null;
  created_at: string;
  completed_at: string | null;
}

const PROVIDERS: Record<SocialProvider, {
  authorizationEndpoint: string;
  scopes: string[];
}> = {
  instagram: {
    authorizationEndpoint: "https://www.instagram.com/oauth/authorize",
    scopes: ["instagram_business_basic", "instagram_business_content_publish"],
  },
  youtube: {
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    scopes: ["https://www.googleapis.com/auth/youtube.upload"],
  },
};

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_TEXT_LENGTH = 5_000;
const MAX_MEDIA_URLS = 10;

export class SocialPublishingError extends Error {
  constructor(message: string, readonly statusCode = 400) {
    super(message);
    this.name = "SocialPublishingError";
  }
}

export class SocialPublishingService {
  private readonly providers: Partial<Record<SocialProvider, SocialProviderConfiguration>>;
  private readonly encryptionKey: string | undefined;
  private readonly now: () => Date;
  private readonly createId: () => string;

  constructor(
    private readonly database: DatabaseClient,
    options: SocialPublishingOptions = {},
  ) {
    this.providers = options.providers ?? {};
    this.encryptionKey = options.encryptionKey ?? process.env.SOCIAL_TOKEN_ENCRYPTION_KEY;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
  }

  async capabilities(user: AuthUser): Promise<SocialProviderCapability[]> {
    const accounts = await this.database.prepare(`
      SELECT provider, COUNT(*) AS account_count
      FROM social_accounts WHERE owner_id = ? AND is_connected = 1 GROUP BY provider
    `).all<{ provider: SocialProvider; account_count: number }>(user.id);
    const accountCounts = new Map(accounts.map((row) => [row.provider, Number(row.account_count)]));

    return (Object.keys(PROVIDERS) as SocialProvider[]).map((provider) => {
      const config = this.providers[provider];
      const hasOAuthConfig = Boolean(config?.clientId?.trim() && config.redirectUri?.trim());
      const oauthConfigured = hasOAuthConfig && Boolean(config?.adapter?.exchangeAuthorizationCode)
        && this.hasEncryptionKey();
      const publishingConfigured = oauthConfigured && Boolean(config?.adapter?.publish);
      const configured = oauthConfigured && publishingConfigured;
      const reasons = [
        !hasOAuthConfig ? "OAuth client ID and redirect URI are not configured." : "",
        hasOAuthConfig && !config?.adapter ? "Provider OAuth adapter is not configured." : "",
        !this.hasEncryptionKey() ? "SOCIAL_TOKEN_ENCRYPTION_KEY is not configured." : "",
        oauthConfigured && !config?.adapter?.publish ? "Provider publishing adapter is not configured." : "",
      ].filter(Boolean);
      return {
        provider,
        configured,
        oauthConfigured,
        publishingConfigured,
        connected: (accountCounts.get(provider) ?? 0) > 0,
        message: reasons.length ? reasons.join(" ") : "OAuth and publishing adapters are configured.",
      };
    });
  }

  async startOAuth(user: AuthUser, provider: SocialProvider): Promise<{ authorizationUrl: string; expiresAt: string }> {
    this.assertUser(user);
    const config = this.providers[provider];
    if (!config?.clientId?.trim() || !config.redirectUri?.trim()
      || !config.adapter?.exchangeAuthorizationCode) {
      throw new SocialPublishingError(`${provider} OAuth is not configured; no authorization was started.`, 503);
    }
    this.requireEncryptionKey();
    const state = randomBytes(32).toString("base64url");
    const stateHash = hash(state);
    const createdAt = this.now();
    const expiresAt = new Date(createdAt.getTime() + STATE_TTL_MS).toISOString();
    await this.database.prepare(`
      INSERT INTO social_oauth_states (state_hash, owner_id, provider, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(stateHash, user.id, provider, expiresAt, createdAt.toISOString());

    const authorizationUrl = new URL(PROVIDERS[provider].authorizationEndpoint);
    authorizationUrl.searchParams.set("client_id", config.clientId.trim());
    authorizationUrl.searchParams.set("redirect_uri", config.redirectUri);
    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set("scope", PROVIDERS[provider].scopes.join(" "));
    authorizationUrl.searchParams.set("state", state);
    if (provider === "youtube") authorizationUrl.searchParams.set("access_type", "offline");
    return { authorizationUrl: authorizationUrl.toString(), expiresAt };
  }

  async completeOAuth(
    user: AuthUser,
    provider: SocialProvider,
    state: string,
    code: string,
  ): Promise<SocialAccount> {
    this.assertUser(user);
    if (!state || state.length > 200 || !code || code.length > 8_192) {
      throw new SocialPublishingError("Invalid OAuth callback parameters.");
    }
    const config = this.providers[provider];
    if (!config?.clientId?.trim() || !config.redirectUri?.trim()
      || !config.adapter?.exchangeAuthorizationCode) {
      throw new SocialPublishingError(`${provider} OAuth is not configured.`, 503);
    }
    const now = this.now().toISOString();
    const stateHash = hash(state);
    const consumeState = this.database.transaction(async () => {
      const saved = await this.database.prepare(`
        SELECT owner_id, provider, expires_at FROM social_oauth_states WHERE state_hash = ?
      `).get<OAuthStateRow>(stateHash);
      if (!saved || saved.owner_id !== user.id || saved.provider !== provider || saved.expires_at <= now) {
        throw new SocialPublishingError("OAuth state is invalid, expired, or belongs to another user.", 403);
      }
      const deleted = await this.database.prepare(`
        DELETE FROM social_oauth_states WHERE state_hash = ? AND owner_id = ? AND expires_at > ?
      `).run(stateHash, user.id, now);
      if (deleted.changes !== 1) {
        throw new SocialPublishingError("OAuth state has already been used or expired.", 403);
      }
    });
    await consumeState();

    const result = await config.adapter.exchangeAuthorizationCode({
      code,
      redirectUri: config.redirectUri,
      clientId: config.clientId.trim(),
      ...(config.clientSecret ? { clientSecret: config.clientSecret } : {}),
    });
    if (!result.account?.providerAccountId?.trim()) {
      throw new SocialPublishingError("Provider OAuth adapter returned incomplete account credentials.", 502);
    }
    const encryptedTokens = this.encryptTokens(normalizeTokens(result.tokens));
    const timestamp = this.now().toISOString();
    const accountId = await this.saveAccount(user.id, provider, result.account, encryptedTokens, timestamp);
    return {
      id: accountId,
      provider,
      providerAccountId: result.account.providerAccountId,
      displayName: result.account.displayName || result.account.providerAccountId,
      connectedAt: timestamp,
    };
  }

  async listAccounts(user: AuthUser): Promise<SocialAccount[]> {
    this.assertUser(user);
    const rows = await this.database.prepare(`
      SELECT id, provider, provider_account_id, display_name, created_at
      FROM social_accounts WHERE owner_id = ? AND is_connected = 1 ORDER BY created_at DESC
    `).all<Pick<AccountRow, "id" | "provider" | "provider_account_id" | "display_name" | "created_at">>(user.id);
    return rows.map((row) => ({
      id: row.id,
      provider: row.provider,
      providerAccountId: row.provider_account_id,
      displayName: row.display_name,
      connectedAt: row.created_at,
    }));
  }

  async disconnectAccount(user: AuthUser, accountId: string): Promise<void> {
    this.assertUser(user);
    await this.database.transaction(async () => {
      const lockedAccount = await this.database.prepare(`
        UPDATE social_accounts SET updated_at = ?
        WHERE id = ? AND owner_id = ? AND is_connected = 1
      `).run(this.now().toISOString(), accountId, user.id);
      if (lockedAccount.changes !== 1) {
        const connected = await this.database.prepare(`
          SELECT 1 FROM social_accounts WHERE id = ? AND owner_id = ? AND is_connected = 1
        `).get(accountId, user.id);
        if (!connected) throw new SocialPublishingError("Social account not found.", 404);
      }
      const activeJob = await this.database.prepare(`
        SELECT 1 FROM social_publication_jobs
        WHERE account_id = ? AND owner_id = ? AND status IN ('queued', 'running') LIMIT 1
      `).get(accountId, user.id);
      if (activeJob) throw new SocialPublishingError("Finish or cancel queued publication jobs before disconnecting this account.", 409);
      const result = await this.database.prepare(`
        UPDATE social_accounts SET is_connected = 0, encrypted_tokens = '', updated_at = ?
        WHERE id = ? AND owner_id = ? AND is_connected = 1
      `).run(this.now().toISOString(), accountId, user.id);
      if (result.changes !== 1) throw new SocialPublishingError("Social account not found.", 404);
    })();
  }

  async createPost(
    user: AuthUser,
    input: { accountId: string; content: SocialPostContent; scheduledAt?: string | null; idempotencyKey: string },
  ): Promise<SocialPost> {
    this.assertUser(user);
    validateIdempotencyKey(input.idempotencyKey);
    const content = normalizeContent(input.content);
    const scheduledAt = normalizeSchedule(input.scheduledAt ?? null, this.now());
    const existing = await this.database.prepare(`
      SELECT * FROM social_posts WHERE owner_id = ? AND idempotency_key = ?
    `).get<PostRow>(user.id, input.idempotencyKey);
    if (existing) return toPost(existing);

    const account = await this.database.prepare(`
      SELECT id, provider FROM social_accounts WHERE id = ? AND owner_id = ? AND is_connected = 1
    `).get<{ id: string; provider: SocialProvider }>(input.accountId, user.id);
    if (!account) throw new SocialPublishingError("Social account not found.", 404);
    const timestamp = this.now().toISOString();
    const post: PostRow = {
      id: this.createId(),
      owner_id: user.id,
      account_id: account.id,
      provider: account.provider,
      content_json: JSON.stringify(content),
      content_hash: contentHash(content),
      status: scheduledAt ? "scheduled" : "draft",
      scheduled_at: scheduledAt,
      approval_snapshot_hash: null,
      approved_at: null,
      idempotency_key: input.idempotencyKey,
      created_at: timestamp,
      updated_at: timestamp,
    };
    await this.database.prepare(`
      INSERT INTO social_posts
        (id, owner_id, account_id, provider, content_json, content_hash, status, scheduled_at,
         approval_snapshot_hash, approved_at, approved_by, idempotency_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
    `).run(post.id, post.owner_id, post.account_id, post.provider, post.content_json, post.content_hash,
      post.status, post.scheduled_at, post.idempotency_key, timestamp, timestamp);
    return toPost(post);
  }

  async updatePost(
    user: AuthUser,
    postId: string,
    input: { content: SocialPostContent; scheduledAt?: string | null },
  ): Promise<SocialPost> {
    this.assertUser(user);
    const post = await this.getOwnedPost(user.id, postId);
    if (post.status !== "draft" && post.status !== "scheduled") {
      throw new SocialPublishingError("Only draft or scheduled posts can be edited.", 409);
    }
    const content = normalizeContent(input.content);
    const scheduledAt = normalizeSchedule(input.scheduledAt ?? null, this.now());
    const timestamp = this.now().toISOString();
    const status = scheduledAt ? "scheduled" : "draft";
    await this.database.prepare(`
      UPDATE social_posts SET content_json = ?, content_hash = ?, status = ?, scheduled_at = ?,
        approval_snapshot_hash = NULL, approved_at = NULL, approved_by = NULL, updated_at = ?
      WHERE id = ? AND owner_id = ? AND status IN ('draft', 'scheduled')
    `).run(JSON.stringify(content), contentHash(content), status, scheduledAt, timestamp, postId, user.id);
    return toPost({ ...post, content_json: JSON.stringify(content), content_hash: contentHash(content),
      status, scheduled_at: scheduledAt, approval_snapshot_hash: null, approved_at: null, updated_at: timestamp });
  }

  async approvePost(user: AuthUser, postId: string): Promise<SocialPost> {
    this.assertUser(user);
    const post = await this.getOwnedPost(user.id, postId);
    if (post.status !== "draft" && post.status !== "scheduled") {
      throw new SocialPublishingError("Only draft or scheduled posts can be approved.", 409);
    }
    const timestamp = this.now().toISOString();
    const result = await this.database.prepare(`
      UPDATE social_posts SET approval_snapshot_hash = content_hash, approved_at = ?,
        approved_by = ?, updated_at = ?
      WHERE id = ? AND owner_id = ? AND status IN ('draft', 'scheduled') AND content_hash = ?
    `).run(timestamp, user.id, timestamp, postId, user.id, post.content_hash);
    if (result.changes !== 1) throw new SocialPublishingError("Post changed while approval was being recorded.", 409);
    return toPost({ ...post, approval_snapshot_hash: post.content_hash, approved_at: timestamp, updated_at: timestamp });
  }

  async queuePublication(user: AuthUser, postId: string, idempotencyKey: string): Promise<SocialPublicationJob> {
    this.assertUser(user);
    validateIdempotencyKey(idempotencyKey);
    const post = await this.getOwnedPost(user.id, postId);
    const duplicate = await this.database.prepare(`
      SELECT * FROM social_publication_jobs WHERE owner_id = ? AND idempotency_key = ?
    `).get<JobRow>(user.id, idempotencyKey);
    if (duplicate) return toJob(duplicate);
    if (!this.providers[post.provider]?.adapter?.publish) {
      throw new SocialPublishingError(`${post.provider} publishing adapter is not configured; nothing was queued.`, 503);
    }
    if (post.status !== "draft" && post.status !== "scheduled") {
      throw new SocialPublishingError("Post is not eligible for publication.", 409);
    }
    if (!post.approved_at || post.approval_snapshot_hash !== post.content_hash) {
      throw new SocialPublishingError("Post requires explicit approval for its current content.", 409);
    }
    const now = this.now();
    if (post.scheduled_at && new Date(post.scheduled_at).getTime() > now.getTime()) {
      throw new SocialPublishingError("Scheduled post is not due yet.", 409);
    }
    const jobId = this.createId();
    const timestamp = now.toISOString();
    const createJob = this.database.transaction(async () => {
      const alreadyExists = await this.database.prepare(`
        SELECT * FROM social_publication_jobs WHERE owner_id = ? AND idempotency_key = ?
      `).get<JobRow>(user.id, idempotencyKey);
      if (alreadyExists) return alreadyExists;
      const current = await this.getOwnedPost(user.id, postId);
      if (current.status !== "draft" && current.status !== "scheduled"
        || !current.approved_at || current.approval_snapshot_hash !== current.content_hash) {
        throw new SocialPublishingError("Post is no longer approved for publication.", 409);
      }
      if (current.scheduled_at && new Date(current.scheduled_at).getTime() > now.getTime()) {
        throw new SocialPublishingError("Scheduled post is not due yet.", 409);
      }
      const connectedAccount = await this.database.prepare(`
        UPDATE social_accounts SET updated_at = ?
        WHERE id = ? AND owner_id = ? AND is_connected = 1
      `).run(timestamp, current.account_id, user.id);
      if (connectedAccount.changes !== 1) {
        const stillConnected = await this.database.prepare(`
          SELECT 1 FROM social_accounts WHERE id = ? AND owner_id = ? AND is_connected = 1
        `).get(current.account_id, user.id);
        if (!stillConnected) {
          throw new SocialPublishingError("Connect the social account before queuing publication.", 409);
        }
      }
      await this.database.prepare(`
        INSERT INTO social_publication_jobs
          (id, owner_id, post_id, account_id, provider, idempotency_key, status, error_message,
           provider_post_id, provider_post_url, created_at, completed_at)
        VALUES (?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, ?, NULL)
      `).run(jobId, user.id, postId, current.account_id, current.provider, idempotencyKey, timestamp);
      await this.database.prepare(`
        UPDATE social_posts SET status = 'queued', updated_at = ?
        WHERE id = ? AND owner_id = ? AND status IN ('draft', 'scheduled')
      `).run(timestamp, postId, user.id);
      return undefined;
    });
    const created = await createJob();
    if (created) return toJob(created);
    const row = await this.database.prepare(`
      SELECT * FROM social_publication_jobs WHERE owner_id = ? AND idempotency_key = ?
    `).get<JobRow>(user.id, idempotencyKey);
    if (!row) throw new SocialPublishingError("Could not create publication job.", 500);
    return toJob(row);
  }

  async listPosts(user: AuthUser): Promise<SocialPost[]> {
    this.assertUser(user);
    const rows = await this.database.prepare(`
      SELECT * FROM social_posts WHERE owner_id = ? ORDER BY created_at DESC
    `).all<PostRow>(user.id);
    return rows.map(toPost);
  }

  async listJobs(user: AuthUser): Promise<SocialPublicationJob[]> {
    this.assertUser(user);
    const rows = await this.database.prepare(`
      SELECT * FROM social_publication_jobs WHERE owner_id = ? ORDER BY created_at DESC
    `).all<JobRow>(user.id);
    return rows.map(toJob);
  }

  async analytics(user: AuthUser): Promise<SocialPublishingAnalytics> {
    this.assertUser(user);
    return this.aggregateAnalytics(user.id);
  }

  async adminAnalytics(user: AuthUser): Promise<SocialPublishingAnalytics> {
    this.assertUser(user);
    if (user.role !== "admin") throw new SocialPublishingError("Administrator access is required.", 403);
    return this.aggregateAnalytics();
  }

  async processDueScheduledPosts(limit = 20): Promise<{ attempted: number; failed: number }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new SocialPublishingError("Scheduled post batch size must be from 1 to 100.", 400);
    }
    if (!this.hasEncryptionKey()) return { attempted: 0, failed: 0 };
    const providers = (Object.keys(PROVIDERS) as SocialProvider[])
      .filter((provider) => Boolean(this.providers[provider]?.adapter?.publish));
    if (!providers.length) return { attempted: 0, failed: 0 };
    const now = this.now().toISOString();
    const rows = await this.database.prepare(`
      SELECT p.id AS postId, p.owner_id AS ownerId, p.account_id AS accountId,
        p.provider, u.email, u.display_name AS displayName, u.role
      FROM social_posts p
      JOIN users u ON u.id = p.owner_id
      JOIN social_accounts a ON a.id = p.account_id AND a.owner_id = p.owner_id AND a.is_connected = 1
      WHERE p.status = 'scheduled' AND p.scheduled_at <= ?
        AND p.approved_at IS NOT NULL AND p.approval_snapshot_hash = p.content_hash
        AND p.provider IN (${providers.map(() => "?").join(",")})
      ORDER BY p.scheduled_at ASC LIMIT ?
    `).all<{
      postId: string;
      ownerId: string;
      accountId: string;
      provider: SocialProvider;
      email: string;
      displayName: string;
      role: AuthUser["role"];
    }>(now, ...providers, limit);
    let failed = 0;
    for (const row of rows) {
      const owner: AuthUser = {
        id: row.ownerId,
        email: row.email,
        displayName: row.displayName,
        role: row.role,
      };
      try {
        const job = await this.queuePublication(owner, row.postId, `scheduled-${row.postId}`);
        if (job.status === "queued") await this.processPublicationJob(job.id);
      } catch {
        failed += 1;
      }
    }
    return { attempted: rows.length, failed };
  }

  async processPublicationJob(jobId: string): Promise<SocialPublicationJob> {
    const claim = await this.database.prepare(`
      UPDATE social_publication_jobs SET status = 'running', error_message = NULL
      WHERE id = ? AND status = 'queued'
    `).run(jobId);
    if (claim.changes !== 1) throw new SocialPublishingError("Publication job is not queued or does not exist.", 409);
    const job = await this.database.prepare(`
      SELECT * FROM social_publication_jobs WHERE id = ?
    `).get<JobRow>(jobId);
    if (!job) throw new SocialPublishingError("Publication job not found.", 404);
    const secretsToRedact = [this.providers[job.provider]?.clientSecret ?? ""];
    try {
      const post = await this.database.prepare(`
        SELECT * FROM social_posts WHERE id = ? AND owner_id = ?
      `).get<PostRow>(job.post_id, job.owner_id);
      if (!post || post.status !== "queued" || post.approval_snapshot_hash !== post.content_hash) {
        throw new SocialPublishingError("Post content no longer matches its explicit approval.", 409);
      }
      const account = await this.database.prepare(`
        SELECT * FROM social_accounts WHERE id = ? AND owner_id = ? AND provider = ? AND is_connected = 1
      `).get<AccountRow>(job.account_id, job.owner_id, job.provider);
      if (!account) throw new SocialPublishingError("Connected social account is unavailable.", 404);
      const config = this.providers[job.provider];
      if (!config?.adapter?.publish) {
        throw new SocialPublishingError(`${job.provider} publishing adapter is not configured.`, 503);
      }
      let tokens = this.decryptTokens(account.encrypted_tokens);
      secretsToRedact.push(tokens.accessToken, tokens.refreshToken ?? "");
      if (tokens.expiresAt && new Date(tokens.expiresAt).getTime() <= this.now().getTime()) {
        if (!tokens.refreshToken || !config.adapter.refreshAccessToken) {
          throw new SocialPublishingError("Social account token expired and cannot be refreshed.", 401);
        }
        tokens = normalizeTokens(await config.adapter.refreshAccessToken({
          refreshToken: tokens.refreshToken,
          clientId: config.clientId ?? "",
          ...(config.clientSecret ? { clientSecret: config.clientSecret } : {}),
        }));
        secretsToRedact.push(tokens.accessToken, tokens.refreshToken ?? "");
        await this.database.prepare(`
          UPDATE social_accounts SET encrypted_tokens = ?, updated_at = ?
          WHERE id = ? AND owner_id = ?
        `).run(this.encryptTokens(tokens), this.now().toISOString(), account.id, job.owner_id);
      }
      const result = await config.adapter.publish({
        accessToken: tokens.accessToken,
        providerAccountId: account.provider_account_id,
        content: normalizeContent(JSON.parse(post.content_json) as SocialPostContent),
        idempotencyKey: job.idempotency_key,
      });
      if (!result.providerPostId?.trim()) {
        throw new SocialPublishingError("Provider adapter did not confirm a published post.", 502);
      }
      const completedAt = this.now().toISOString();
      await this.database.prepare(`
        UPDATE social_publication_jobs SET status = 'published', provider_post_id = ?,
          provider_post_url = ?, completed_at = ?, error_message = NULL
        WHERE id = ? AND status = 'running'
      `).run(result.providerPostId, result.url ?? null, completedAt, jobId);
      await this.database.prepare(`
        UPDATE social_posts SET status = 'published', updated_at = ?
        WHERE id = ? AND owner_id = ? AND status = 'queued'
      `).run(completedAt, post.id, job.owner_id);
      return toJob({ ...job, status: "published", provider_post_id: result.providerPostId,
        provider_post_url: result.url ?? null, completed_at: completedAt });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Provider publication failed.";
      const safeMessage = redactSecrets(message, secretsToRedact);
      const failedAt = this.now().toISOString();
      await this.database.prepare(`
        UPDATE social_publication_jobs SET status = 'failed', error_message = ?, completed_at = ?
        WHERE id = ? AND status = 'running'
      `).run(safeMessage.slice(0, 1_000), failedAt, jobId);
      await this.database.prepare(`
        UPDATE social_posts SET status = 'failed', updated_at = ?
        WHERE id = ? AND owner_id = ? AND status = 'queued'
      `).run(failedAt, job.post_id, job.owner_id);
      throw error;
    }
  }

  private async getOwnedPost(ownerId: string, postId: string): Promise<PostRow> {
    const post = await this.database.prepare(`
      SELECT * FROM social_posts WHERE id = ? AND owner_id = ?
    `).get<PostRow>(postId, ownerId);
    if (!post) throw new SocialPublishingError("Post not found.", 404);
    return post;
  }

  private async aggregateAnalytics(ownerId?: string): Promise<SocialPublishingAnalytics> {
    const ownerFilter = ownerId ? " WHERE owner_id = ?" : "";
    const posts = await this.database.prepare(`
      SELECT status, COUNT(*) AS count FROM social_posts${ownerFilter} GROUP BY status
    `).all<{ status: SocialPost["status"]; count: number }>(...(ownerId ? [ownerId] : []));
    const jobs = await this.database.prepare(`
      SELECT status, COUNT(*) AS count FROM social_publication_jobs${ownerFilter} GROUP BY status
    `).all<{ status: SocialPublicationJob["status"]; count: number }>(...(ownerId ? [ownerId] : []));
    const postsByStatus: SocialPublishingAnalytics["postsByStatus"] = {
      draft: 0, scheduled: 0, queued: 0, published: 0, failed: 0,
    };
    const jobsByStatus: SocialPublishingAnalytics["jobsByStatus"] = {
      queued: 0, running: 0, published: 0, failed: 0,
    };
    for (const row of posts) postsByStatus[row.status] = Number(row.count);
    for (const row of jobs) jobsByStatus[row.status] = Number(row.count);
    return {
      postsByStatus,
      jobsByStatus,
      totalPosts: Object.values(postsByStatus).reduce((total, count) => total + count, 0),
      totalJobs: Object.values(jobsByStatus).reduce((total, count) => total + count, 0),
    };
  }

  private async saveAccount(
    ownerId: string,
    provider: SocialProvider,
    identity: SocialAccountIdentity,
    encryptedTokens: string,
    timestamp: string,
  ): Promise<string> {
    const existing = await this.database.prepare(`
      SELECT id FROM social_accounts
      WHERE owner_id = ? AND provider = ? AND provider_account_id = ?
    `).get<{ id: string }>(ownerId, provider, identity.providerAccountId);
    if (existing) {
      await this.database.prepare(`
        UPDATE social_accounts SET display_name = ?, encrypted_tokens = ?, updated_at = ?, is_connected = 1
        WHERE id = ? AND owner_id = ?
        `).run(identity.displayName || identity.providerAccountId, encryptedTokens, timestamp, existing.id, ownerId);
      return existing.id;
    }
    const id = this.createId();
    await this.database.prepare(`
      INSERT INTO social_accounts
        (id, owner_id, provider, provider_account_id, display_name, encrypted_tokens, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, ownerId, provider, identity.providerAccountId, identity.displayName || identity.providerAccountId,
      encryptedTokens, timestamp, timestamp);
    return id;
  }

  private encryptTokens(tokens: OAuthTokens): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.requireEncryptionKey(), iv);
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(tokens), "utf8"),
      cipher.final(),
    ]);
    return `v1.${iv.toString("base64")}.${cipher.getAuthTag().toString("base64")}.${ciphertext.toString("base64")}`;
  }

  private decryptTokens(envelope: string): OAuthTokens {
    const [version, ivText, tagText, ciphertextText, extra] = envelope.split(".");
    if (version !== "v1" || !ivText || !tagText || !ciphertextText || extra !== undefined) {
      throw new SocialPublishingError("Stored social account credentials are invalid.", 500);
    }
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.requireEncryptionKey(), Buffer.from(ivText, "base64"));
      decipher.setAuthTag(Buffer.from(tagText, "base64"));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(ciphertextText, "base64")),
        decipher.final(),
      ]).toString("utf8");
      const tokens = JSON.parse(plaintext) as OAuthTokens;
      if (typeof tokens.accessToken !== "string" || !tokens.accessToken) throw new Error("Missing access token.");
      return tokens;
    } catch {
      throw new SocialPublishingError("Could not decrypt social account credentials; check SOCIAL_TOKEN_ENCRYPTION_KEY.", 500);
    }
  }

  private hasEncryptionKey(): boolean {
    try {
      this.requireEncryptionKey();
      return true;
    } catch {
      return false;
    }
  }

  private requireEncryptionKey(): Buffer {
    const value = this.encryptionKey?.trim();
    if (!value) {
      throw new SocialPublishingError("SOCIAL_TOKEN_ENCRYPTION_KEY is required to store or use social tokens.", 503);
    }
    if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, "hex");
    const decoded = Buffer.from(value, "base64");
    if (decoded.length === 32 && decoded.toString("base64").replace(/=+$/, "") === value.replace(/=+$/, "")) {
      return decoded;
    }
    throw new SocialPublishingError("SOCIAL_TOKEN_ENCRYPTION_KEY must be 32 bytes encoded as 64 hex or base64 characters.", 503);
  }

  private assertUser(user: AuthUser): void {
    if (!user || typeof user.id !== "string" || !user.id.trim()) {
      throw new SocialPublishingError("Authenticated user is required.", 401);
    }
  }
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function redactSecrets(message: string, secrets: string[]): string {
  let result = message;
  for (const secret of secrets.filter((value) => value.length > 0)) {
    result = result.split(secret).join("[REDACTED]");
  }
  return result;
}

function contentHash(content: SocialPostContent): string {
  return hash(JSON.stringify(content));
}

function normalizeContent(input: SocialPostContent): SocialPostContent {
  if (!input || typeof input.text !== "string") throw new SocialPublishingError("Post text is required.");
  const text = input.text.trim();
  if (!text || text.length > MAX_TEXT_LENGTH) {
    throw new SocialPublishingError(`Post text must be between 1 and ${MAX_TEXT_LENGTH} characters.`);
  }
  const mediaUrls = input.mediaUrls ?? [];
  if (!Array.isArray(mediaUrls) || mediaUrls.length > MAX_MEDIA_URLS
    || mediaUrls.some((url) => typeof url !== "string" || url.length > 2_048)) {
    throw new SocialPublishingError(`Post media must contain at most ${MAX_MEDIA_URLS} valid URLs.`);
  }
  for (const mediaUrl of mediaUrls) {
    let url: URL;
    try {
      url = new URL(mediaUrl);
    } catch {
      throw new SocialPublishingError("Post media URLs must be absolute HTTP or HTTPS URLs.");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new SocialPublishingError("Post media URLs must use HTTP or HTTPS.");
    }
  }
  return { text, mediaUrls: [...mediaUrls] };
}

function normalizeTokens(input: OAuthTokens): OAuthTokens {
  if (!input || typeof input.accessToken !== "string" || !input.accessToken.trim()) {
    throw new SocialPublishingError("Provider did not return an access token.", 502);
  }
  if (input.refreshToken !== undefined && input.refreshToken !== null
    && typeof input.refreshToken !== "string") {
    throw new SocialPublishingError("Provider returned an invalid refresh token.", 502);
  }
  if (input.expiresAt !== undefined && input.expiresAt !== null
    && (typeof input.expiresAt !== "string" || !Number.isFinite(Date.parse(input.expiresAt)))) {
    throw new SocialPublishingError("Provider returned an invalid token expiry.", 502);
  }
  return {
    accessToken: input.accessToken,
    ...(input.refreshToken ? { refreshToken: input.refreshToken } : {}),
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
  };
}

function normalizeSchedule(value: string | null, now: Date): string | null {
  if (value === null) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time) || time <= now.getTime()) {
    throw new SocialPublishingError("Scheduled time must be a valid future timestamp.");
  }
  return new Date(time).toISOString();
}

function validateIdempotencyKey(value: string): void {
  if (typeof value !== "string" || value.length < 1 || value.length > 160 || !/^[A-Za-z0-9._:-]+$/.test(value)) {
    throw new SocialPublishingError("A valid idempotency key is required.");
  }
}

function toPost(row: PostRow): SocialPost {
  return {
    id: row.id,
    accountId: row.account_id,
    provider: row.provider,
    content: JSON.parse(row.content_json) as SocialPostContent,
    contentHash: row.content_hash,
    status: row.status,
    scheduledAt: row.scheduled_at,
    approvedAt: row.approved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toJob(row: JobRow): SocialPublicationJob {
  return {
    id: row.id,
    postId: row.post_id,
    status: row.status,
    errorMessage: row.error_message,
    providerPostId: row.provider_post_id,
    providerPostUrl: row.provider_post_url,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}
