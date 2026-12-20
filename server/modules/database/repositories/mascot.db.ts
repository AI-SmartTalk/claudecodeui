import { getConnection } from '@/modules/database/connection.js';

/** One mascot conversation: a user's session for a project, or for one card of it. */
export type MascotSessionRow = {
  user_id: number;
  project_id: string;
  card_id: string | null;
  session_id: string;
  provider: string;
  created_at: string;
};

/**
 * SQL predicate excluding mascot conversations; `alias` is the sessions table
 * name in the query it is appended to. Shared by every session list reader.
 */
export function notMascotSessionSql(alias = 'sessions'): string {
  return `NOT EXISTS (SELECT 1 FROM mascot_sessions WHERE mascot_sessions.session_id = ${alias}.session_id)`;
}

// Consumed by the Mascot module (find/create the conversation of a project or card)
// and by the providers module (isMascot flag on session details).
export const mascotDb = {
  find(userId: number, projectId: string, cardId: string | null, provider = 'claude'): MascotSessionRow | null {
    const row = getConnection()
      .prepare('SELECT user_id, project_id, card_id, session_id, provider, created_at FROM mascot_sessions WHERE user_id = ? AND project_id = ? AND card_key = ? AND provider = ?')
      .get(userId, projectId, cardId ?? '', provider) as MascotSessionRow | undefined;
    return row ?? null;
  },

  /** Records the conversation; a concurrent insert for the same scope leaves the first one in place. */
  insert(input: { userId: number; projectId: string; cardId: string | null; sessionId: string; provider: string }): void {
    getConnection()
      .prepare('INSERT OR IGNORE INTO mascot_sessions (user_id, project_id, card_id, card_key, session_id, provider) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.userId, input.projectId, input.cardId, input.cardId ?? '', input.sessionId, input.provider);
  },

  /** The mascot scope a session belongs to, or null for an ordinary conversation. */
  findBySessionId(sessionId: string): MascotSessionRow | null {
    const row = getConnection()
      .prepare('SELECT user_id, project_id, card_id, session_id, provider, created_at FROM mascot_sessions WHERE session_id = ?')
      .get(sessionId) as MascotSessionRow | undefined;
    return row ?? null;
  },

  /** Forgets a mascot conversation (its session row was deleted), so the next call creates a fresh one. */
  deleteBySessionId(sessionId: string): void {
    getConnection().prepare('DELETE FROM mascot_sessions WHERE session_id = ?').run(sessionId);
  },
};
