import { randomUUID } from "node:crypto";
import type { DatabaseClient } from "./database-client.js";

export async function logActivity(
  database: DatabaseClient,
  actorUserId: string | null,
  eventType: string,
  targetType: string,
  targetId: string | null,
  details: Record<string, unknown> = {},
): Promise<void> {
  return await database.prepare(`
    INSERT INTO activity_logs (id, actor_user_id, event_type, target_type, target_id, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(randomUUID(), actorUserId, eventType, targetType, targetId, JSON.stringify(details), new Date().toISOString())
    .then(() => undefined);
}
