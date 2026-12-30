const USER_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_login DATETIME,
    is_active BOOLEAN DEFAULT 1,
    git_name TEXT,
    git_email TEXT,
    has_completed_onboarding BOOLEAN DEFAULT 0
);
`;

export const API_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    key_name TEXT NOT NULL,
    api_key TEXT UNIQUE NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_used DATETIME,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_CREDENTIALS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    credential_name TEXT NOT NULL,
    credential_type TEXT NOT NULL, -- 'github_token', 'gitlab_token', 'bitbucket_token', etc.
    credential_value TEXT NOT NULL,
    description TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_notification_preferences (
    user_id INTEGER PRIMARY KEY,
    preferences_json TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const VAPID_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vapid_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

export const PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    keys_p256dh TEXT NOT NULL,
    keys_auth TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS notification_channel_endpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    channel TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,
    label TEXT,
    metadata_json TEXT,
    enabled BOOLEAN DEFAULT 1,
    last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, channel, endpoint_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const PROJECTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
    project_id TEXT PRIMARY KEY NOT NULL,
    project_path TEXT NOT NULL UNIQUE,
    custom_project_name TEXT DEFAULT NULL,
    isStarred BOOLEAN DEFAULT 0,
    isArchived BOOLEAN DEFAULT 0
);
`;

export const SCHEDULED_MESSAGES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_messages (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    -- Composer preferences (model, effort, permission mode, attachments) as
    -- they were when the message was scheduled, so it runs the way the user
    -- set it up rather than however the session is configured hours later.
    options TEXT NOT NULL DEFAULT '{}',
    -- UTC. The client sends an absolute instant so the schedule does not move
    -- when the user changes time zone between scheduling and firing.
    scheduled_for DATETIME NOT NULL,
    -- pending | sent | failed | cancelled
    status TEXT NOT NULL DEFAULT 'pending',
    -- Why a failed one failed, shown next to it in the composer.
    failure_reason TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);
`;

export const SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'claude',
    -- The session id used by the provider CLI/SDK on disk (JSONL file name,
    -- store.db folder, sqlite row id, ...). \`session_id\` is the stable
    -- app-facing id that the frontend uses for the whole session lifetime;
    -- \`provider_session_id\` is filled in once the provider announces its own
    -- id mid-run, or equals \`session_id\` for sessions discovered on disk.
    provider_session_id TEXT,
    custom_name TEXT,
    project_path TEXT,
    jsonl_path TEXT,
    -- Model and reasoning effort this session runs with. Written when the user
    -- changes either selection and on every send, so reopening a session
    -- restores its exact runtime configuration instead of provider defaults.
    model TEXT,
    effort TEXT,
    -- The app session this one was branched from, NULL for sessions created
    -- normally. Informational only: a fork is a fully independent provider
    -- session, and deleting the source does not affect it.
    forked_from_session_id TEXT,
    isArchived BOOLEAN DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id),
    FOREIGN KEY (project_path) REFERENCES projects(project_path)
    ON DELETE SET NULL
    ON UPDATE CASCADE
);
`;

export const LAST_SCANNED_AT_SQL = `
CREATE TABLE IF NOT EXISTS scan_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_scanned_at TIMESTAMP NULL
);
`;

export const APP_CONFIG_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * Persistent custom-model library used by the Providers module.
 *
 * Only user-created models are stored here. Predefined models remain source-
 * controlled in each provider's `-models.provider.ts` adapter so they can be
 * updated without migrating application data. `model_id` is unique only within
 * a provider because different CLIs can accept the same identifier.
 */
export const PROVIDER_MODELS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS provider_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL CHECK (provider IN ('claude', 'cursor', 'codex', 'opencode')),
    model_id TEXT NOT NULL,
    model_name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(provider, model_id)
);
`;

/**
 * Per-user application preferences that used to live in browser localStorage.
 *
 * One row per (user, key); `preference_value` is always a JSON document so a
 * key can hold a scalar (`"dark"`), a flag (`false`) or a whole settings blob
 * without the schema having to know which. Keeping them server-side is what
 * makes a preference follow the user from one device to another.
 */
export const USER_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_preferences (
    user_id INTEGER NOT NULL,
    preference_key TEXT NOT NULL,
    preference_value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, preference_key),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Unsent composer text and queued messages, per user and per chat scope.
 *
 * `draft_scope` is a session id, or `project:<projectId>` for a chat that has
 * not been sent yet and therefore has no session. Storing this server-side is
 * what lets a message typed on a laptop be finished on a phone.
 */
export const SESSION_DRAFTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_drafts (
    user_id INTEGER NOT NULL,
    draft_scope TEXT NOT NULL,
    draft_text TEXT NOT NULL DEFAULT '',
    queued_message TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, draft_scope),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Provider sessions an app session has moved off, and must never move back to.
 *
 * Editing a message on a provider that cannot resume a transcript partway
 * (Codex) is done by branching: the conversation is copied up to the edited
 * turn and the app session follows the copy. The original transcript is left
 * on disk untouched — nothing is deleted — but it is no longer the session's,
 * and the indexer would otherwise rediscover it on its next full scan and hand
 * the session back to the version the user edited away from.
 */
export const SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS superseded_provider_sessions (
    provider_session_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    -- The transcript the session left behind. Recorded because the session row
    -- stops pointing at it, and "delete this conversation from disk" has to
    -- reach every file the conversation ever lived in.
    jsonl_path TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider_session_id, provider)
);
`;

/**
 * Kanban cards, one board per project.
 *
 * A card is a unit of work an agent can be launched on. `column_key` is one of
 * backlog | todo | in_progress | review | done; `position` orders cards inside
 * a column (fractional, so a move rewrites one row). `provider`/`model` say
 * who works on the card — a NULL model means "the app's default model for that
 * provider", resolved when a run starts so changing the default in Settings
 * applies to every card that never picked one.
 *
 * `agent_status` is idle | queued | running | failed. It is the card's own
 * view of its agent: the run registry knows whether a session is busy, but
 * only the card knows a run was asked for it and how the last one ended.
 */
export const KANBAN_CARDS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kanban_cards (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    column_key TEXT NOT NULL DEFAULT 'backlog',
    position REAL NOT NULL DEFAULT 0,
    provider TEXT NOT NULL DEFAULT 'claude',
    model TEXT DEFAULT NULL,
    effort TEXT DEFAULT NULL,
    -- Attachment descriptors (same shape as chat attachments, files in the
    -- global upload store) as a JSON array.
    attachments TEXT NOT NULL DEFAULT '[]',
    agent_status TEXT NOT NULL DEFAULT 'idle',
    agent_error TEXT DEFAULT NULL,
    -- Set when the card mirrors a ticket of an external tracker (see
    -- kanban_connectors). \`source\` is the connector type (\`jira\`),
    -- \`external_id\` its stable id, \`external_key\` the human key (PROJ-123).
    -- \`external_status\` is the tracker status last seen or pushed, so a pull
    -- only moves the card when the ticket actually changed status there.
    source TEXT DEFAULT NULL,
    external_id TEXT DEFAULT NULL,
    external_key TEXT DEFAULT NULL,
    external_url TEXT DEFAULT NULL,
    external_status TEXT DEFAULT NULL,
    external_updated_at TEXT DEFAULT NULL,
    -- Display-only extras from the tracker (priority, type, labels, assignee) as JSON.
    external_meta TEXT DEFAULT NULL,
    -- The delivery (kanban_releases) a done card was closed into; NULL while
    -- the card is still on the board.
    release_id TEXT DEFAULT NULL,
    -- Merge tracking (see addKanbanMergeColumns): the branch the agent left
    -- its work on, the branch it was last merged (or asked to merge) into,
    -- and how that merge went: merged | resolving (an agent is fixing the
    -- conflicts) | failed. NULL = never merged from the board.
    work_branch TEXT DEFAULT NULL,
    merge_target TEXT DEFAULT NULL,
    merge_status TEXT DEFAULT NULL,
    merge_error TEXT DEFAULT NULL,
    -- When the card last changed column / was last merged (NULL = never since
    -- these were tracked); they date the events of the "since your last visit" digest.
    column_changed_at DATETIME DEFAULT NULL,
    merged_at DATETIME DEFAULT NULL,
    -- ISO 8601 UTC time at which the card goes to "to do" on its own (the
    -- Kanban scheduler); NULL = not scheduled. Cleared when it fires or when
    -- the card is moved by hand before then.
    scheduled_at TEXT DEFAULT NULL,
    -- Where the scheduler puts the card at that time: todo (default, queued
    -- for the autopilot) or in_progress (its agent starts right away).
    scheduled_column TEXT DEFAULT NULL,
    -- Who started the card's current (or last) run: \`manual\` (the user put
    -- it in "in progress", pressed run, the mascot launched it: it runs in
    -- parallel with the other cards) or \`autopilot\` (the board's queue,
    -- which runs one card at a time). NULL = never run since this was tracked,
    -- counted as the queue's.
    started_by TEXT DEFAULT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
);
`;

/**
 * Per-project board settings (one row per project, created on first write).
 *
 * \`autopilot\` makes the "to do" column a work queue: the agent picks its
 * cards one at a time, on its own, and moves each finished one to "done".
 * \`paused_until\` is set when a run hit the provider's usage limit: no card
 * starts before that time, then the blocked cards are resumed. NULL = not paused.
 * \`max_parallel_agents\` caps how many agents of the project may run at once
 * (cards started by hand run in parallel); NULL = the default cap.
 */
export const KANBAN_BOARDS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kanban_boards (
    project_id TEXT PRIMARY KEY NOT NULL,
    autopilot BOOLEAN NOT NULL DEFAULT 0,
    paused_until DATETIME DEFAULT NULL,
    pause_reason TEXT DEFAULT NULL,
    -- The branch cards are merged into by default (last one picked); NULL =
    -- the repository's default branch.
    merge_target TEXT DEFAULT NULL,
    max_parallel_agents INTEGER DEFAULT NULL,
    default_provider TEXT DEFAULT NULL,
    default_model TEXT DEFAULT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
);
`;

/**
 * A delivery: the done cards of a board closed together, so the board starts
 * the next batch empty and past deliveries stay readable with their cards.
 */
export const KANBAN_RELEASES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kanban_releases (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
);
`;

/**
 * The external tracker a project board is linked to (one per project).
 *
 * \`config\` is the connector's JSON settings (base URL, account, query, status
 * mapping, push options). \`secret\` holds its API token: it is only ever read by
 * the connector on the server and never returned to a client.
 */
export const KANBAN_CONNECTORS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kanban_connectors (
    project_id TEXT PRIMARY KEY NOT NULL,
    type TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    secret TEXT DEFAULT NULL,
    enabled BOOLEAN NOT NULL DEFAULT 1,
    last_sync_at DATETIME DEFAULT NULL,
    last_sync_error TEXT DEFAULT NULL,
    last_sync_count INTEGER DEFAULT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (project_id) REFERENCES projects(project_id) ON DELETE CASCADE
);
`;

/**
 * Conversations linked to a kanban card, oldest first; the newest one is the
 * card's active conversation, the one a comment continues.
 *
 * No foreign key to `sessions`: a conversation deleted from the sidebar must
 * not take the card's history of having had it down with it, and readers
 * already join and tolerate a missing row.
 */
export const KANBAN_CARD_SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kanban_card_sessions (
    card_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (card_id, session_id),
    FOREIGN KEY (card_id) REFERENCES kanban_cards(id) ON DELETE CASCADE
);
`;

/**
 * The comment thread of a kanban card.
 *
 * `author` is user | agent | system. A user comment is what relaunches the
 * agent; `delivered_at` stays NULL until a run has carried it to the agent, so
 * a comment written while the agent is still working is sent with the next run
 * instead of being lost or interrupting the current one.
 */
export const KANBAN_CARD_COMMENTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kanban_card_comments (
    id TEXT PRIMARY KEY NOT NULL,
    card_id TEXT NOT NULL,
    author TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    attachments TEXT NOT NULL DEFAULT '[]',
    session_id TEXT DEFAULT NULL,
    delivered_at DATETIME DEFAULT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (card_id) REFERENCES kanban_cards(id) ON DELETE CASCADE
);
`;

/**
 * The conversations a user holds with the mascot: one per project, and one per
 * card when `card_id` is set. They are agent sessions like any other, but they
 * are hidden from every conversation list. `card_key` is `card_id` or '' so a
 * plain UNIQUE index treats "the project's session" as a single row (SQLite
 * considers NULLs distinct). No foreign key to `sessions`, for the same reason
 * as `kanban_card_sessions`.
 */
export const MASCOT_SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mascot_sessions (
    user_id INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    card_id TEXT DEFAULT NULL,
    card_key TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, project_id, card_key, provider)
);
`;

/**
 * When a user last saw a project's home (the mascot's welcome). One row per
 * user and project, written only when the client confirms it displayed the
 * digest; `last_seen_at` is an ISO-8601 UTC timestamp.
 */
export const PROJECT_VISITS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS project_visits (
    user_id INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY (user_id, project_id)
);
`;

export const INIT_SCHEMA_SQL = `
-- Initialize authentication database
PRAGMA foreign_keys = ON;

${USER_TABLE_SCHEMA_SQL}
-- Indexes for performance for user lookups
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_active);

${API_KEYS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_api_keys_key ON api_keys(api_key);
CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys(is_active);

${USER_CREDENTIALS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_credentials_user_id ON user_credentials(user_id);
CREATE INDEX IF NOT EXISTS idx_user_credentials_type ON user_credentials(credential_type);
CREATE INDEX IF NOT EXISTS idx_user_credentials_active ON user_credentials(is_active);

${USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_notification_preferences_user_id ON user_notification_preferences(user_id);

${VAPID_KEYS_TABLE_SCHEMA_SQL}

${PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id);

${NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_user_channel ON notification_channel_endpoints(user_id, channel);
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_enabled ON notification_channel_endpoints(enabled);

${PROJECTS_TABLE_SCHEMA_SQL}
-- NOTE: These indexes are created in migrations after legacy table-shape repairs.
-- Creating them here can fail on upgraded installs where projects lacks those columns.

${SESSIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_session_ids_lookup ON sessions(session_id);
-- NOTE: This index is created in migrations after sessions is rebuilt to include project_path.
-- Creating it here can fail on upgraded installs where the legacy sessions table has no project_path.

${LAST_SCANNED_AT_SQL}

${APP_CONFIG_TABLE_SCHEMA_SQL}

${PROVIDER_MODELS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_provider_models_provider_order
ON provider_models(provider, sort_order, id);

${USER_PREFERENCES_TABLE_SCHEMA_SQL}

${SESSION_DRAFTS_TABLE_SCHEMA_SQL}

${SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL}
-- NOTE: Kanban tables reference projects(project_id), so they are created in
-- migrations after the projects table has been repaired to its keyed shape.
`;
