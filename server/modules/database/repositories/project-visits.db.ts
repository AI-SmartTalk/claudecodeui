import { getConnection } from '@/modules/database/connection.js';

// Consumed by the Kanban module (digest "since your last visit") to read and
// record when a user last saw a project's home.
export const projectVisitsDb = {
  /** ISO-8601 UTC time of the user's last visit to the project, or null if never. */
  getLastSeenAt(userId: number, projectId: string): string | null {
    const row = getConnection()
      .prepare('SELECT last_seen_at FROM project_visits WHERE user_id = ? AND project_id = ?')
      .get(userId, projectId) as { last_seen_at: string } | undefined;
    return row?.last_seen_at ?? null;
  },

  /** Records the visit at `seenAt` (ISO-8601 UTC), replacing the previous one. */
  markSeen(userId: number, projectId: string, seenAt: string): void {
    getConnection()
      .prepare(
        `INSERT INTO project_visits (user_id, project_id, last_seen_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id, project_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
      )
      .run(userId, projectId, seenAt);
  },
};
