CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  email VARCHAR(254) NOT NULL UNIQUE,
  display_name VARCHAR(100) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role VARCHAR(16) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS projects (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  client_name VARCHAR(120) NOT NULL DEFAULT '',
  location VARCHAR(160) NOT NULL,
  category VARCHAR(64) NOT NULL DEFAULT 'other',
  status VARCHAR(32) NOT NULL,
  workflow_status VARCHAR(32) NOT NULL DEFAULT 'draft',
  description TEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  archived_at VARCHAR(32),
  owner_id VARCHAR(100),
  cover_media_id VARCHAR(100),
  CONSTRAINT projects_owner_fk FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS media (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  project_id VARCHAR(100) NOT NULL,
  original_name VARCHAR(255) NOT NULL,
  storage_key VARCHAR(255) NOT NULL UNIQUE,
  mime_type VARCHAR(100) NOT NULL,
  size_bytes BIGINT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  width INT,
  height INT,
  CONSTRAINT media_project_fk FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  INDEX media_project_created_idx (project_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash CHAR(64) NOT NULL PRIMARY KEY,
  user_id VARCHAR(100) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  expires_at BIGINT NOT NULL,
  last_used_at BIGINT NOT NULL,
  CONSTRAINT sessions_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX sessions_expiry_idx (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS processing_jobs (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  project_id VARCHAR(100) NOT NULL,
  media_id VARCHAR(100),
  job_type VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL,
  attempt_count INT NOT NULL DEFAULT 0,
  error_message TEXT,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  stage VARCHAR(16) NOT NULL DEFAULT 'cleaning',
  parent_job_id VARCHAR(100),
  provider_job_id VARCHAR(255),
  settings_json LONGTEXT NOT NULL,
  mask_edits_json LONGTEXT NOT NULL,
  model_name VARCHAR(255),
  model_version VARCHAR(255),
  analysis_storage_key VARCHAR(255),
  analysis_mime_type VARCHAR(100),
  mask_storage_key VARCHAR(255),
  mask_mime_type VARCHAR(100),
  result_storage_key VARCHAR(255),
  result_mime_type VARCHAR(100),
  completed_at VARCHAR(32),
  approval_status VARCHAR(32) NOT NULL DEFAULT 'pending',
  approved_at VARCHAR(32),
  CONSTRAINT processing_jobs_project_fk FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  CONSTRAINT processing_jobs_media_fk FOREIGN KEY (media_id) REFERENCES media(id) ON DELETE RESTRICT,
  CONSTRAINT processing_jobs_parent_fk FOREIGN KEY (parent_job_id) REFERENCES processing_jobs(id) ON DELETE SET NULL,
  INDEX processing_jobs_status_idx (status),
  INDEX processing_jobs_project_idx (project_id, created_at),
  INDEX processing_jobs_media_created_idx (media_id, created_at),
  INDEX processing_jobs_parent_idx (parent_job_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS approvals (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  project_id VARCHAR(100) NOT NULL,
  status VARCHAR(16) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  decided_at VARCHAR(32),
  CONSTRAINT approvals_project_fk FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  INDEX approvals_status_idx (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS activity_logs (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  actor_user_id VARCHAR(100),
  event_type VARCHAR(255) NOT NULL,
  target_type VARCHAR(100) NOT NULL,
  target_id VARCHAR(100),
  details_json LONGTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  CONSTRAINT activity_logs_actor_fk FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL,
  INDEX activity_logs_actor_created_idx (actor_user_id, created_at),
  INDEX activity_logs_project_created_idx (target_type, target_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS processing_job_logs (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  job_id VARCHAR(100) NOT NULL,
  level VARCHAR(16) NOT NULL,
  message VARCHAR(1000) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  CONSTRAINT processing_job_logs_job_fk FOREIGN KEY (job_id) REFERENCES processing_jobs(id) ON DELETE CASCADE,
  INDEX processing_job_logs_job_created_idx (job_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS brand_settings (
  owner_id VARCHAR(100) NOT NULL PRIMARY KEY,
  brand_name VARCHAR(120) NOT NULL DEFAULT 'Thrayee Studio',
  logo_storage_key VARCHAR(255) UNIQUE,
  logo_mime_type VARCHAR(100),
  primary_color VARCHAR(7) NOT NULL DEFAULT '#355a43',
  secondary_color VARCHAR(7) NOT NULL DEFAULT '#eaf0e8',
  accent_color VARCHAR(7) NOT NULL DEFAULT '#a18d58',
  background_color VARCHAR(7) NOT NULL DEFAULT '#f7f7f3',
  font_family VARCHAR(32) NOT NULL DEFAULT 'Manrope',
  phone VARCHAR(40) NOT NULL DEFAULT '+91 96769 43498',
  email VARCHAR(254) NOT NULL DEFAULT 'shruthi@thrayeestudio.in',
  website VARCHAR(300) NOT NULL DEFAULT 'https://thrayeestudio.in',
  location VARCHAR(120) NOT NULL DEFAULT 'Hyderabad, India',
  standard_cta VARCHAR(160) NOT NULL DEFAULT 'Begin your landscape story.',
  updated_at VARCHAR(32) NOT NULL,
  CONSTRAINT brand_settings_owner_fk FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS creative_templates (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  owner_id VARCHAR(100),
  name VARCHAR(80) NOT NULL,
  format VARCHAR(40) NOT NULL,
  layout_json LONGTEXT NOT NULL,
  is_builtin TINYINT NOT NULL DEFAULT 0,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  CONSTRAINT creative_templates_owner_fk FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE KEY creative_templates_owner_name_uq (owner_id, name),
  INDEX creative_templates_owner_updated_idx (owner_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO creative_templates (id, name, format, layout_json, is_builtin, created_at, updated_at)
VALUES
  ('00000000-0000-4000-8000-000000000101', 'Rooted Editorial', 'instagram-portrait', '{"headlineX":0.08,"headlineY":0.78,"headlineSize":64,"alignment":"left","overlayOpacity":0.16}', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000000102', 'Garden Notes', 'instagram-story', '{"headlineX":0.1,"headlineY":0.83,"headlineSize":68,"alignment":"left","overlayOpacity":0.16}', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000000103', 'Quiet Geometry', 'instagram-square', '{"headlineX":0.07,"headlineY":0.8,"headlineSize":58,"alignment":"left","overlayOpacity":0.16}', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000000104', 'Landscape Feature', 'youtube-thumbnail', '{"headlineX":0.06,"headlineY":0.82,"headlineSize":72,"alignment":"left","overlayOpacity":0.16}', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000000105', 'Community Garden', 'youtube-community', '{"headlineX":0.08,"headlineY":0.78,"headlineSize":58,"alignment":"left","overlayOpacity":0.16}', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000000106', 'Living Sequence', 'carousel', '{"headlineX":0.08,"headlineY":0.78,"headlineSize":64,"alignment":"left","overlayOpacity":0.16}', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('00000000-0000-4000-8000-000000000107', 'Before / After', 'before-after', '{"headlineX":0.07,"headlineY":0.84,"headlineSize":60,"alignment":"left","overlayOpacity":0.16}', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

CREATE TABLE IF NOT EXISTS marketing_campaigns (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  owner_id VARCHAR(100) NOT NULL,
  project_id VARCHAR(100) NOT NULL,
  template_id VARCHAR(100),
  name VARCHAR(120) NOT NULL,
  platform VARCHAR(16) NOT NULL,
  format VARCHAR(40) NOT NULL,
  headline VARCHAR(180) NOT NULL DEFAULT '',
  caption TEXT NOT NULL,
  hashtags VARCHAR(2000) NOT NULL DEFAULT '',
  youtube_hashtags VARCHAR(2000) NOT NULL DEFAULT '',
  cta VARCHAR(300) NOT NULL DEFAULT '',
  project_description TEXT NOT NULL,
  ad_copy TEXT NOT NULL,
  seo_description TEXT NOT NULL,
  youtube_title VARCHAR(120) NOT NULL DEFAULT '',
  youtube_description TEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  image_refs_json LONGTEXT NOT NULL,
  layout_json LONGTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  current_revision_id VARCHAR(100),
  CONSTRAINT campaigns_owner_fk FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT campaigns_project_fk FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  CONSTRAINT campaigns_template_fk FOREIGN KEY (template_id) REFERENCES creative_templates(id) ON DELETE SET NULL,
  INDEX marketing_campaigns_owner_updated_idx (owner_id, updated_at),
  INDEX marketing_campaigns_project_idx (project_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS video_assets (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  project_id VARCHAR(100) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  original_name VARCHAR(255) NOT NULL,
  storage_key VARCHAR(255) NOT NULL UNIQUE,
  mime_type VARCHAR(100) NOT NULL,
  size_bytes BIGINT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  CONSTRAINT video_assets_project_fk FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  UNIQUE KEY video_assets_project_sha_uq (project_id, sha256),
  INDEX video_assets_project_kind_created_idx (project_id, kind, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS video_jobs (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  owner_id VARCHAR(100) NOT NULL,
  project_id VARCHAR(100) NOT NULL,
  job_type VARCHAR(32) NOT NULL,
  status VARCHAR(16) NOT NULL,
  progress INT NOT NULL DEFAULT 0,
  attempt_count INT NOT NULL DEFAULT 0,
  request_json LONGTEXT NOT NULL,
  error_message TEXT,
  result_storage_key VARCHAR(255) UNIQUE,
  result_mime_type VARCHAR(100),
  model_name VARCHAR(255),
  model_version VARCHAR(255),
  review_status VARCHAR(16) NOT NULL DEFAULT 'pending',
  workflow_key VARCHAR(255) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  completed_at VARCHAR(32),
  CONSTRAINT video_jobs_owner_fk FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT video_jobs_project_fk FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  INDEX video_jobs_owner_created_idx (owner_id, created_at),
  INDEX video_jobs_project_created_idx (project_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS video_job_assets (
  job_id VARCHAR(100) NOT NULL,
  asset_id VARCHAR(100) NOT NULL,
  PRIMARY KEY (job_id, asset_id),
  CONSTRAINT video_job_assets_job_fk FOREIGN KEY (job_id) REFERENCES video_jobs(id) ON DELETE CASCADE,
  CONSTRAINT video_job_assets_asset_fk FOREIGN KEY (asset_id) REFERENCES video_assets(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS video_job_photo_sources (
  job_id VARCHAR(100) NOT NULL,
  source_type VARCHAR(16) NOT NULL,
  media_id VARCHAR(100),
  processing_job_id VARCHAR(100),
  CONSTRAINT video_job_photo_sources_job_fk FOREIGN KEY (job_id) REFERENCES video_jobs(id) ON DELETE CASCADE,
  CONSTRAINT video_job_photo_sources_media_fk FOREIGN KEY (media_id) REFERENCES media(id) ON DELETE RESTRICT,
  CONSTRAINT video_job_photo_sources_processing_fk FOREIGN KEY (processing_job_id) REFERENCES processing_jobs(id) ON DELETE RESTRICT,
  UNIQUE KEY video_job_photo_sources_uq (job_id, media_id, processing_job_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS video_job_logs (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  job_id VARCHAR(100) NOT NULL,
  level VARCHAR(16) NOT NULL,
  message VARCHAR(1000) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  CONSTRAINT video_job_logs_job_fk FOREIGN KEY (job_id) REFERENCES video_jobs(id) ON DELETE CASCADE,
  INDEX video_job_logs_job_created_idx (job_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS campaign_revisions (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  campaign_id VARCHAR(100) NOT NULL,
  revision_number INT NOT NULL,
  snapshot_json LONGTEXT NOT NULL,
  created_by VARCHAR(100),
  created_at VARCHAR(32) NOT NULL,
  CONSTRAINT campaign_revisions_campaign_fk FOREIGN KEY (campaign_id) REFERENCES marketing_campaigns(id) ON DELETE CASCADE,
  CONSTRAINT campaign_revisions_creator_fk FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE KEY campaign_revisions_campaign_version_uq (campaign_id, revision_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS creative_exports (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  campaign_id VARCHAR(100) NOT NULL,
  revision_id VARCHAR(100) NOT NULL,
  project_id VARCHAR(100) NOT NULL,
  storage_key VARCHAR(255) NOT NULL UNIQUE,
  filename VARCHAR(255) NOT NULL,
  mime_type VARCHAR(100) NOT NULL,
  size_bytes BIGINT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  width INT NOT NULL,
  height INT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  CONSTRAINT creative_exports_campaign_fk FOREIGN KEY (campaign_id) REFERENCES marketing_campaigns(id) ON DELETE RESTRICT,
  CONSTRAINT creative_exports_revision_fk FOREIGN KEY (revision_id) REFERENCES campaign_revisions(id) ON DELETE RESTRICT,
  CONSTRAINT creative_exports_project_fk FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  INDEX creative_exports_campaign_created_idx (campaign_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS asset_reviews (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  project_id VARCHAR(100) NOT NULL,
  owner_id VARCHAR(100) NOT NULL,
  asset_type VARCHAR(32) NOT NULL,
  asset_id VARCHAR(100) NOT NULL,
  version_id VARCHAR(100) NOT NULL UNIQUE,
  family_id VARCHAR(255) NOT NULL,
  version_number INT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  storage_key VARCHAR(255),
  filename VARCHAR(255) NOT NULL,
  mime_type VARCHAR(100) NOT NULL,
  size_bytes BIGINT,
  width INT,
  height INT,
  metadata_json LONGTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  reviewed_at VARCHAR(32),
  reviewed_by VARCHAR(100),
  CONSTRAINT asset_reviews_project_fk FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  CONSTRAINT asset_reviews_owner_fk FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT asset_reviews_reviewer_fk FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE KEY asset_reviews_family_version_uq (family_id, version_number),
  INDEX asset_reviews_owner_status_created_idx (owner_id, status, created_at),
  INDEX asset_reviews_project_created_idx (project_id, created_at),
  INDEX asset_reviews_family_version_idx (family_id, version_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS review_comments (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  review_id VARCHAR(100) NOT NULL,
  actor_user_id VARCHAR(100),
  body VARCHAR(2000) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  CONSTRAINT review_comments_review_fk FOREIGN KEY (review_id) REFERENCES asset_reviews(id) ON DELETE CASCADE,
  CONSTRAINT review_comments_actor_fk FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL,
  INDEX review_comments_review_created_idx (review_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS gpu_jobs (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  stage VARCHAR(16) NOT NULL,
  status VARCHAR(16) NOT NULL,
  attempt_count INT NOT NULL DEFAULT 0,
  remote_job_id VARCHAR(255),
  input_key VARCHAR(255) NOT NULL,
  mask_input_key VARCHAR(255),
  source_mime_type VARCHAR(100) NOT NULL,
  file_name VARCHAR(255) NOT NULL,
  settings_json LONGTEXT NOT NULL,
  mask_edits_json LONGTEXT NOT NULL,
  request_hash CHAR(64),
  error_message TEXT,
  model_name VARCHAR(255),
  model_version VARCHAR(255),
  analysis_key VARCHAR(255),
  analysis_mime_type VARCHAR(100),
  mask_key VARCHAR(255),
  mask_mime_type VARCHAR(100),
  processed_key VARCHAR(255),
  processed_mime_type VARCHAR(100),
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  completed_at VARCHAR(32),
  INDEX gpu_jobs_queue_idx (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS gpu_job_logs (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  job_id VARCHAR(100) NOT NULL,
  level VARCHAR(16) NOT NULL,
  message VARCHAR(1000) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  CONSTRAINT gpu_job_logs_job_fk FOREIGN KEY (job_id) REFERENCES gpu_jobs(id) ON DELETE CASCADE,
  INDEX gpu_job_logs_job_idx (job_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS video_worker_jobs (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  type VARCHAR(32) NOT NULL,
  status VARCHAR(16) NOT NULL,
  progress INT NOT NULL DEFAULT 0,
  attempt_count INT NOT NULL DEFAULT 0,
  remote_job_id VARCHAR(255),
  request_json LONGTEXT NOT NULL,
  output_key VARCHAR(255) NOT NULL,
  error_message TEXT,
  model_name VARCHAR(255),
  model_version VARCHAR(255),
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  completed_at VARCHAR(32),
  INDEX video_worker_queue_idx (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS video_worker_logs (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  job_id VARCHAR(100) NOT NULL,
  level VARCHAR(16) NOT NULL,
  message VARCHAR(1000) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  CONSTRAINT video_worker_logs_job_fk FOREIGN KEY (job_id) REFERENCES video_worker_jobs(id) ON DELETE CASCADE,
  INDEX video_worker_logs_job_idx (job_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
