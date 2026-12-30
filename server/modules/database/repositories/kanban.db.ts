import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';

/** The fixed columns of a project board, in display order. */
export type KanbanColumnKey = 'backlog' | 'todo' | 'in_progress' | 'ai_test' | 'review' | 'done';

/**
 * What the card knows of its agent; see the schema comment on `kanban_cards`.
 * `blocked` = its run hit the provider's usage limit: the card waits, in "to
 * do", for the board's pause to end (or for a manual resume).
 */
export type KanbanAgentStatus = 'idle' | 'queued' | 'running' | 'failed' | 'blocked';

/**
 * Who started a card's run: `manual` (the user, by hand: runs in parallel with
 * the project's other cards) or `autopilot` (the board's queue: one at a time).
 */
export type KanbanRunOrigin = 'manual' | 'autopilot';

/**
 * How the card's last merge from the board went: merged, resolving (an agent
 * is fixing the conflicts) or failed. NULL = never merged from the board.
 */
export type KanbanMergeStatus = 'merged' | 'resolving' | 'failed';

/** Who wrote a comment on a card. */
export type KanbanCommentAuthor = 'user' | 'agent' | 'system';

export type KanbanCardRow = {
  id: string;
  project_id: string;
  title: string;
  description: string;
  column_key: KanbanColumnKey;
  position: number;
  provider: string;
  model: string | null;
  effort: string | null;
  attachments: string;
  agent_status: KanbanAgentStatus;
  agent_error: string | null;
  source: string | null;
  external_id: string | null;
  external_key: string | null;
  external_url: string | null;
  external_status: string | null;
  external_updated_at: string | null;
  external_meta: string | null;
  release_id: string | null;
  work_branch: string | null;
  merge_target: string | null;
  merge_status: KanbanMergeStatus | null;
  merge_error: string | null;
  column_changed_at: string | null;
  merged_at: string | null;
  /** ISO 8601 UTC time the scheduler moves the card to "to do"; null = not scheduled. */
  scheduled_at: string | null;
  /** `todo` or `in_progress`: where the scheduler puts the card; null = `todo`. */
  scheduled_column: string | null;
  /** Who started the current (or last) run; null = never run since it was tracked (counted as the queue's). */
  started_by: KanbanRunOrigin | null;
  created_at: string;
  updated_at: string;
};

/** A project's board settings; see the schema comment on `kanban_boards`. */
export type KanbanBoardRow = {
  project_id: string;
  autopilot: number;
  paused_until: string | null;
  pause_reason: string | null;
  merge_target: string | null;
  /** Cap on the project's agents running at once; null = the default cap. */
  max_parallel_agents: number | null;
  /** Agent given to new cards that do not name one; null = Claude. */
  default_provider: string | null;
  default_model: string | null;
  updated_at: string | null;
};

/** A closed delivery, with how many cards it holds. */
export type KanbanReleaseRow = {
  id: string;
  project_id: string;
  name: string;
  created_at: string;
  card_count: number;
};

export type KanbanConnectorRow = {
  project_id: string;
  type: string;
  config: string;
  secret: string | null;
  enabled: number;
  last_sync_at: string | null;
  last_sync_error: string | null;
  last_sync_count: number | null;
  created_at: string;
  updated_at: string;
};

/** A ticket as a connector hands it to the board, already mapped to a column. */
export type KanbanExternalCardInput = {
  projectId: string;
  source: string;
  externalId: string;
  externalKey: string;
  externalUrl: string | null;
  externalStatus: string;
  externalUpdatedAt: string | null;
  externalMeta: Record<string, unknown>;
  title: string;
  description: string;
  columnKey: KanbanColumnKey;
};

export type KanbanCardSessionRow = {
  card_id: string;
  session_id: string;
  created_at: string;
  /** From the joined session row; null once the conversation was deleted. */
  session_name: string | null;
  session_provider: string | null;
  session_exists: number;
};

export type KanbanCommentRow = {
  id: string;
  card_id: string;
  author: KanbanCommentAuthor;
  body: string;
  attachments: string;
  session_id: string | null;
  delivered_at: string | null;
  created_at: string;
};

const CARD_COLUMNS =
  'id, project_id, title, description, column_key, position, provider, model, effort, attachments, agent_status, agent_error, '
  + 'source, external_id, external_key, external_url, external_status, external_updated_at, external_meta, release_id, '
  + 'work_branch, merge_target, merge_status, merge_error, column_changed_at, merged_at, scheduled_at, scheduled_column, started_by, created_at, updated_at';

const BOARD_COLUMNS = 'project_id, autopilot, paused_until, pause_reason, merge_target, max_parallel_agents, default_provider, default_model, updated_at';

const CONNECTOR_COLUMNS =
  'project_id, type, config, secret, enabled, last_sync_at, last_sync_error, last_sync_count, created_at, updated_at';

const COMMENT_COLUMNS =
  'id, card_id, author, body, attachments, session_id, delivered_at, created_at';

/** Fields a caller may change on a card; omitted fields are left as they are. */
type KanbanCardPatch = Partial<{
  title: string;
  description: string;
  columnKey: KanbanColumnKey;
  position: number;
  provider: string;
  model: string | null;
  effort: string | null;
  attachments: unknown[];
  agentStatus: KanbanAgentStatus;
  agentError: string | null;
  externalStatus: string | null;
  workBranch: string | null;
  mergeTarget: string | null;
  mergeStatus: KanbanMergeStatus | null;
  mergeError: string | null;
  scheduledAt: string | null;
  scheduledColumn: string | null;
  startedBy: KanbanRunOrigin | null;
}>;

const PATCH_COLUMN_BY_FIELD: Record<keyof KanbanCardPatch, string> = {
  title: 'title',
  description: 'description',
  columnKey: 'column_key',
  position: 'position',
  provider: 'provider',
  model: 'model',
  effort: 'effort',
  attachments: 'attachments',
  agentStatus: 'agent_status',
  agentError: 'agent_error',
  externalStatus: 'external_status',
  workBranch: 'work_branch',
  mergeTarget: 'merge_target',
  mergeStatus: 'merge_status',
  mergeError: 'merge_error',
  scheduledAt: 'scheduled_at',
  scheduledColumn: 'scheduled_column',
  startedBy: 'started_by',
};

// kanbanDb: used by the Kanban module to persist project boards, the
// conversations linked to each card and each card's comment thread.
export const kanbanDb = {
  /** The cards on the board: everything not yet closed into a delivery. */
  listCards(projectId: string): KanbanCardRow[] {
    return getConnection()
      .prepare(
        `SELECT ${CARD_COLUMNS} FROM kanban_cards
         WHERE project_id = ? AND release_id IS NULL
         ORDER BY column_key, position ASC, created_at ASC`,
      )
      .all(projectId) as KanbanCardRow[];
  },

  getCard(cardId: string): KanbanCardRow | null {
    const row = getConnection()
      .prepare(`SELECT ${CARD_COLUMNS} FROM kanban_cards WHERE id = ?`)
      .get(cardId) as KanbanCardRow | undefined;
    return row ?? null;
  },

  /** Cards in one agent state, across every project (startup recovery, queue). */
  listCardsByAgentStatus(status: KanbanAgentStatus): KanbanCardRow[] {
    return getConnection()
      .prepare(
        `SELECT ${CARD_COLUMNS} FROM kanban_cards
         WHERE agent_status = ?
         ORDER BY updated_at ASC`,
      )
      .all(status) as KanbanCardRow[];
  },

  /** Scheduled cards whose time has come (`scheduled_at <= nowIso`), oldest first, across every project. */
  listDueScheduledCards(nowIso: string): KanbanCardRow[] {
    return getConnection()
      .prepare(
        `SELECT ${CARD_COLUMNS} FROM kanban_cards
         WHERE scheduled_at IS NOT NULL AND scheduled_at <= ? AND release_id IS NULL
         ORDER BY scheduled_at ASC`,
      )
      .all(nowIso) as KanbanCardRow[];
  },

  /**
   * Clears a card's schedule only if it is still `expected`: the scheduler's
   * claim, so a card rescheduled, unscheduled or deleted in the meantime is
   * never fired, and two passes never fire the same card twice.
   */
  claimScheduledCard(cardId: string, expected: string): boolean {
    return getConnection()
      .prepare('UPDATE kanban_cards SET scheduled_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND scheduled_at = ?')
      .run(cardId, expected).changes > 0;
  },

  /** The position just past the last card of a column, so a new card lands at the bottom. */
  nextPosition(projectId: string, columnKey: KanbanColumnKey): number {
    const row = getConnection()
      .prepare('SELECT MAX(position) AS maxPosition FROM kanban_cards WHERE project_id = ? AND column_key = ? AND release_id IS NULL')
      .get(projectId, columnKey) as { maxPosition: number | null };
    return (row.maxPosition ?? 0) + 1;
  },

  createCard(input: {
    projectId: string;
    title: string;
    description: string;
    columnKey: KanbanColumnKey;
    provider: string;
    model: string | null;
    attachments: unknown[];
  }): KanbanCardRow {
    const db = getConnection();
    const id = randomUUID();
    const position = kanbanDb.nextPosition(input.projectId, input.columnKey);
    db.prepare(
      `INSERT INTO kanban_cards (id, project_id, title, description, column_key, position, provider, model, attachments)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.projectId,
      input.title,
      input.description,
      input.columnKey,
      position,
      input.provider,
      input.model,
      JSON.stringify(input.attachments),
    );
    return kanbanDb.getCard(id) as KanbanCardRow;
  },

  updateCard(cardId: string, patch: KanbanCardPatch): KanbanCardRow | null {
    const assignments: string[] = [];
    const values: unknown[] = [];
    for (const [field, value] of Object.entries(patch) as Array<[keyof KanbanCardPatch, unknown]>) {
      if (value === undefined) {
        continue;
      }
      assignments.push(`${PATCH_COLUMN_BY_FIELD[field]} = ?`);
      values.push(field === 'attachments' ? JSON.stringify(value) : value);
    }
    // Date the transitions the digest reports; every column move and merge goes through here.
    if (patch.columnKey !== undefined) {
      assignments.push("column_changed_at = CASE WHEN column_key = ? THEN column_changed_at ELSE CURRENT_TIMESTAMP END");
      values.push(patch.columnKey);
    }
    if (patch.mergeStatus === 'merged') {
      assignments.push('merged_at = CURRENT_TIMESTAMP');
    }
    if (assignments.length > 0) {
      getConnection()
        .prepare(`UPDATE kanban_cards SET ${assignments.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(...values, cardId);
    }
    return kanbanDb.getCard(cardId);
  },

  /**
   * Moves a card to `idle`/`failed` only if it is still in `expected`, so a run
   * that settles late cannot overwrite a state the user (or a newer run) set.
   */
  transitionAgentStatus(
    cardId: string,
    expected: KanbanAgentStatus,
    next: { agentStatus: KanbanAgentStatus; agentError?: string | null; columnKey?: KanbanColumnKey },
  ): boolean {
    const db = getConnection();
    const result = db
      .prepare(
        `UPDATE kanban_cards
         SET agent_status = ?, agent_error = ?,
             column_changed_at = CASE WHEN ? IS NOT NULL AND ? <> column_key THEN CURRENT_TIMESTAMP ELSE column_changed_at END,
             column_key = COALESCE(?, column_key), updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND agent_status = ?`,
      )
      .run(next.agentStatus, next.agentError ?? null, next.columnKey ?? null, next.columnKey ?? null, next.columnKey ?? null, cardId, expected);
    return result.changes > 0;
  },

  deleteCard(cardId: string): boolean {
    const db = getConnection();
    // Explicit rather than relying on ON DELETE CASCADE: foreign key
    // enforcement is a per-connection pragma.
    const remove = db.transaction((id: string) => {
      db.prepare('DELETE FROM kanban_card_comments WHERE card_id = ?').run(id);
      db.prepare('DELETE FROM kanban_card_sessions WHERE card_id = ?').run(id);
      return db.prepare('DELETE FROM kanban_cards WHERE id = ?').run(id).changes > 0;
    });
    return remove(cardId);
  },

  linkSession(cardId: string, sessionId: string): void {
    getConnection()
      .prepare('INSERT OR IGNORE INTO kanban_card_sessions (card_id, session_id) VALUES (?, ?)')
      .run(cardId, sessionId);
  },

  /** Linked conversations, oldest first, joined with whatever the sessions table still knows. */
  listCardSessions(cardId: string): KanbanCardSessionRow[] {
    return getConnection()
      .prepare(
        `SELECT ks.card_id, ks.session_id, ks.created_at,
                s.custom_name AS session_name,
                s.provider AS session_provider,
                CASE WHEN s.session_id IS NULL THEN 0 ELSE 1 END AS session_exists
         FROM kanban_card_sessions ks
         LEFT JOIN sessions s ON s.session_id = ks.session_id
         WHERE ks.card_id = ?
         ORDER BY ks.created_at ASC, ks.rowid ASC`,
      )
      .all(cardId) as KanbanCardSessionRow[];
  },

  /** Linked sessions for every card of a project in one query, for the board view. */
  listProjectCardSessions(projectId: string): KanbanCardSessionRow[] {
    return getConnection()
      .prepare(
        `SELECT ks.card_id, ks.session_id, ks.created_at,
                s.custom_name AS session_name,
                s.provider AS session_provider,
                CASE WHEN s.session_id IS NULL THEN 0 ELSE 1 END AS session_exists
         FROM kanban_card_sessions ks
         JOIN kanban_cards c ON c.id = ks.card_id
         LEFT JOIN sessions s ON s.session_id = ks.session_id
         WHERE c.project_id = ?
         ORDER BY ks.created_at ASC, ks.rowid ASC`,
      )
      .all(projectId) as KanbanCardSessionRow[];
  },

  /** Ids of every conversation linked to a card, so the sidebar can hide them by default. */
  listLinkedSessionIds(): string[] {
    const rows = getConnection()
      .prepare('SELECT DISTINCT session_id FROM kanban_card_sessions')
      .all() as Array<{ session_id: string }>;
    return rows.map((row) => row.session_id);
  },

  /** The card a conversation belongs to, if any (to show the card from the chat). */
  findCardBySession(sessionId: string): KanbanCardRow | null {
    const row = getConnection()
      .prepare(
        `SELECT ${CARD_COLUMNS.split(', ').map((column) => `c.${column}`).join(', ')}
         FROM kanban_cards c
         JOIN kanban_card_sessions ks ON ks.card_id = c.id
         WHERE ks.session_id = ?
         LIMIT 1`,
      )
      .get(sessionId) as KanbanCardRow | undefined;
    return row ?? null;
  },

  addComment(input: {
    cardId: string;
    author: KanbanCommentAuthor;
    body: string;
    attachments?: unknown[];
    sessionId?: string | null;
    delivered?: boolean;
  }): KanbanCommentRow {
    const db = getConnection();
    const id = randomUUID();
    db.prepare(
      `INSERT INTO kanban_card_comments (id, card_id, author, body, attachments, session_id, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?, ${input.delivered ? 'CURRENT_TIMESTAMP' : 'NULL'})`,
    ).run(
      id,
      input.cardId,
      input.author,
      input.body,
      JSON.stringify(input.attachments ?? []),
      input.sessionId ?? null,
    );
    db.prepare('UPDATE kanban_cards SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(input.cardId);
    return db.prepare(`SELECT ${COMMENT_COLUMNS} FROM kanban_card_comments WHERE id = ?`).get(id) as KanbanCommentRow;
  },

  listComments(cardId: string): KanbanCommentRow[] {
    return getConnection()
      .prepare(
        `SELECT ${COMMENT_COLUMNS} FROM kanban_card_comments
         WHERE card_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(cardId) as KanbanCommentRow[];
  },

  /** Non-system comments of a project's cards written after `since` (SQLite UTC format; null = all), oldest first. */
  listProjectCommentsSince(projectId: string, since: string | null): KanbanCommentRow[] {
    return getConnection()
      .prepare(
        `SELECT ${COMMENT_COLUMNS.split(', ').map((column) => `cc.${column}`).join(', ')}
         FROM kanban_card_comments cc
         JOIN kanban_cards c ON c.id = cc.card_id
         WHERE c.project_id = ? AND cc.author <> 'system' AND (? IS NULL OR cc.created_at > ?)
         ORDER BY cc.created_at ASC, cc.rowid ASC`,
      )
      .all(projectId, since, since) as KanbanCommentRow[];
  },

  /**
   * Comments of every project's cards (system ones included) written after
   * `since` (SQLite UTC format; null = all), newest first: the global activity feed.
   */
  listCommentsSince(since: string | null): KanbanCommentRow[] {
    return getConnection()
      .prepare(
        `SELECT ${COMMENT_COLUMNS} FROM kanban_card_comments
         WHERE (? IS NULL OR created_at > ?)
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(since, since) as KanbanCommentRow[];
  },

  /**
   * Conversations linked to any card after `since` (SQLite UTC format; null = all),
   * newest first. Each link is an agent run starting: the global activity feed.
   */
  listCardSessionStartsSince(since: string | null): Array<{ card_id: string; session_id: string; created_at: string }> {
    return getConnection()
      .prepare(
        `SELECT card_id, session_id, created_at FROM kanban_card_sessions
         WHERE (? IS NULL OR created_at > ?)
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(since, since) as Array<{ card_id: string; session_id: string; created_at: string }>;
  },

  /** Comment counts per card of a project, for the badges on the board. */
  countProjectComments(projectId: string): Array<{ card_id: string; count: number }> {
    return getConnection()
      .prepare(
        `SELECT cc.card_id, COUNT(*) AS count
         FROM kanban_card_comments cc
         JOIN kanban_cards c ON c.id = cc.card_id
         WHERE c.project_id = ?
         GROUP BY cc.card_id`,
      )
      .all(projectId) as Array<{ card_id: string; count: number }>;
  },

  /**
   * Claims the user comments no run has carried yet, marking them delivered in
   * the same transaction so two runs can never send the same comment twice.
   */
  claimUndeliveredUserComments(cardId: string, sessionId: string): KanbanCommentRow[] {
    const db = getConnection();
    const claim = db.transaction(() => {
      const rows = db
        .prepare(
          `SELECT ${COMMENT_COLUMNS} FROM kanban_card_comments
           WHERE card_id = ? AND author = 'user' AND delivered_at IS NULL
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(cardId) as KanbanCommentRow[];
      if (rows.length > 0) {
        db.prepare(
          `UPDATE kanban_card_comments SET delivered_at = CURRENT_TIMESTAMP, session_id = ?
           WHERE card_id = ? AND author = 'user' AND delivered_at IS NULL`,
        ).run(sessionId, cardId);
      }
      return rows;
    });
    return claim();
  },

  /** Puts claimed comments back when the run that claimed them never started. */
  releaseComments(commentIds: string[]): void {
    if (commentIds.length === 0) {
      return;
    }
    const placeholders = commentIds.map(() => '?').join(', ');
    getConnection()
      .prepare(`UPDATE kanban_card_comments SET delivered_at = NULL WHERE id IN (${placeholders})`)
      .run(...commentIds);
  },

  hasUndeliveredUserComments(cardId: string): boolean {
    const row = getConnection()
      .prepare(
        `SELECT 1 AS found FROM kanban_card_comments
         WHERE card_id = ? AND author = 'user' AND delivered_at IS NULL
         LIMIT 1`,
      )
      .get(cardId) as { found: number } | undefined;
    return Boolean(row);
  },

  findCardByExternal(projectId: string, source: string, externalId: string): KanbanCardRow | null {
    const row = getConnection()
      .prepare(`SELECT ${CARD_COLUMNS} FROM kanban_cards WHERE project_id = ? AND source = ? AND external_id = ?`)
      .get(projectId, source, externalId) as KanbanCardRow | undefined;
    return row ?? null;
  },

  /**
   * Creates or refreshes the card mirroring an external ticket.
   *
   * Content (title, description, meta) follows the tracker only when the
   * ticket changed there since the last pull, so local edits survive a sync of
   * an untouched ticket. The column follows the tracker only when the
   * tracker's status changed, and never while the agent is working on the card.
   */
  upsertExternalCard(input: KanbanExternalCardInput): { card: KanbanCardRow; outcome: 'created' | 'updated' | 'unchanged' } {
    const db = getConnection();
    const existing = kanbanDb.findCardByExternal(input.projectId, input.source, input.externalId);
    if (!existing) {
      const id = randomUUID();
      db.prepare(
        `INSERT INTO kanban_cards (id, project_id, title, description, column_key, position, source, external_id,
           external_key, external_url, external_status, external_updated_at, external_meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.projectId,
        input.title,
        input.description,
        input.columnKey,
        kanbanDb.nextPosition(input.projectId, input.columnKey),
        input.source,
        input.externalId,
        input.externalKey,
        input.externalUrl,
        input.externalStatus,
        input.externalUpdatedAt,
        JSON.stringify(input.externalMeta),
      );
      return { card: kanbanDb.getCard(id) as KanbanCardRow, outcome: 'created' };
    }

    const contentChanged = input.externalUpdatedAt !== existing.external_updated_at;
    const statusChanged = input.externalStatus !== existing.external_status;
    if (!contentChanged && !statusChanged) {
      return { card: existing, outcome: 'unchanged' };
    }
    const moveColumn = statusChanged && existing.agent_status !== 'running' && input.columnKey !== existing.column_key;
    db.prepare(
      `UPDATE kanban_cards SET
         title = CASE WHEN ? THEN ? ELSE title END,
         description = CASE WHEN ? THEN ? ELSE description END,
         external_meta = CASE WHEN ? THEN ? ELSE external_meta END,
         external_key = ?, external_url = ?, external_status = ?, external_updated_at = ?,
         column_key = CASE WHEN ? THEN ? ELSE column_key END,
         position = CASE WHEN ? THEN ? ELSE position END,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    ).run(
      contentChanged ? 1 : 0, input.title,
      contentChanged ? 1 : 0, input.description,
      contentChanged ? 1 : 0, JSON.stringify(input.externalMeta),
      input.externalKey, input.externalUrl, input.externalStatus, input.externalUpdatedAt,
      moveColumn ? 1 : 0, input.columnKey,
      moveColumn ? 1 : 0, moveColumn ? kanbanDb.nextPosition(input.projectId, input.columnKey) : 0,
      existing.id,
    );
    return { card: kanbanDb.getCard(existing.id) as KanbanCardRow, outcome: 'updated' };
  },

  /** The board's settings; a project never configured reads as autopilot off, not paused. */
  getBoard(projectId: string): KanbanBoardRow {
    const row = getConnection()
      .prepare(`SELECT ${BOARD_COLUMNS} FROM kanban_boards WHERE project_id = ?`)
      .get(projectId) as KanbanBoardRow | undefined;
    return row ?? { project_id: projectId, autopilot: 0, paused_until: null, pause_reason: null, merge_target: null, max_parallel_agents: null, default_provider: null, default_model: null, updated_at: null };
  },

  /** Boards the runner must look after on its timer: autopilot on, or paused. */
  listActiveBoards(): KanbanBoardRow[] {
    return getConnection()
      .prepare(
        `SELECT ${BOARD_COLUMNS} FROM kanban_boards
         WHERE autopilot = 1 OR paused_until IS NOT NULL`,
      )
      .all() as KanbanBoardRow[];
  },

  /** Updates board settings; omitted fields keep their value, `null` clears the pause. */
  saveBoard(
    projectId: string,
    patch: Partial<{
      autopilot: boolean;
      pausedUntil: string | null;
      pauseReason: string | null;
      mergeTarget: string | null;
      maxParallelAgents: number | null;
      defaultProvider: string | null;
      defaultModel: string | null;
    }>,
  ): KanbanBoardRow {
    const current = kanbanDb.getBoard(projectId);
    const maxParallelAgents = patch.maxParallelAgents === undefined ? current.max_parallel_agents : patch.maxParallelAgents;
    const defaultProvider = patch.defaultProvider === undefined ? current.default_provider : patch.defaultProvider;
    const defaultModel = patch.defaultModel === undefined
      ? (defaultProvider === current.default_provider ? current.default_model : null)
      : patch.defaultModel;
    const mergeTarget = patch.mergeTarget === undefined ? current.merge_target : patch.mergeTarget;
    const autopilot = patch.autopilot === undefined ? current.autopilot : (patch.autopilot ? 1 : 0);
    const pausedUntil = patch.pausedUntil === undefined ? current.paused_until : patch.pausedUntil;
    const pauseReason = patch.pauseReason === undefined ? current.pause_reason : patch.pauseReason;
    getConnection()
      .prepare(
        `INSERT INTO kanban_boards (project_id, autopilot, paused_until, pause_reason, merge_target, max_parallel_agents, default_provider, default_model)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           autopilot = excluded.autopilot,
           paused_until = excluded.paused_until,
           pause_reason = excluded.pause_reason,
           merge_target = excluded.merge_target,
           max_parallel_agents = excluded.max_parallel_agents,
           default_provider = excluded.default_provider,
           default_model = excluded.default_model,
           updated_at = CURRENT_TIMESTAMP`,
      )
      .run(projectId, autopilot, pausedUntil, pauseReason, mergeTarget, maxParallelAgents, defaultProvider, defaultModel);
    return kanbanDb.getBoard(projectId);
  },

  /**
   * Closes every done card still on the board into a new delivery, in one
   * transaction. Returns null (and creates nothing) when no card is done.
   */
  closeRelease(projectId: string, name: string): KanbanReleaseRow | null {
    const db = getConnection();
    const close = db.transaction(() => {
      const pending = db
        .prepare("SELECT COUNT(*) AS count FROM kanban_cards WHERE project_id = ? AND column_key = 'done' AND release_id IS NULL")
        .get(projectId) as { count: number };
      if (pending.count === 0) {
        return null;
      }
      const id = randomUUID();
      db.prepare('INSERT INTO kanban_releases (id, project_id, name) VALUES (?, ?, ?)').run(id, projectId, name);
      db.prepare(
        `UPDATE kanban_cards SET release_id = ?, updated_at = CURRENT_TIMESTAMP
         WHERE project_id = ? AND column_key = 'done' AND release_id IS NULL`,
      ).run(id, projectId);
      return id;
    });
    const releaseId = close();
    return releaseId ? kanbanDb.listReleases(projectId).find((release) => release.id === releaseId) ?? null : null;
  },

  /** A project's deliveries, newest first, with their card counts. */
  listReleases(projectId: string): KanbanReleaseRow[] {
    return getConnection()
      .prepare(
        `SELECT r.id, r.project_id, r.name, r.created_at, COUNT(c.id) AS card_count
         FROM kanban_releases r
         LEFT JOIN kanban_cards c ON c.release_id = r.id
         WHERE r.project_id = ?
         GROUP BY r.id
         ORDER BY r.created_at DESC, r.rowid DESC`,
      )
      .all(projectId) as KanbanReleaseRow[];
  },

  /** The cards closed into one delivery, in board order. */
  listReleaseCards(releaseId: string): KanbanCardRow[] {
    return getConnection()
      .prepare(`SELECT ${CARD_COLUMNS} FROM kanban_cards WHERE release_id = ? ORDER BY position ASC, created_at ASC`)
      .all(releaseId) as KanbanCardRow[];
  },

  getConnector(projectId: string): KanbanConnectorRow | null {
    const row = getConnection()
      .prepare(`SELECT ${CONNECTOR_COLUMNS} FROM kanban_connectors WHERE project_id = ?`)
      .get(projectId) as KanbanConnectorRow | undefined;
    return row ?? null;
  },

  listEnabledConnectors(): KanbanConnectorRow[] {
    return getConnection()
      .prepare(`SELECT ${CONNECTOR_COLUMNS} FROM kanban_connectors WHERE enabled = 1`)
      .all() as KanbanConnectorRow[];
  },

  /** Saves a connector. A `secret` of undefined keeps the stored one (the client never sees it). */
  saveConnector(input: { projectId: string; type: string; config: unknown; secret?: string; enabled: boolean }): KanbanConnectorRow {
    const db = getConnection();
    db.prepare(
      `INSERT INTO kanban_connectors (project_id, type, config, secret, enabled)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         type = excluded.type,
         config = excluded.config,
         secret = COALESCE(?, kanban_connectors.secret),
         enabled = excluded.enabled,
         updated_at = CURRENT_TIMESTAMP`,
    ).run(
      input.projectId,
      input.type,
      JSON.stringify(input.config ?? {}),
      input.secret ?? null,
      input.enabled ? 1 : 0,
      input.secret ?? null,
    );
    return kanbanDb.getConnector(input.projectId) as KanbanConnectorRow;
  },

  deleteConnector(projectId: string): boolean {
    return getConnection().prepare('DELETE FROM kanban_connectors WHERE project_id = ?').run(projectId).changes > 0;
  },

  recordConnectorSync(projectId: string, result: { error: string | null; count: number | null }): void {
    getConnection()
      .prepare(
        `UPDATE kanban_connectors
         SET last_sync_at = CURRENT_TIMESTAMP, last_sync_error = ?, last_sync_count = COALESCE(?, last_sync_count)
         WHERE project_id = ?`,
      )
      .run(result.error, result.count, projectId);
  },
};
