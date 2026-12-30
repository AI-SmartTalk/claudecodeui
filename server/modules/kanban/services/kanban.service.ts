import { kanbanDb, projectsDb } from '@/modules/database/index.js';
import type {
  KanbanAgentStatus,
  KanbanBoardRow,
  KanbanCardRow,
  KanbanCardSessionRow,
  KanbanColumnKey,
  KanbanCommentAuthor,
  KanbanCommentRow,
  KanbanConnectorRow,
  KanbanMergeStatus,
  KanbanReleaseRow,
  KanbanRunOrigin,
} from '@/modules/database/index.js';
import { maxParallelAgentsOf } from '@/modules/kanban/services/kanban-agent.service.js';
import { resolveCardMedia } from '@/modules/kanban/services/kanban-media.service.js';
import type { KanbanAgentRunner } from '@/modules/kanban/services/kanban-agent.service.js';
import type { KanbanMergeService } from '@/modules/kanban/services/kanban-merge.service.js';
import type { KanbanSyncService } from '@/modules/kanban/services/kanban-sync.service.js';
import type { KanbanCardMediaDto, KanbanMediaReference } from '@/shared/types.js';
import { AppError, formatScheduleTimeFr, projectDisplayName } from '@/shared/utils.js';

/** Board columns in display order; the only values `column` may take. */
export const KANBAN_COLUMNS: KanbanColumnKey[] = ['backlog', 'todo', 'in_progress', 'ai_test', 'review', 'done'];

/** Providers a card may be assigned to (mirrors LLMProvider). */
export const KANBAN_PROVIDERS = ['claude', 'codex', 'cursor', 'opencode'];

type KanbanCardSessionDto = {
  sessionId: string;
  title: string | null;
  provider: string | null;
  exists: boolean;
  linkedAt: string;
};

type KanbanCommentDto = {
  id: string;
  author: KanbanCommentAuthor;
  body: string;
  attachments: unknown[];
  sessionId: string | null;
  delivered: boolean;
  createdAt: string;
};

/** The tracker ticket a card mirrors. */
type KanbanExternalDto = {
  source: string;
  key: string | null;
  url: string | null;
  status: string | null;
  priority: string | null;
  type: string | null;
  labels: string[];
  assignee: string | null;
};

/** What the agent is doing right now, for the card's live strip. */
type KanbanActivityDto = {
  running: boolean;
  sessionId: string | null;
  /** Most recent first, at most a handful. */
  steps: Array<{ kind: 'tool' | 'text' | 'status'; label: string; detail: string | null; at: string | null }>;
};

/** A project's connector as clients see it: never the secret, only whether one is stored. */
type KanbanConnectorDto = {
  type: string;
  enabled: boolean;
  config: Record<string, unknown>;
  hasSecret: boolean;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  lastSyncCount: number | null;
};

type KanbanCardDto = {
  id: string;
  projectId: string;
  title: string;
  description: string;
  column: KanbanColumnKey;
  position: number;
  provider: string;
  /** null = the app's default model for `provider`. */
  model: string | null;
  effort: string | null;
  attachments: unknown[];
  agentStatus: KanbanAgentStatus;
  agentError: string | null;
  /** Who started the current (or last) run: `manual` runs in parallel, `autopilot` is the queue's; null = unknown. */
  startedBy: KanbanRunOrigin | null;
  sessions: KanbanCardSessionDto[];
  /** The conversation a comment continues: the newest linked one that still exists. */
  activeSessionId: string | null;
  commentCount: number;
  /** null for a card created on the board. */
  external: KanbanExternalDto | null;
  /** The agent's latest reply, so "to test" cards can show it without loading the thread. */
  latestAgentReply: string | null;
  /** Images the agent attached as proof (screenshots), newest first; filled for "to test" and "done" cards. */
  proofs: unknown[];
  /** The branch the agent left its work on (recorded when a run ends); null when unknown. */
  workBranch: string | null;
  /** The branch the card was last merged (or asked to merge) into from the board. */
  mergeTarget: string | null;
  /** How that merge went; null when the card was never merged from the board. */
  mergeStatus: KanbanMergeStatus | null;
  /** ISO 8601 instant the scheduler moves the card to « À faire »; null = not scheduled. */
  scheduledAt: string | null;
  /** Where the scheduler puts the card at that time (`todo` or `in_progress`); null when not scheduled. */
  scheduledColumn: 'todo' | 'in_progress' | null;
  createdAt: string;
  updatedAt: string;
};

/** A board's settings as clients see them. */
type KanbanBoardSettingsDto = {
  /** "To do" is a work queue the agent empties on its own; finished cards go to "to test". */
  autopilot: boolean;
  /** Set while a usage limit pauses the board: no card starts before this ISO time. */
  pausedUntil: string | null;
  pauseReason: string | null;
  /** How many of the project's agents may run at once (cards started by hand run in parallel). */
  maxParallelAgents: number;
  /** Agent a new card gets when its creator names none (« Agent par défaut » of the board). */
  defaultProvider: string;
  defaultModel: string | null;
};

/** A closed delivery. */
type KanbanReleaseDto = {
  id: string;
  name: string;
  createdAt: string;
  cardCount: number;
};

/** SQLite's CURRENT_TIMESTAMP is UTC without a zone; clients need ISO 8601. */
function toIsoTimestamp(value: string | null): string {
  if (!value) {
    return new Date(0).toISOString();
  }
  return value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
}

function readJsonArray(raw: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function toSessionDto(row: KanbanCardSessionRow): KanbanCardSessionDto {
  return {
    sessionId: row.session_id,
    title: row.session_name,
    provider: row.session_provider,
    exists: Boolean(row.session_exists),
    linkedAt: toIsoTimestamp(row.created_at),
  };
}

function toCommentDto(row: KanbanCommentRow): KanbanCommentDto {
  return {
    id: row.id,
    author: row.author,
    body: row.body,
    attachments: readJsonArray(row.attachments),
    sessionId: row.session_id,
    delivered: Boolean(row.delivered_at),
    createdAt: toIsoTimestamp(row.created_at),
  };
}

function readObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function toExternalDto(row: KanbanCardRow): KanbanExternalDto | null {
  if (!row.source) {
    return null;
  }
  const meta = readObject(row.external_meta);
  const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
  return {
    source: row.source,
    key: row.external_key,
    url: row.external_url,
    status: row.external_status,
    priority: text(meta.priority),
    type: text(meta.type),
    labels: Array.isArray(meta.labels) ? meta.labels.filter((label): label is string => typeof label === 'string') : [],
    assignee: text(meta.assignee),
  };
}

/** The board's default agent, falling back to Claude when unset or no longer a known provider. */
function boardDefaultProvider(row: KanbanBoardRow): string {
  return row.default_provider && KANBAN_PROVIDERS.includes(row.default_provider) ? row.default_provider : 'claude';
}

function toBoardSettingsDto(row: KanbanBoardRow): KanbanBoardSettingsDto {
  const paused = Boolean(row.paused_until) && Date.parse(row.paused_until as string) > Date.now();
  return {
    autopilot: Boolean(row.autopilot),
    pausedUntil: paused ? row.paused_until : null,
    pauseReason: paused ? row.pause_reason : null,
    maxParallelAgents: maxParallelAgentsOf(row),
    defaultProvider: boardDefaultProvider(row),
    defaultModel: row.default_model,
  };
}

function toReleaseDto(row: KanbanReleaseRow): KanbanReleaseDto {
  return { id: row.id, name: row.name, createdAt: toIsoTimestamp(row.created_at), cardCount: row.card_count };
}

/** The default name of a delivery: its date, as the user would write it. */
function defaultReleaseName(date: Date): string {
  return `Livraison du ${date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })}`;
}

function toConnectorDto(row: KanbanConnectorRow): KanbanConnectorDto {
  return {
    type: row.type,
    enabled: Boolean(row.enabled),
    config: readObject(row.config),
    hasSecret: Boolean(row.secret),
    lastSyncAt: row.last_sync_at ? toIsoTimestamp(row.last_sync_at) : null,
    lastSyncError: row.last_sync_error,
    lastSyncCount: row.last_sync_count,
  };
}

/** Longest agent reply excerpt carried on board cards. */
const REPLY_EXCERPT_LENGTH = 600;

function toCardDto(
  row: KanbanCardRow,
  sessions: KanbanCardSessionRow[],
  commentCount: number,
  latestAgentReply: string | null = null,
  proofs: unknown[] = [],
): KanbanCardDto {
  const sessionDtos = sessions.map(toSessionDto);
  const active = [...sessionDtos].reverse().find((session) => session.exists) ?? null;
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    column: row.column_key,
    position: row.position,
    provider: row.provider,
    model: row.model,
    effort: row.effort,
    attachments: readJsonArray(row.attachments),
    agentStatus: row.agent_status,
    agentError: row.agent_error,
    startedBy: row.started_by,
    sessions: sessionDtos,
    activeSessionId: active?.sessionId ?? null,
    commentCount,
    external: toExternalDto(row),
    latestAgentReply: latestAgentReply && latestAgentReply.length > REPLY_EXCERPT_LENGTH
      ? `${latestAgentReply.slice(0, REPLY_EXCERPT_LENGTH)}…`
      : latestAgentReply,
    proofs,
    workBranch: row.work_branch,
    mergeTarget: row.merge_target,
    mergeStatus: row.merge_status,
    scheduledAt: row.scheduled_at,
    scheduledColumn: row.scheduled_at ? (row.scheduled_column === 'in_progress' ? 'in_progress' : 'todo') : null,
    createdAt: toIsoTimestamp(row.created_at),
    updatedAt: toIsoTimestamp(row.updated_at),
  };
}

function requireProject(projectId: string): void {
  if (!projectsDb.getProjectById(projectId)) {
    throw new AppError('Projet introuvable.', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
  }
}

function requireCard(cardId: string): KanbanCardRow {
  const card = kanbanDb.getCard(cardId);
  if (!card) {
    throw new AppError('Carte introuvable.', { code: 'KANBAN_CARD_NOT_FOUND', statusCode: 404 });
  }
  return card;
}

function latestAgentReplyOf(comments: KanbanCommentRow[]): string | null {
  return [...comments].reverse().find((comment) => comment.author === 'agent')?.body ?? null;
}

/** Proof images carried on a card, most recent first. */
const MAX_CARD_PROOFS = 8;

function isImageAttachment(attachment: unknown): boolean {
  if (!attachment || typeof attachment !== 'object') return false;
  const { mimeType, path: filePath, name } = attachment as { mimeType?: unknown; path?: unknown; name?: unknown };
  if (typeof mimeType === 'string' && mimeType.startsWith('image/')) return true;
  const file = typeof filePath === 'string' ? filePath : typeof name === 'string' ? name : '';
  return /\.(png|jpe?g|gif|webp)$/i.test(file);
}

/** The images the agent attached to its comments: the screenshots that prove the work. */
function proofsOf(comments: KanbanCommentRow[]): unknown[] {
  return [...comments]
    .reverse()
    .filter((comment) => comment.author === 'agent')
    .flatMap((comment) => readJsonArray(comment.attachments).filter(isImageAttachment))
    .slice(0, MAX_CARD_PROOFS);
}

// Markdown links/images `[text](path)`, then inline code `` `path` `` (a file
// with an extension, or a folder ending in `/`): the ways agents name files.
const MARKDOWN_LINK = /!?\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const INLINE_CODE_PATH = /`([^`\s]+(?:\.[a-z0-9]{2,5}|\/))`/gi;

/**
 * Every file or folder the agent named in its replies, newest reply first,
 * raw and unverified: the media service checks them against the disk.
 */
function mediaReferencesOf(comments: KanbanCommentRow[]): KanbanMediaReference[] {
  const references: KanbanMediaReference[] = [];
  for (const comment of [...comments].reverse()) {
    if (comment.author !== 'agent') continue;
    for (const match of comment.body.matchAll(MARKDOWN_LINK)) references.push({ rawPath: match[2], label: match[1] });
    for (const match of comment.body.matchAll(INLINE_CODE_PATH)) references.push({ rawPath: match[1], label: '' });
  }
  return references;
}

function buildCardDto(card: KanbanCardRow): KanbanCardDto {
  const comments = kanbanDb.listComments(card.id);
  return toCardDto(card, kanbanDb.listCardSessions(card.id), comments.length, latestAgentReplyOf(comments), proofsOf(comments));
}

/** Validated input for creating a card (parsed by the routes). */
export type KanbanCardCreateInput = {
  title: string;
  description: string;
  column: KanbanColumnKey;
  /** Omitted = the board's default agent. */
  provider?: string;
  model: string | null;
  attachments: unknown[];
  /** When set, the card waits (out of « À faire ») and goes there on its own at this instant. */
  scheduledAt?: Date | null;
  /** Where the schedule puts the card: « À faire » (default) or « En cours » (its agent starts at once). */
  scheduledColumn?: 'todo' | 'in_progress';
};

/** Validated partial update of a card (parsed by the routes). */
export type KanbanCardUpdateInput = Partial<KanbanCardCreateInput & { position: number; effort: string | null }>;

let agentRunner: KanbanAgentRunner | null = null;
let syncService: KanbanSyncService | null = null;
let activityReader: ((sessionId: string) => KanbanActivityDto['steps']) | null = null;
let busyReader: ((sessionId: string) => boolean) | null = null;
let mergeService: KanbanMergeService | null = null;

function requireMerge(): KanbanMergeService {
  if (!mergeService) {
    throw new AppError('La fusion n\'est pas encore prête.', { code: 'KANBAN_MERGE_UNAVAILABLE', statusCode: 503 });
  }
  return mergeService;
}

function requireSync(): KanbanSyncService {
  if (!syncService) {
    throw new AppError('La synchronisation n\'est pas encore prête.', { code: 'KANBAN_SYNC_UNAVAILABLE', statusCode: 503 });
  }
  return syncService;
}

function requireRunner(): KanbanAgentRunner {
  if (!agentRunner) {
    throw new AppError('Le lancement d\'agents n\'est pas encore prêt.', { code: 'KANBAN_AGENT_UNAVAILABLE', statusCode: 503 });
  }
  return agentRunner;
}

/**
 * Board operations behind the Kanban routes. Card persistence is synchronous
 * SQLite; anything that launches or stops an agent goes through the runner,
 * which the server installs at boot with `setKanbanAgentRunner`.
 */
export const kanbanService = {
  get practiceRunner() { return requireRunner().practiceRunner; },
  listBoard(projectId: string): {
    columns: KanbanColumnKey[];
    cards: KanbanCardDto[];
    settings: KanbanBoardSettingsDto;
    releaseCount: number;
  } {
    requireProject(projectId);
    const sessionsByCard = new Map<string, KanbanCardSessionRow[]>();
    for (const row of kanbanDb.listProjectCardSessions(projectId)) {
      const list = sessionsByCard.get(row.card_id) ?? [];
      list.push(row);
      sessionsByCard.set(row.card_id, list);
    }
    const commentCounts = new Map(kanbanDb.countProjectComments(projectId).map((row) => [row.card_id, row.count]));
    const cards = kanbanDb.listCards(projectId).map((card) => {
      // Only "to test" and "done" show the agent's reply and proofs on the board; skip the read elsewhere.
      const comments = card.column_key === 'review' || card.column_key === 'done' ? kanbanDb.listComments(card.id) : [];
      return toCardDto(
        card,
        sessionsByCard.get(card.id) ?? [],
        commentCounts.get(card.id) ?? 0,
        latestAgentReplyOf(comments),
        proofsOf(comments),
      );
    });
    return {
      columns: KANBAN_COLUMNS,
      cards,
      settings: toBoardSettingsDto(kanbanDb.getBoard(projectId)),
      releaseCount: kanbanDb.listReleases(projectId).length,
    };
  },

  /**
   * Changes the board's settings; turning autopilot on starts the next approved
   * card. `maxParallelAgents` caps the project's agents running at once (`null`
   * = the default cap); raising it lets blocked or queued cards start.
   */
  async updateSettings(
    projectId: string,
    input: { autopilot?: boolean; maxParallelAgents?: number | null; defaultProvider?: string; defaultModel?: string | null },
  ): Promise<KanbanBoardSettingsDto> {
    requireProject(projectId);
    if (input.defaultProvider !== undefined || input.defaultModel !== undefined) {
      kanbanDb.saveBoard(projectId, { defaultProvider: input.defaultProvider, defaultModel: input.defaultModel });
    }
    if (input.maxParallelAgents !== undefined) {
      kanbanDb.saveBoard(projectId, { maxParallelAgents: input.maxParallelAgents });
      agentRunner?.wake(projectId);
    }
    if (input.autopilot !== undefined) {
      if (agentRunner) {
        await agentRunner.setAutopilot(projectId, input.autopilot);
      } else {
        kanbanDb.saveBoard(projectId, { autopilot: input.autopilot });
      }
    }
    return toBoardSettingsDto(kanbanDb.getBoard(projectId));
  },

  /** Lifts a usage-limit pause now and resumes the blocked cards (the user says credits are back). */
  async resumeBoard(projectId: string): Promise<KanbanBoardSettingsDto> {
    requireProject(projectId);
    await requireRunner().resumeBoard(projectId);
    return toBoardSettingsDto(kanbanDb.getBoard(projectId));
  },

  /** Closes the board's done cards into a delivery; they leave the board and stay listed under it. */
  closeRelease(projectId: string, input: { name: string | null }): KanbanReleaseDto {
    requireProject(projectId);
    const release = kanbanDb.closeRelease(projectId, input.name?.trim() || defaultReleaseName(new Date()));
    if (!release) {
      throw new AppError('Aucune carte en « Fait » à livrer.', { code: 'KANBAN_NOTHING_TO_RELEASE', statusCode: 409 });
    }
    return toReleaseDto(release);
  },

  /** The project's deliveries, newest first, each with its cards. */
  listReleases(projectId: string): Array<KanbanReleaseDto & { cards: KanbanCardDto[] }> {
    requireProject(projectId);
    return kanbanDb.listReleases(projectId).map((release) => ({
      ...toReleaseDto(release),
      cards: kanbanDb.listReleaseCards(release.id).map(buildCardDto),
    }));
  },

  getCard(cardId: string): KanbanCardDto & { comments: KanbanCommentDto[] } {
    const card = requireCard(cardId);
    const rows = kanbanDb.listComments(cardId);
    const comments = rows.map(toCommentDto);
    return {
      ...toCardDto(card, kanbanDb.listCardSessions(cardId), comments.length, latestAgentReplyOf(rows), proofsOf(rows)),
      comments,
    };
  },

  /**
   * The card detail plus its « Médias »: the project's music, videos and
   * images the agent linked, checked on disk (bare names and folders
   * resolved), so clients never show a player for a missing file.
   */
  async getCardWithMedia(cardId: string): Promise<KanbanCardDto & { comments: KanbanCommentDto[]; media: KanbanCardMediaDto[] }> {
    const card = this.getCard(cardId);
    const projectRoot = projectsDb.getProjectPathById(card.projectId);
    const rows = kanbanDb.listComments(cardId);
    const media = projectRoot
      ? await resolveCardMedia(cardId, projectRoot, mediaReferencesOf(rows), rows.map((row) => row.id).join(','))
      : [];
    return { ...card, media };
  },

  createCard(projectId: string, input: KanbanCardCreateInput): KanbanCardDto {
    requireProject(projectId);
    // A scheduled card must not be picked before its time: it waits in the backlog.
    const scheduled = Boolean(input.scheduledAt);
    const card = kanbanDb.createCard({
      projectId,
      title: input.title,
      description: input.description,
      columnKey: scheduled && input.column === 'todo' ? 'backlog' : input.column,
      provider: input.provider ?? boardDefaultProvider(kanbanDb.getBoard(projectId)),
      model: input.model,
      attachments: input.attachments,
    });
    if (scheduled) {
      return kanbanService.scheduleCard(card.id, input.scheduledAt as Date, input.scheduledColumn);
    }
    if (card.column_key === 'todo') {
      agentRunner?.wake(projectId);
    }
    return buildCardDto(card);
  },

  /**
   * Edits a card. Moving it by hand to « En cours » launches its agent right
   * away (unless one already runs), in parallel with the project's other
   * cards: the move is refused, and the card stays put, when the board's cap
   * on parallel agents is reached or the agent cannot start.
   */
  async updateCard(cardId: string, input: KanbanCardUpdateInput, context: { userId?: number | null } = {}): Promise<KanbanCardDto> {
    const card = requireCard(cardId);
    if (input.provider && input.provider !== card.provider && card.agent_status === 'running') {
      throw new AppError('Impossible de changer de fournisseur pendant que l\'agent travaille.', {
        code: 'KANBAN_CARD_BUSY',
        statusCode: 409,
      });
    }
    // A move without an explicit position lands at the bottom of the target column.
    const movesColumn = input.column !== undefined && input.column !== card.column_key;
    const launchesAgent = movesColumn && input.column === 'in_progress' && card.agent_status !== 'running' && agentRunner !== null;
    if (launchesAgent) {
      requireRunner().assertParallelCapacity(card.project_id, card.id);
    }
    const position = input.position ?? (movesColumn ? kanbanDb.nextPosition(card.project_id, input.column as KanbanColumnKey) : undefined);
    const updated = kanbanDb.updateCard(cardId, {
      title: input.title,
      description: input.description,
      columnKey: input.column,
      position,
      provider: input.provider,
      effort: input.effort === undefined && ((input.provider && input.provider !== card.provider)
        || (input.model !== undefined && input.model !== card.model)) ? null : input.effort,
      // `undefined` leaves the model alone; `null` resets it to the default. Switching agent
      // without naming a model drops the old one: another provider cannot run it.
      model: input.model === undefined && input.provider && input.provider !== card.provider ? null : input.model,
      attachments: input.attachments,
      // Putting a failed card back in "to do" is asking for another try.
      agentStatus: movesColumn && input.column === 'todo' && card.agent_status === 'failed' ? 'idle' : undefined,
      agentError: movesColumn && input.column === 'todo' && card.agent_status === 'failed' ? null : undefined,
      // A card moved by hand before its time is no longer scheduled: the user decided.
      scheduledAt: movesColumn && card.scheduled_at ? null : undefined,
      scheduledColumn: movesColumn && card.scheduled_at ? null : undefined,
    }) as KanbanCardRow;
    if (movesColumn && syncService) {
      void syncService.onCardMoved(cardId, input.column as KanbanColumnKey);
    }
    if (movesColumn && input.column === 'todo') {
      agentRunner?.wake(card.project_id);
    }
    if (launchesAgent) {
      try {
        await requireRunner().startRun(cardId, { userId: context.userId ?? null, startedBy: 'manual', previousColumn: card.column_key });
      } catch (error) {
        // Not started: the card goes back where it was rather than sit in « En cours » with no agent.
        kanbanDb.updateCard(cardId, { columnKey: card.column_key, position: card.position });
        if (syncService) {
          void syncService.onCardMoved(cardId, card.column_key);
        }
        throw error;
      }
      return buildCardDto(requireCard(cardId));
    }
    return buildCardDto(updated);
  },

  /**
   * Schedules a card to go to « À faire » (or « En cours », `target`) at `at`, or unschedules it (`null`).
   * A card waiting in « À faire » (or queued) is set back to the backlog, so
   * neither the autopilot nor the queue starts it before its time. A time in
   * the past fires on the scheduler's next pass.
   */
  scheduleCard(cardId: string, at: Date | null, target: 'todo' | 'in_progress' = 'todo'): KanbanCardDto {
    const card = requireCard(cardId);
    if (!at) {
      return buildCardDto(kanbanDb.updateCard(cardId, { scheduledAt: null, scheduledColumn: null }) as KanbanCardRow);
    }
    if (card.agent_status === 'running') {
      throw new AppError('L\'agent travaille sur cette carte : arrête-le avant de la planifier.', {
        code: 'KANBAN_CARD_BUSY',
        statusCode: 409,
      });
    }
    const waiting = card.column_key === 'todo';
    const updated = kanbanDb.updateCard(cardId, {
      scheduledAt: at.toISOString(),
      scheduledColumn: target,
      columnKey: waiting ? 'backlog' : undefined,
      position: waiting ? kanbanDb.nextPosition(card.project_id, 'backlog') : undefined,
      agentStatus: card.agent_status === 'queued' || card.agent_status === 'blocked' ? 'idle' : undefined,
    }) as KanbanCardRow;
    if (waiting && syncService) {
      void syncService.onCardMoved(cardId, 'backlog');
    }
    return buildCardDto(updated);
  },

  /**
   * Fires one due scheduled card: claims it (so a card rescheduled, moved by
   * hand or deleted since the scheduler read it is skipped), moves it to
   * « À faire » and queues its agent, which starts as soon as the board is
   * free (one card at a time, after a usage-limit pause). Returns whether the
   * card was fired. Consumed by the Kanban scheduler.
   */
  async fireScheduledCard(card: KanbanCardRow): Promise<boolean> {
    if (!card.scheduled_at || !kanbanDb.claimScheduledCard(card.id, card.scheduled_at)) {
      return false;
    }
    const current = kanbanDb.getCard(card.id);
    if (!current || current.agent_status === 'running') {
      return false;
    }
    let fallbackNote = '';
    if (card.scheduled_column === 'in_progress' && agentRunner) {
      const when = formatScheduleTimeFr(new Date(card.scheduled_at));
      try {
        // Like a hand move to « En cours »: the agent starts now, in parallel with the others.
        agentRunner.assertParallelCapacity(current.project_id, current.id);
        await agentRunner.startRun(card.id, { userId: null, startedBy: 'manual', previousColumn: current.column_key });
        kanbanDb.addComment({
          cardId: card.id,
          author: 'system',
          body: `Planification : carte passée en « En cours » (prévue le ${when}), son agent démarre.`,
          delivered: true,
        });
        if (syncService && current.column_key !== 'in_progress') {
          void syncService.onCardMoved(card.id, 'in_progress');
        }
        return true;
      } catch (error) {
        // Board full or agent unable to start: the card queues in « À faire » rather than be lost.
        const reason = error instanceof Error ? error.message : String(error);
        fallbackNote = ` « En cours » n'était pas possible (${reason}) : elle attend son tour.`;
      }
    }
    const afterRetry = kanbanDb.getCard(card.id) ?? current;
    if (afterRetry.column_key !== 'todo') {
      kanbanDb.updateCard(card.id, {
        columnKey: 'todo',
        position: kanbanDb.nextPosition(current.project_id, 'todo'),
        agentStatus: current.agent_status === 'failed' ? 'idle' : undefined,
        agentError: current.agent_status === 'failed' ? null : undefined,
      });
      if (syncService) {
        void syncService.onCardMoved(card.id, 'todo');
      }
    }
    kanbanDb.addComment({
      cardId: card.id,
      author: 'system',
      body: `Planification : carte passée en « À faire » (prévue le ${formatScheduleTimeFr(new Date(card.scheduled_at))}).${fallbackNote}`,
      delivered: true,
    });
    if (agentRunner) {
      await agentRunner.queueCards(current.project_id, { cardIds: [card.id] });
    }
    return true;
  },

  async deleteCard(cardId: string): Promise<void> {
    const card = requireCard(cardId);
    if (card.agent_status === 'running') {
      await requireRunner().stopRun(cardId);
    }
    kanbanDb.deleteCard(cardId);
  },

  /**
   * Adds a user comment. With `relaunch`, the agent picks it up now when the
   * card is idle, or as soon as its current run ends when it is working.
   * With `pending` (and no relaunch), the comment waits for the card's next
   * run: the galaxy's « Pas bon » sends the card back to « À faire » with the
   * feedback attached, and the agent reads it when it starts the card again.
   */
  async addComment(
    cardId: string,
    input: { body: string; attachments: unknown[]; relaunch: boolean; pending?: boolean; userId: number | null },
  ): Promise<KanbanCardDto & { comments: KanbanCommentDto[] }> {
    const card = requireCard(cardId);
    kanbanDb.addComment({
      cardId,
      author: 'user',
      body: input.body,
      attachments: input.attachments,
      // A comment that should not reach the agent is marked delivered up front.
      delivered: !input.relaunch && !input.pending,
    });
    if (input.relaunch && card.agent_status !== 'running' && card.agent_status !== 'queued') {
      await requireRunner().startRun(cardId, { userId: input.userId });
    }
    return kanbanService.getCard(cardId);
  },

  async startRun(cardId: string, input: { userId: number | null; newSession?: boolean; prompt?: string }): Promise<KanbanCardDto> {
    requireCard(cardId);
    await requireRunner().startRun(cardId, input);
    return buildCardDto(requireCard(cardId));
  },

  async stopRun(cardId: string): Promise<KanbanCardDto> {
    requireCard(cardId);
    await requireRunner().stopRun(cardId);
    return buildCardDto(requireCard(cardId));
  },

  async queueCards(projectId: string, input: { cardIds?: string[]; column?: KanbanColumnKey }): Promise<{ queued: number }> {
    requireProject(projectId);
    const queued = await requireRunner().queueCards(projectId, { cardIds: input.cardIds, columnKey: input.column });
    return { queued };
  },

  /** What the agent is doing on a card right now, read from its live run. */
  getActivity(cardId: string): KanbanActivityDto {
    requireCard(cardId);
    const latest = [...kanbanDb.listCardSessions(cardId)].reverse().find((session) => session.session_exists);
    if (!latest) {
      return { running: false, sessionId: null, steps: [] };
    }
    return {
      running: busyReader?.(latest.session_id) ?? false,
      sessionId: latest.session_id,
      steps: activityReader?.(latest.session_id) ?? [],
    };
  },

  getConnector(projectId: string): KanbanConnectorDto | null {
    requireProject(projectId);
    const row = kanbanDb.getConnector(projectId);
    return row ? toConnectorDto(row) : null;
  },

  saveConnector(projectId: string, input: { type: string; config: Record<string, unknown>; secret?: string; enabled: boolean }): KanbanConnectorDto {
    requireProject(projectId);
    if (!input.secret && !kanbanDb.getConnector(projectId)?.secret) {
      throw new AppError('Le token API est requis.', { code: 'KANBAN_CONNECTOR_INVALID', statusCode: 400 });
    }
    return toConnectorDto(kanbanDb.saveConnector({ projectId, ...input }));
  },

  /** Unlinks the tracker. Imported cards stay on the board as plain cards. */
  deleteConnector(projectId: string): void {
    requireProject(projectId);
    kanbanDb.deleteConnector(projectId);
  },

  async testConnector(projectId: string, input: { type: string; config: Record<string, unknown>; secret?: string }) {
    requireProject(projectId);
    return requireSync().testConnection(projectId, input);
  },

  async syncConnector(projectId: string) {
    requireProject(projectId);
    return requireSync().syncProject(projectId);
  },

  /** Starts the agent that turns a request into cards on this board. */
  async startPlanning(projectId: string, input: { prompt: string; model: string | null; attachments: unknown[]; userId: number | null }) {
    requireProject(projectId);
    return requireRunner().startPlanning(projectId, input);
  },

  listPlans(projectId: string) {
    requireProject(projectId);
    return agentRunner?.listPlans(projectId) ?? [];
  },

  /** What the agent of any conversation is doing right now (planning runs have no card). */
  getSessionActivity(sessionId: string): KanbanActivityDto {
    return {
      running: busyReader?.(sessionId) ?? false,
      sessionId,
      steps: activityReader?.(sessionId) ?? [],
    };
  },

  /** Where each finished card's work stands against its merge target, for the board's badges. */
  async getMergeStates(projectId: string) {
    requireProject(projectId);
    return requireMerge().getBoardStates(projectId);
  },

  /** The card's merge panel; `source`/`target` preview another pair than the remembered one. */
  async getMergeInfo(cardId: string, input: { source: string | null; target: string | null }) {
    requireCard(cardId);
    return requireMerge().getCardInfo(cardId, input);
  },

  /** Merges the card's branch into `target`, or launches its agent on the conflicts. */
  async mergeCard(cardId: string, input: { source: string | null; target: string; push: boolean; userId: number | null }) {
    requireCard(cardId);
    const result = await requireMerge().mergeCard(cardId, input);
    return { ...result, card: buildCardDto(requireCard(cardId)) };
  },

  /** Ids of the conversations linked to any card (the sidebar hides them unless asked). */
  listLinkedSessionIds(): string[] {
    return kanbanDb.listLinkedSessionIds();
  },

  /**
   * Cards whose agent is working (or paused by a usage limit) across every project,
   * with their project's name: the iOS app starts a Live Activity for each one.
   */
  listRunningCards(): Array<KanbanCardDto & { projectName: string }> {
    const rows = [...kanbanDb.listCardsByAgentStatus('running'), ...kanbanDb.listCardsByAgentStatus('blocked')];
    return rows.map((card) => {
      return { ...buildCardDto(card), projectName: projectDisplayName(projectsDb.getProjectById(card.project_id)) };
    });
  },

  /** The card a conversation was opened from, so the chat can link back to it. */
  findCardBySession(sessionId: string): KanbanCardDto | null {
    const card = kanbanDb.findCardBySession(sessionId);
    return card ? buildCardDto(card) : null;
  },
};

/** Installs the agent runner; called once by the Kanban module's initializer at boot. */
export function setKanbanAgentRunner(runner: KanbanAgentRunner | null): void {
  agentRunner = runner;
}

/**
 * Installs the tracker sync and the live-run readers; called once by the
 * Kanban module's initializer at boot (tests install fakes).
 */
export function setKanbanRuntime(runtime: {
  sync: KanbanSyncService | null;
  readActivity?: ((sessionId: string) => KanbanActivityDto['steps']) | null;
  isSessionBusy?: ((sessionId: string) => boolean) | null;
  merge?: KanbanMergeService | null;
}): void {
  syncService = runtime.sync;
  mergeService = runtime.merge ?? null;
  activityReader = runtime.readActivity ?? null;
  busyReader = runtime.isSessionBusy ?? null;
}
