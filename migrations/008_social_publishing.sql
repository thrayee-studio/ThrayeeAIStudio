CREATE TABLE IF NOT EXISTS social_accounts (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('instagram', 'youtube')),
  provider_account_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  encrypted_tokens TEXT NOT NULL,
  is_connected INTEGER NOT NULL DEFAULT 1 CHECK (is_connected IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (id, owner_id),
  UNIQUE (owner_id, provider, provider_account_id)
);

CREATE TABLE IF NOT EXISTS social_oauth_states (
  state_hash TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('instagram', 'youtube')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS social_oauth_states_expiry_idx ON social_oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS social_posts (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('instagram', 'youtube')),
  content_json TEXT NOT NULL CHECK (json_valid(content_json)),
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'scheduled', 'queued', 'published', 'failed')),
  scheduled_at TEXT,
  approval_snapshot_hash TEXT,
  approved_at TEXT,
  approved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (id, owner_id),
  UNIQUE (owner_id, idempotency_key),
  FOREIGN KEY (account_id, owner_id) REFERENCES social_accounts(id, owner_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS social_posts_owner_status_schedule_idx
  ON social_posts(owner_id, status, scheduled_at);

CREATE TABLE IF NOT EXISTS social_publication_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('instagram', 'youtube')),
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'published', 'failed')),
  error_message TEXT,
  provider_post_id TEXT,
  provider_post_url TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (owner_id, idempotency_key),
  FOREIGN KEY (post_id, owner_id) REFERENCES social_posts(id, owner_id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, owner_id) REFERENCES social_accounts(id, owner_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS social_jobs_status_created_idx ON social_publication_jobs(status, created_at);
