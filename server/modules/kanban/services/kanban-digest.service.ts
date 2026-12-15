import { kanbanDb, projectVisitsDb, projectsDb } from '@/modules/database/index.js';
import type { KanbanCardRow, KanbanColumnKey } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

/** What happened on a card since the last visit. */
type KanbanDigestKind = 'created' | 'to_test' | 'done' | 'failed' | 'merged' | 'agent_reply' | 'commented';

type KanbanDigestHighlight = {
  cardId: string;
  title: string;
  kind: KanbanDigestKind;
  /** ISO-8601 UTC time of the event. */
  at: string;
  excerpt?: string;
};

type KanbanDigestRunning = {
  cardId: string;
  title: string;
  column: KanbanColumnKey;
};

type KanbanDigest = {
  /** ISO-8601 UTC lower bound of the digest; null on a first visit (the whole board is summarised). */
  since: string | null;
  isFirstVisit: boolean;
  counts: { created: number; finished: number; toTest: number; failed: number; merged: number; running: number };
  highlights: KanbanDigestHighlight[];
  running: KanbanDigestRunning[];
};

/** The digest lists at most this many events, newest first. */
const MAX_HIGHLIGHTS = 10;
const EXCERPT_LENGTH = 160;

/** SQLite's CURRENT_TIMESTAMP text ("YYYY-MM-DD HH:MM:SS", UTC) to ISO-8601. */
function sqliteToIso(value: string): string {
  return value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
}

/** An ISO-8601 instant to SQLite's UTC text format, so it compares with stored dates as a string. */
function isoToSqlite(iso: string): string {
  return new Date(iso).toISOString().slice(0, 19).replace('T', ' ');
}

function excerptOf(body: string): string | undefined {
  const text = body.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH - 1)}…` : text;
}

/** True when `date` (SQLite format, may be null) is strictly after `since` (null = no lower bound). */
function isAfter(date: string | null, since: string | null): date is string {
  return date !== null && (since === null || date > since);
}

function requireProject(projectId: string): void {
  if (!projectsDb.getProjectById(projectId)) {
    throw new AppError('Projet introuvable.', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
  }
}

/**
 * Events are deduced from existing data: card creation, `column_changed_at`
 * (set by the repository on every column move), `merged_at`, `updated_at` for a
 * failed run, and the comment thread. No separate event log is kept.
 */
function collectHighlights(cards: KanbanCardRow[], sinceSql: string | null, comments: ReturnType<typeof kanbanDb.listProjectCommentsSince>): KanbanDigestHighlight[] {
  const events: KanbanDigestHighlight[] = [];
  const cardById = new Map(cards.map((card) => [card.id, card]));
  const settledCards = new Set<string>();
  const push = (card: KanbanCardRow, kind: KanbanDigestKind, at: string, excerpt?: string) => {
    events.push({ cardId: card.id, title: card.title, kind, at: sqliteToIso(at), ...(excerpt ? { excerpt } : {}) });
  };

  for (const card of cards) {
    if (isAfter(card.created_at, sinceSql)) push(card, 'created', card.created_at);
    // Legacy rows predate `column_changed_at`; their last update is the best date available.
    const movedAt = card.column_changed_at ?? card.updated_at;
    if ((card.column_key === 'review' || card.column_key === 'done') && isAfter(movedAt, sinceSql)) {
      push(card, card.column_key === 'review' ? 'to_test' : 'done', movedAt);
      settledCards.add(card.id);
    }
    if (card.agent_status === 'failed' && isAfter(card.updated_at, sinceSql)) {
      push(card, 'failed', card.updated_at, excerptOf(card.agent_error ?? ''));
    }
    if (card.merge_status === 'merged' && isAfter(card.merged_at ?? card.updated_at, sinceSql)) {
      push(card, 'merged', card.merged_at ?? card.updated_at);
    }
  }
  for (const comment of comments) {
    const card = cardById.get(comment.card_id);
    if (!card) continue;
    if (comment.author === 'agent') {
      // The reply that sends a card to review is already told by its to_test / done event.
      if (!settledCards.has(card.id)) push(card, 'agent_reply', comment.created_at, excerptOf(comment.body));
    } else {
      push(card, 'commented', comment.created_at, excerptOf(comment.body));
    }
  }
  return events.sort((a, b) => b.at.localeCompare(a.at));
}

// Consumed by the Kanban routes (GET digest / POST visit) for the mascot's welcome.
export const kanbanDigestService = {
  /**
   * What changed on the project's board since `sinceOverride` (ISO) or, by
   * default, the user's last visit. A first visit has no lower bound, so it
   * summarises the current state of the board.
   */
  getDigest(userId: number, projectId: string, sinceOverride?: string | null): KanbanDigest {
    requireProject(projectId);
    const lastSeen = projectVisitsDb.getLastSeenAt(userId, projectId);
    const since = sinceOverride ?? lastSeen;
    const sinceSql = since ? isoToSqlite(since) : null;

    const cards = kanbanDb.listCards(projectId);
    const highlights = collectHighlights(cards, sinceSql, kanbanDb.listProjectCommentsSince(projectId, sinceSql));
    const running = cards
      .filter((card) => card.agent_status === 'running')
      .map((card) => ({ cardId: card.id, title: card.title, column: card.column_key }));

    const countOf = (kind: KanbanDigestKind[]) => highlights.filter((event) => kind.includes(event.kind)).length;
    return {
      since: since ? new Date(since).toISOString() : null,
      isFirstVisit: lastSeen === null,
      counts: {
        created: countOf(['created']),
        finished: countOf(['to_test', 'done']),
        toTest: countOf(['to_test']),
        failed: countOf(['failed']),
        merged: countOf(['merged']),
        running: running.length,
      },
      highlights: highlights.slice(0, MAX_HIGHLIGHTS),
      running,
    };
  },

  /** Records that the user has now seen the project's home; returns the stored instant. */
  markVisited(userId: number, projectId: string): { lastSeenAt: string } {
    requireProject(projectId);
    const lastSeenAt = new Date().toISOString();
    projectVisitsDb.markSeen(userId, projectId, lastSeenAt);
    return { lastSeenAt };
  },
};
