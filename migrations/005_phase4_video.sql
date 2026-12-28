CREATE TABLE IF NOT EXISTS video_assets (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('clip', 'music', 'voiceover')),
  original_name TEXT NOT NULL CHECK (length(original_name) BETWEEN 1 AND 255),
  storage_key TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL CHECK (mime_type IN (
    'video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp',
    'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/ogg', 'audio/flac', 'audio/webm'
  )),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, sha256)
);

CREATE INDEX IF NOT EXISTS video_assets_project_kind_created_idx
  ON video_assets(project_id, kind, created_at DESC);

CREATE TABLE IF NOT EXISTS video_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  job_type TEXT NOT NULL CHECK (job_type IN ('render', 'image-to-video')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  request_json TEXT NOT NULL CHECK (json_valid(request_json)),
  error_message TEXT,
  result_storage_key TEXT UNIQUE,
  result_mime_type TEXT CHECK (result_mime_type IS NULL OR result_mime_type = 'video/mp4'),
  model_name TEXT,
  model_version TEXT,
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'approved', 'rejected')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS video_jobs_owner_created_idx ON video_jobs(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS video_jobs_project_created_idx ON video_jobs(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS video_job_assets (
  job_id TEXT NOT NULL REFERENCES video_jobs(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES video_assets(id) ON DELETE RESTRICT,
  PRIMARY KEY (job_id, asset_id)
);

CREATE TABLE IF NOT EXISTS video_job_photo_sources (
  job_id TEXT NOT NULL REFERENCES video_jobs(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('original', 'approved')),
  media_id TEXT REFERENCES media(id) ON DELETE RESTRICT,
  processing_job_id TEXT REFERENCES processing_jobs(id) ON DELETE RESTRICT,
  CHECK (
    (source_type = 'original' AND media_id IS NOT NULL AND processing_job_id IS NULL)
    OR (source_type = 'approved' AND media_id IS NULL AND processing_job_id IS NOT NULL)
  ),
  UNIQUE (job_id, media_id, processing_job_id)
);

CREATE TABLE IF NOT EXISTS video_job_logs (
  id TEXT PRIMARY KEY NOT NULL,
  job_id TEXT NOT NULL REFERENCES video_jobs(id) ON DELETE CASCADE,
  level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error')),
  message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 1000),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS video_job_logs_job_created_idx ON video_job_logs(job_id, created_at);
