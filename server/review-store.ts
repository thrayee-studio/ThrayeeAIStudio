import { randomUUID } from "node:crypto";
import type { DatabaseClient } from "./database-client.js";
import type { AssetReviewType } from "./types.js";

export interface NewAssetReview {
  projectId: string;
  ownerId: string;
  assetType: AssetReviewType;
  assetId: string;
  versionId: string;
  familyId: string;
  storageKey: string | null;
  filename: string;
  mimeType: string;
  sizeBytes?: number | null;
  width?: number | null;
  height?: number | null;
  metadata?: Record<string, unknown>;
  createdAt?: string;
}

export async function createAssetReview(database: DatabaseClient, input: NewAssetReview): Promise<string> {
  const version = await database.prepare(`
    SELECT COALESCE(MAX(version_number), 0) + 1 AS nextVersion
    FROM asset_reviews WHERE family_id = ?
  `).get(input.familyId) as { nextVersion: number };
  const id = randomUUID();
  const now = input.createdAt ?? new Date().toISOString();
  await database.prepare(`
    INSERT INTO asset_reviews (
      id, project_id, owner_id, asset_type, asset_id, version_id, family_id,
      version_number, storage_key, filename, mime_type, size_bytes, width, height,
      metadata_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, input.projectId, input.ownerId, input.assetType, input.assetId, input.versionId,
    input.familyId, version.nextVersion, input.storageKey, input.filename, input.mimeType,
    input.sizeBytes ?? null, input.width ?? null, input.height ?? null,
    JSON.stringify(input.metadata ?? {}), now, now,
  );
  return id;
}

export async function setProjectWorkflowStatus(
  database: DatabaseClient,
  projectId: string,
  status: "draft" | "uploaded" | "processing" | "ready-for-review" | "changes-requested" | "approved" | "exported",
): Promise<void> {
  await database.prepare(`
    UPDATE projects SET workflow_status = ?, updated_at = ?
    WHERE id = ? AND workflow_status != 'published'
  `).run(status, new Date().toISOString(), projectId);
}

export async function currentAssetReview(database: DatabaseClient, reviewId: string): Promise<boolean> {
  const row = await database.prepare(`
    SELECT 1 FROM asset_reviews current
    WHERE current.id = ? AND current.version_number = (
      SELECT MAX(latest.version_number) FROM asset_reviews latest
      WHERE latest.family_id = current.family_id
    )
  `).get(reviewId);
  return Boolean(row);
}

export async function projectReviewWorkflowStatus(
  database: DatabaseClient,
  projectId: string,
): Promise<"ready-for-review" | "changes-requested" | "approved"> {
  const counts = await database.prepare(`
    SELECT
      SUM(CASE WHEN r.status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
      SUM(CASE WHEN r.status IN ('pending', 'changes_requested') THEN 1 ELSE 0 END) AS pending
    FROM asset_reviews r
    WHERE r.project_id = ? AND r.version_number = (
      SELECT MAX(latest.version_number) FROM asset_reviews latest WHERE latest.family_id = r.family_id
    )
      AND (r.asset_type != 'creative' OR EXISTS (
        SELECT 1 FROM creative_exports e JOIN marketing_campaigns c ON c.id = e.campaign_id
        WHERE e.id = r.version_id AND c.current_revision_id = e.revision_id
      ))
  `).get(projectId) as { rejected: number | null; pending: number | null };
  if (Number(counts.rejected ?? 0) > 0) return "changes-requested";
  if (Number(counts.pending ?? 0) > 0) return "ready-for-review";
  return "approved";
}
