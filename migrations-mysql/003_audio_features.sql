CREATE TABLE IF NOT EXISTS audio_transcriptions (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  owner_id VARCHAR(100) NOT NULL,
  project_id VARCHAR(100) NOT NULL,
  source_asset_id VARCHAR(100) NOT NULL,
  transcript_text LONGTEXT NOT NULL,
  subtitles_srt LONGTEXT NOT NULL,
  language VARCHAR(64),
  model_name VARCHAR(128) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  CONSTRAINT audio_transcriptions_owner_fk FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT audio_transcriptions_project_fk FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  CONSTRAINT audio_transcriptions_asset_fk FOREIGN KEY (source_asset_id) REFERENCES video_assets(id) ON DELETE CASCADE,
  INDEX audio_transcriptions_owner_project_created_idx (owner_id, project_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
