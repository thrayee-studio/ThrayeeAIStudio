import { ZipArchive } from "archiver";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuthUser, AssetReviewItem, ProjectActivity, WorkflowFailure } from "./types.js";
import type { StorageAdapter } from "./storage.js";
import type { DatabaseClient } from "./database-client.js";
import { logActivity } from "./activity.js";
import {
  currentAssetReview,
  projectReviewWorkflowStatus,
  setProjectWorkflowStatus,
} from "./review-store.js";

interface WorkflowOptions {
  database: DatabaseClient;
  storage: StorageAdapter;
  requireAuth: RequestHandler;
  currentUser: (response: Response) => AuthUser;
}

class WorkflowError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "WorkflowError";
  }
}

const reviewSelect = `
  SELECT r.id, r.project_id AS projectId, p.name AS projectName,
    r.asset_type AS assetType, r.asset_id AS assetId, r.version_id AS versionId,
    r.family_id AS familyId, r.version_number AS versionNumber, r.status,
    r.filename, r.mime_type AS mimeType, r.size_bytes AS sizeBytes,
    r.width, r.height, r.metadata_json AS metadataJson,
    r.created_at AS createdAt, r.reviewed_at AS reviewedAt,
    r.storage_key AS storageKey,
    CASE WHEN r.version_number = (
      SELECT MAX(latest.version_number) FROM asset_reviews latest WHERE latest.family_id = r.family_id
    ) AND (
      r.asset_type != 'creative' OR EXISTS (
        SELECT 1 FROM creative_exports e
        JOIN marketing_campaigns c ON c.id = e.campaign_id
        WHERE e.id = r.version_id AND c.current_revision_id = e.revision_id
      )
    ) THEN 1 ELSE 0 END AS isCurrent
  FROM asset_reviews r
  JOIN projects p ON p.id = r.project_id
`;

export function createWorkflowRouter({ database, storage, requireAuth, currentUser }: WorkflowOptions) {
  const router = express.Router();
  router.use(requireAuth);

  const ownerReview = async (id: string, ownerId: string): Promise<Record<string, unknown>> => {
    const row = await database.prepare(`${reviewSelect} WHERE r.id = ? AND r.owner_id = ?`)
      .get(id, ownerId) as Record<string, unknown> | undefined;
    if (!row) throw new WorkflowError(404, "Reviewable asset not found.");
    return row;
  };

  const mapReview = async (row: Record<string, unknown>): Promise<AssetReviewItem> => {
    const reviewId = String(row.id);
    const comments = await database.prepare(`
      SELECT c.id, c.body, c.created_at AS createdAt, COALESCE(u.display_name, 'Studio user') AS actorName
      FROM review_comments c LEFT JOIN users u ON u.id = c.actor_user_id
      WHERE c.review_id = ? ORDER BY c.created_at, c.id
    `).all(reviewId) as Array<Record<string, unknown>>;
    return {
      id: reviewId,
      projectId: String(row.projectId),
      projectName: String(row.projectName),
      assetType: row.assetType as AssetReviewItem["assetType"],
      assetId: String(row.assetId),
      versionId: String(row.versionId),
      familyId: String(row.familyId),
      versionNumber: Number(row.versionNumber),
      status: row.status as AssetReviewItem["status"],
      filename: String(row.filename),
      mimeType: String(row.mimeType),
      sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
      width: row.width === null ? null : Number(row.width),
      height: row.height === null ? null : Number(row.height),
      metadata: JSON.parse(String(row.metadataJson)) as Record<string, unknown>,
      createdAt: String(row.createdAt),
      reviewedAt: row.reviewedAt ? String(row.reviewedAt) : null,
      isCurrent: Number(row.isCurrent) === 1,
      previewUrl: `/api/workflow/reviews/${encodeURIComponent(reviewId)}/preview`,
      downloadUrl: `/api/workflow/reviews/${encodeURIComponent(reviewId)}/download`,
      comments: comments.map((comment) => ({
        id: String(comment.id),
        body: String(comment.body),
        actorName: String(comment.actorName),
        createdAt: String(comment.createdAt),
      })),
    };
  };

  router.get("/approvals", async (_request, response) => {
    const user = currentUser(response);
    const rows = await database.prepare(`${reviewSelect}
      WHERE r.owner_id = ? ORDER BY
        CASE r.status WHEN 'pending' THEN 0 WHEN 'changes_requested' THEN 1 WHEN 'approved' THEN 2 ELSE 3 END,
        r.created_at DESC LIMIT 500`).all(user.id) as Array<Record<string, unknown>>;
    const counts = await database.prepare(`
      SELECT
        SUM(CASE WHEN status = 'pending' AND is_current = 1 THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'approved' AND is_current = 1 THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN status = 'rejected' AND is_current = 1 THEN 1 ELSE 0 END) AS rejected,
        SUM(CASE WHEN status = 'changes_requested' AND is_current = 1 THEN 1 ELSE 0 END) AS changesRequested
      FROM (
        SELECT r.status,
          CASE WHEN r.version_number = (
            SELECT MAX(latest.version_number) FROM asset_reviews latest WHERE latest.family_id = r.family_id
          ) AND (
            r.asset_type != 'creative' OR EXISTS (
              SELECT 1 FROM creative_exports e
              JOIN marketing_campaigns c ON c.id = e.campaign_id
              WHERE e.id = r.version_id AND c.current_revision_id = e.revision_id
            )
          ) THEN 1 ELSE 0 END AS is_current
        FROM asset_reviews r WHERE r.owner_id = ?
      )
    `).get(user.id) as {
      pending: number | null;
      approved: number | null;
      rejected: number | null;
      changesRequested: number | null;
    };
    const failures = await database.prepare(`
      SELECT j.id, j.project_id AS projectId, p.name AS projectName, 'photo' AS assetType,
        COALESCE(j.error_message, 'Photo processing failed.') AS errorMessage, j.updated_at AS createdAt
      FROM processing_jobs j JOIN projects p ON p.id = j.project_id
      WHERE p.owner_id = ? AND j.status = 'failed'
      UNION ALL
      SELECT j.id, j.project_id AS projectId, p.name AS projectName, 'video' AS assetType,
        COALESCE(j.error_message, 'Video processing failed.') AS errorMessage, j.updated_at AS createdAt
      FROM video_jobs j JOIN projects p ON p.id = j.project_id
      WHERE j.owner_id = ? AND j.status = 'failed'
      ORDER BY createdAt DESC LIMIT 100
    `).all(user.id, user.id) as WorkflowFailure[];
    response.json({
      items: await Promise.all(rows.map(mapReview)),
      counts: {
        pending: Number(counts.pending ?? 0),
        approved: Number(counts.approved ?? 0),
        rejected: Number(counts.rejected ?? 0),
        changesRequested: Number(counts.changesRequested ?? 0),
        failures: failures.length,
      },
      failures,
    });
  });

  router.get("/reviews/:reviewId/history", async (request, response) => {
    const user = currentUser(response);
    const selected = await ownerReview(routeParam(request, "reviewId"), user.id);
    const rows = await database.prepare(`${reviewSelect}
      WHERE r.owner_id = ? AND r.family_id = ? ORDER BY r.version_number DESC`)
      .all(user.id, selected.familyId) as Array<Record<string, unknown>>;
    response.json(await Promise.all(rows.map(mapReview)));
  });

  router.post("/reviews/:reviewId/comments", async (request, response) => {
    const user = currentUser(response);
    const review = await ownerReview(routeParam(request, "reviewId"), user.id);
    const parsed = z.object({ body: z.string().trim().min(1).max(2000) }).strict().safeParse(request.body);
    if (!parsed.success) throw new WorkflowError(400, "A comment between 1 and 2000 characters is required.");
    const id = randomUUID();
    const now = new Date().toISOString();
    await database.prepare(`
      INSERT INTO review_comments (id, review_id, actor_user_id, body, created_at) VALUES (?, ?, ?, ?, ?)
    `).run(id, review.id, user.id, parsed.data.body, now);
    await logActivity(database, user.id, "asset-review.comment_added", "asset-review", String(review.id), {
      projectId: String(review.projectId),
      versionId: String(review.versionId),
    });
    response.status(201).json({ id, body: parsed.data.body, actorName: user.displayName, createdAt: now });
  });

  router.patch("/reviews/:reviewId", async (request, response) => {
    const user = currentUser(response);
    const review = await ownerReview(routeParam(request, "reviewId"), user.id);
    const parsed = z.object({
      status: z.enum(["approved", "rejected", "changes_requested"]),
      comment: z.string().trim().max(2000).optional(),
    }).strict().safeParse(request.body);
    if (!parsed.success || (parsed.data.status === "changes_requested" && !parsed.data.comment)) {
      throw new WorkflowError(400, "Requesting changes requires a review comment.");
    }
    if (!await currentAssetReview(database, String(review.id)) || Number(review.isCurrent) !== 1) {
      throw new WorkflowError(409, "Only the current asset version can receive an approval decision.");
    }
    const now = new Date().toISOString();
    await database.transaction(async () => {
      await database.prepare(`
        UPDATE asset_reviews SET status = ?, reviewed_at = ?, reviewed_by = ?, updated_at = ? WHERE id = ?
      `).run(parsed.data.status, now, user.id, now, review.id);
      if (parsed.data.comment) {
        await database.prepare(`
          INSERT INTO review_comments (id, review_id, actor_user_id, body, created_at) VALUES (?, ?, ?, ?, ?)
        `).run(randomUUID(), review.id, user.id, parsed.data.comment, now);
        await logActivity(database, user.id, "asset-review.comment_added", "asset-review", String(review.id), {
          projectId: String(review.projectId),
          versionId: String(review.versionId),
          decisionStatus: parsed.data.status,
        });
      }
      if (review.assetType === "photo-processed") {
        await database.prepare(`
          UPDATE processing_jobs SET approval_status = ?, approved_at = ?, updated_at = ? WHERE id = ?
        `).run(parsed.data.status === "changes_requested" ? "pending" : parsed.data.status, now, now, review.versionId);
      } else if (review.assetType === "video") {
        await database.prepare(`
          UPDATE video_jobs SET review_status = ?, updated_at = ? WHERE id = ?
        `).run(parsed.data.status === "changes_requested" ? "pending" : parsed.data.status, now, review.versionId);
      }
      await logActivity(database, user.id, `asset-review.${parsed.data.status}`, "asset-review", String(review.id), {
        projectId: String(review.projectId),
        assetType: String(review.assetType),
        versionId: String(review.versionId),
      });
      if (parsed.data.status !== "approved") {
        await setProjectWorkflowStatus(database, String(review.projectId), "changes-requested");
      } else {
        await setProjectWorkflowStatus(
          database,
          String(review.projectId),
          await projectReviewWorkflowStatus(database, String(review.projectId)),
        );
      }
    })();
    response.json(await mapReview(await ownerReview(String(review.id), user.id)));
  });

  router.get("/reviews/:reviewId/preview",  async(request, response, next) => {
    const user = currentUser(response);
    const review = await ownerReview(routeParam(request, "reviewId"), user.id);
    if (!review.storageKey) {
      next(new WorkflowError(404, "This review version has no downloadable file."));
      return;
    }
    response.set({
      "Content-Type": String(review.mimeType),
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    const stream = storage.openReadStream(String(review.storageKey));
    stream.on("error", next);
    stream.pipe(response);
  });

  router.get("/reviews/:reviewId/download", async (request, response, next) => {
    const user = currentUser(response);
    const review = await ownerReview(routeParam(request, "reviewId"), user.id);
    if (review.status !== "approved" || Number(review.isCurrent) !== 1
      || !await currentAssetReview(database, String(review.id))) {
      next(new WorkflowError(409, "Only currently approved asset versions can be downloaded."));
      return;
    }
    if (!review.storageKey) {
      next(new WorkflowError(404, "This review version has no downloadable file."));
      return;
    }
    response.set({
      "Content-Type": String(review.mimeType),
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(safeFilename(String(review.filename)))}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    response.once("finish", async () => {
      await setProjectWorkflowStatus(database, String(review.projectId), "exported");
      await logActivity(database, user.id, "asset.exported", "asset-review", String(review.id), {
        projectId: String(review.projectId),
        assetType: String(review.assetType),
        versionId: String(review.versionId),
      });
    });
    const stream = storage.openReadStream(String(review.storageKey));
    stream.on("error", next);
    stream.pipe(response);
  });

  router.get("/projects/:projectId/activity", async (request, response) => {
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    const project = await database.prepare("SELECT 1 FROM projects WHERE id = ? AND owner_id = ?")
      .get(projectId, user.id);
    if (!project) throw new WorkflowError(404, "Project not found.");
    const rows = await database.prepare(`
      SELECT a.id, a.event_type AS eventType, a.target_type AS targetType,
        a.target_id AS targetId, a.details_json AS detailsJson, a.created_at AS createdAt,
        COALESCE(u.display_name, 'Studio user') AS actorName
      FROM activity_logs a LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE (a.target_type = 'project' AND a.target_id = ?)
        OR (JSON_UNQUOTE(JSON_EXTRACT(a.details_json, '$.projectId')) = ?)
      ORDER BY a.created_at DESC LIMIT 100
    `).all(projectId, projectId) as Array<Record<string, unknown>>;
    response.json(rows.map((row): ProjectActivity => ({
      id: String(row.id),
      eventType: String(row.eventType),
      targetType: String(row.targetType),
      targetId: row.targetId ? String(row.targetId) : null,
      actorName: String(row.actorName),
      details: JSON.parse(String(row.detailsJson)) as Record<string, unknown>,
      createdAt: String(row.createdAt),
    })));
  });

  router.get("/projects/:projectId/package", async (request, response) => {
    await exportPackage(request, response, undefined, false);
  });
  router.post("/projects/:projectId/package", async (request, response) => {
    const parsed = z.object({
      reviewIds: z.array(z.string().uuid()).min(1).max(500).optional(),
    }).strict().safeParse(request.body);
    if (!parsed.success) throw new WorkflowError(400, "Select one or more review assets to export.");
    await exportPackage(request, response, parsed.data.reviewIds, true);
  });

  async function exportPackage(
    request: Request,
    response: Response,
    selectedIds: string[] | undefined,
    recordExport: boolean,
  ): Promise<void> {
    const user = currentUser(response);
    const projectId = routeParam(request, "projectId");
    const project = await database.prepare(`
      SELECT id, name FROM projects WHERE id = ? AND owner_id = ?
    `).get(projectId, user.id) as { id: string; name: string } | undefined;
    if (!project) throw new WorkflowError(404, "Project not found.");
    const rows = await database.prepare(`${reviewSelect}
      WHERE r.project_id = ? AND r.owner_id = ? AND r.status = 'approved'
        AND r.storage_key IS NOT NULL AND isCurrent = 1
      ORDER BY r.asset_type, r.created_at, r.version_number`)
      .all(projectId, user.id) as Array<Record<string, unknown>>;
    const selected = selectedIds
      ? rows.filter((row) => selectedIds.includes(String(row.id)))
      : rows;
    if (selectedIds && selected.length !== new Set(selectedIds).size) {
      throw new WorkflowError(409, "Every selected asset must be a current approved version in this project.");
    }
    if (!selected.length) throw new WorkflowError(409, "There are no current approved assets to export.");

    const brand = await database.prepare(`
      SELECT logo_storage_key AS storageKey, logo_mime_type AS mimeType
      FROM brand_settings WHERE owner_id = ?
    `).get(user.id) as { storageKey: string | null; mimeType: string | null } | undefined;
    const archive = new ZipArchive({ zlib: { level: 6 } });
    const baseName = slugify(project.name) || "landscape-project";
    response.status(200).set({
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="thrayee-${baseName}-marketing-package.zip"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    archive.on("error", (error: Error) => {
      console.error("Marketing package ZIP failed:", error);
      response.destroy(error);
    });
    archive.pipe(response);
    const usedNames = new Set<string>();
    const files: Array<Record<string, unknown>> = [];
    const originalPhotos = new Map<string, Record<string, unknown>>();
    const processedPhotos: Array<Record<string, unknown>> = [];
    for (const row of selected) {
      const type = String(row.assetType);
      const folder = type === "photo-original" ? "approved/original-photos"
        : type === "photo-processed" ? "approved/enhanced-photos"
          : type === "creative" ? "approved/creatives" : "approved/videos";
      const filename = uniqueFilename(`${folder}/${safeFilename(String(row.filename))}`, usedNames);
      const stream = storage.openReadStream(String(row.storageKey));
      archive.append(stream, { name: filename });
      if (type === "photo-original") originalPhotos.set(String(row.assetId), row);
      if (type === "photo-processed") processedPhotos.push(row);
      const record = {
        reviewId: String(row.id),
        assetType: type,
        versionId: String(row.versionId),
        versionNumber: Number(row.versionNumber),
        filename,
        mimeType: String(row.mimeType),
        sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
        metadata: JSON.parse(String(row.metadataJson)) as Record<string, unknown>,
      };
      files.push(record);
      if (type === "creative") {
        const snapshot = record.metadata.campaignSnapshot;
        if (typeof snapshot === "object" && snapshot !== null) {
          const copy = snapshot as Record<string, unknown>;
          const copyLines = [
            `Campaign: ${String(copy.name ?? "")}`,
            `Platform: ${String(copy.platform ?? "")}`,
            `Format: ${String(copy.format ?? "")}`,
            "",
            `Caption:\n${String(copy.caption ?? "")}`,
            "",
            `Hashtags:\n${String(copy.hashtags ?? "")}`,
            "",
            `YouTube title:\n${String(copy.youtubeTitle ?? "")}`,
            "",
            `YouTube description:\n${String(copy.youtubeDescription ?? "")}`,
            "",
            `YouTube hashtags:\n${String(copy.youtubeHashtags ?? "")}`,
            "",
            `Call to action:\n${String(copy.cta ?? "")}`,
          ];
          archive.append(copyLines.join("\n"), {
            name: uniqueFilename(`approved/campaign-copy/${slugify(String(copy.name ?? "campaign"))}.txt`, usedNames),
          });
        }
      }
    }
    for (const processed of processedPhotos) {
      const original = originalPhotos.get(String(processed.assetId));
      if (!original) continue;
      const originalName = String(original.filename);
      const extension = fileExtension(originalName) || "img";
      const base = slugify(originalName.replace(/\.[^.]+$/, "")) || "landscape-photo";
      const beforePath = uniqueFilename(`approved/before-after/${base}-before.${extension}`, usedNames);
      const afterPath = uniqueFilename(`approved/before-after/${base}-after.${fileExtension(String(processed.filename)) || "img"}`, usedNames);
      archive.append(storage.openReadStream(String(original.storageKey)), { name: beforePath });
      archive.append(storage.openReadStream(String(processed.storageKey)), { name: afterPath });
      files.push({
        assetType: "before-after-source",
        relatedMediaId: String(processed.assetId),
        before: beforePath,
        after: afterPath,
        originalReviewId: String(original.id),
        processedReviewId: String(processed.id),
      });
    }
    if (!selectedIds && brand?.storageKey && brand.mimeType) {
      const ext = brand.mimeType === "image/png" ? "png" : brand.mimeType === "image/webp" ? "webp" : "jpg";
      archive.append(storage.openReadStream(brand.storageKey), { name: `brand-assets/thrayee-studio-logo.${ext}` });
    }
    const metadata = {
      brand: "Thrayee Studio",
      project: { id: project.id, name: project.name },
      exportedAt: new Date().toISOString(),
      containsOnly: "Current, approved asset versions",
      publication: "Not published. Human confirmation and a configured publishing provider are required.",
      files,
    };
    archive.append(JSON.stringify(metadata, null, 2), { name: "export-metadata.json" });
    if (recordExport) {
      response.once("finish", async () => {
        await setProjectWorkflowStatus(database, project.id, "exported");
        await logActivity(database, user.id, "marketing-package.exported", "project", project.id, {
          selectedAssetCount: selected.length,
          reviewIds: selected.map((row) => String(row.id)),
        });
      });
    }
    archive.finalize().catch((error: unknown) => {
      console.error("Marketing package finalization failed:", error);
      response.destroy(error instanceof Error ? error : new Error("Marketing package export failed."));
    });
  }

  router.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (response.headersSent) return;
    if (error instanceof WorkflowError) {
      response.status(error.status).json({ error: error.message });
      return;
    }
    next(error);
  });
  return router;
}

function routeParam(request: Request, name: string): string {
  const value = request.params[name];
  return typeof value === "string" ? value : "";
}

function safeFilename(filename: string): string {
  return Array.from(filename, (character) => {
    const code = character.charCodeAt(0);
    return character === "\\" || character === "/" || code < 32 || code === 127 ? "-" : character;
  }).join("").replace(/^\.+/, "").slice(0, 180) || "asset";
}

function uniqueFilename(filename: string, used: Set<string>): string {
  const safe = filename.split("/").map(safeFilename).join("/");
  if (!used.has(safe)) {
    used.add(safe);
    return safe;
  }
  const separator = safe.lastIndexOf("/");
  const folder = separator >= 0 ? safe.slice(0, separator + 1) : "";
  const basename = safe.slice(separator + 1);
  const dot = basename.lastIndexOf(".");
  const stem = dot > 0 ? basename.slice(0, dot) : basename;
  const extension = dot > 0 ? basename.slice(dot) : "";
  let index = 2;
  let candidate = `${folder}${stem}-${index}${extension}`;
  while (used.has(candidate)) {
    index += 1;
    candidate = `${folder}${stem}-${index}${extension}`;
  }
  used.add(candidate);
  return candidate;
}

function slugify(value: string): string {
  return value.normalize("NFKD").replace(/[^\w -]/g, "").trim().replace(/\s+/g, "-").toLowerCase().slice(0, 80);
}

function fileExtension(filename: string): string {
  const index = filename.lastIndexOf(".");
  return index > 0 ? filename.slice(index + 1).replace(/[^a-z0-9]/gi, "").toLowerCase() : "";
}
