CREATE TABLE IF NOT EXISTS audio_transcriptions (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  source_asset_id TEXT NOT NULL REFERENCES video_assets(id) ON DELETE CASCADE,
  transcript_text TEXT NOT NULL,
  subtitles_srt TEXT NOT NULL DEFAULT '',
  language TEXT,
  model_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS audio_transcriptions_owner_project_created_idx
  ON audio_transcriptions(owner_id, project_id, created_at DESC);
