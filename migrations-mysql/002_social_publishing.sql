CREATE TABLE IF NOT EXISTS social_accounts (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  owner_id VARCHAR(100) NOT NULL,
  provider VARCHAR(32) NOT NULL,
  provider_account_id VARCHAR(255) NOT NULL,
  display_name VARCHAR(255) NOT NULL,
  encrypted_tokens TEXT NOT NULL,
  is_connected TINYINT(1) NOT NULL DEFAULT 1,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY social_accounts_owner_id_unique (id, owner_id),
  UNIQUE KEY social_accounts_provider_account_unique (owner_id, provider, provider_account_id),
  CONSTRAINT social_accounts_owner_fk FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS social_oauth_states (
  state_hash CHAR(64) NOT NULL PRIMARY KEY,
  owner_id VARCHAR(100) NOT NULL,
  provider VARCHAR(32) NOT NULL,
  expires_at VARCHAR(32) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  KEY social_oauth_states_expiry_idx (expires_at),
  CONSTRAINT social_oauth_states_owner_fk FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS social_posts (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  owner_id VARCHAR(100) NOT NULL,
  account_id VARCHAR(100) NOT NULL,
  provider VARCHAR(32) NOT NULL,
  content_json TEXT NOT NULL,
  content_hash CHAR(64) NOT NULL,
  status VARCHAR(32) NOT NULL,
  scheduled_at VARCHAR(32),
  approval_snapshot_hash CHAR(64),
  approved_at VARCHAR(32),
  approved_by VARCHAR(100),
  idempotency_key VARCHAR(160) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY social_posts_owner_id_unique (id, owner_id),
  UNIQUE KEY social_posts_owner_idempotency_unique (owner_id, idempotency_key),
  KEY social_posts_owner_status_schedule_idx (owner_id, status, scheduled_at),
  CONSTRAINT social_posts_owner_fk FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT social_posts_account_owner_fk FOREIGN KEY (account_id, owner_id)
    REFERENCES social_accounts(id, owner_id) ON DELETE CASCADE,
  CONSTRAINT social_posts_approver_fk FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS social_publication_jobs (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  owner_id VARCHAR(100) NOT NULL,
  post_id VARCHAR(100) NOT NULL,
  account_id VARCHAR(100) NOT NULL,
  provider VARCHAR(32) NOT NULL,
  idempotency_key VARCHAR(160) NOT NULL,
  status VARCHAR(32) NOT NULL,
  error_message VARCHAR(1000),
  provider_post_id VARCHAR(255),
  provider_post_url TEXT,
  created_at VARCHAR(32) NOT NULL,
  completed_at VARCHAR(32),
  UNIQUE KEY social_jobs_owner_idempotency_unique (owner_id, idempotency_key),
  KEY social_jobs_status_created_idx (status, created_at),
  CONSTRAINT social_jobs_owner_fk FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT social_jobs_post_owner_fk FOREIGN KEY (post_id, owner_id)
    REFERENCES social_posts(id, owner_id) ON DELETE CASCADE,
  CONSTRAINT social_jobs_account_owner_fk FOREIGN KEY (account_id, owner_id)
    REFERENCES social_accounts(id, owner_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
