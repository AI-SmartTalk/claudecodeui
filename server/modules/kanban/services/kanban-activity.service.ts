import { kanbanDb, projectVisitsDb, projectsDb } from '@/modules/database/index.js';
import type { KanbanAgentStatus, KanbanCardRow, KanbanColumnKey } from '@/modules/database/index.js';
import { kanbanService } from '@/modules/kanban/services/kanban.service.js';
import { excerptText, isoToSqliteDate, projectDisplayName, sqliteDateToIso } from '@/shared/utils.js';

/** What happened on a card, as told by the global activity feed. */
type KanbanActivityKind =
  | 'created'
  | 'agent_started'
  | 'agent_finished'
  | 'ai_test'
  | 'to_test'
  | 'done'
  | 'failed'
  | 'merged'
  | 'deployed'
  | 'commented';

type KanbanActivityEvent = {
  /** Stable key (kind, card, instant) so a polling client can de-duplicate. */
  id: string;
  projectId: string;
  projectName: string;
  cardId: string;
  cardTitle: string;
  kind: KanbanActivityKind;
  /** ISO-8601 UTC instant of the event. */
  at: string;
  summary: string;
};

type KanbanActivityFeed = {
  /** ISO-8601 lower bound that was applied; null = none. */
  since: string | null;
  events: KanbanActivityEvent[];
  /** True when older events matched but were cut by `limit`. */
  hasMore: boolean;
};

type KanbanProjectRunningAgent = {
  cardId: string;
  title: string;
  column: KanbanColumnKey;
  agentStatus: KanbanAgentStatus;
  /** The most recent step of its live conversation; null when nothing is known. */
  lastAction: { label: string; detail: string | null; at: string | null } | null;
  /** ISO-8601 instant the card entered its column (elapsed time on the galaxy's mini board). */
  since: string | null;
};

type KanbanProjectToTestCard = {
  cardId: string;
  title: string;
  /** `ai_test` (the agent checks its own work) or `review` (ready for the user to test). */
  column: 'ai_test' | 'review';
  /** ISO-8601 instant the card entered its column (elapsed time on the galaxy's mini board). */
  since: string | null;
};

type KanbanProjectScheduledCard = {
  cardId: string;
  title: string;
  /** ISO-8601 instant the card goes to « À faire » on its own. */
  scheduledAt: string;
};

type KanbanProjectOverview = {
  projectId: string;
  projectName: string;
  projectPath: string;
  isStarred: boolean;
  /** « Pilote auto » of the board: the galaxy sets the planet's ships orbiting (parked when off). */
  autopilot: boolean;
  counts: Record<KanbanColumnKey, number>;
  total: number;
  running: KanbanProjectRunningAgent[];
  /** Cards in « Test IA » then « À tester », for the galaxy's secondary row under « En cours ». */
  toTest: KanbanProjectToTestCard[];
  /** Cards scheduled to go to « À faire », soonest first (the galaxy shows them discreetly). */
  scheduled: KanbanProjectScheduledCard[];
  /** ISO-8601 instant of the last change on any card of the board; null for an empty board. */
  lastActivityAt: string | null;
  /** Events of the last `RECENT_WINDOW_DAYS` days: how busy the project is (the planet's size). */
  recentEventCount: number;
  /** When the user last opened the project's home (ISO-8601); null if never. */
  lastSeenAt: string | null;
};

type KanbanOverview = {
  generatedAt: string;
  projects: KanbanProjectOverview[];
};

/** Default and maximum number of events the feed returns. */
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const SUMMARY_LENGTH = 140;
const RECENT_WINDOW_DAYS = 7;
const COLUMN_KEYS: KanbanColumnKey[] = ['backlog', 'todo', 'in_progress', 'ai_test', 'review', 'done'];

/** System comments written by the agent runner and the merge service (see kanban-agent / kanban-merge). */
const FAILURE_COMMENT_PREFIX = 'Échec de l\'agent';
const MERGE_COMMENT_PREFIX = 'Fusionnée';
const PUSHED_MARKER = 'poussée sur';

type ProjectInfo = { id: string; name: string; path: string; isStarred: boolean };
type CardContext = { card: KanbanCardRow; project: ProjectInfo };

function isAfter(date: string | null, sinceSql: string | null): date is string {
  return date !== null && (sinceSql === null || date > sinceSql);
}

function summarize(text: string | null | undefined, fallback: string): string {
  return excerptText(text ?? '', SUMMARY_LENGTH) ?? fallback;
}

/** Every card of every active (non-archived) project, with its project's display name. */
function loadActiveCards(): { projects: ProjectInfo[]; cards: Map<string, CardContext> } {
  const projects: ProjectInfo[] = [];
  const cards = new Map<string, CardContext>();
  for (const row of projectsDb.getProjectPaths()) {
    const project = { id: row.project_id, name: projectDisplayName(row), path: row.project_path, isStarred: Boolean(row.isStarred) };
    projects.push(project);
    for (const card of kanbanDb.listCards(row.project_id)) cards.set(card.id, { card, project });
  }
  return { projects, cards };
}

/**
 * The events are deduced from what is already stored (like the per-project
 * digest): card creation, its current column and `column_changed_at`, linked
 * conversations (one per agent run), `merged_at`, and the comment thread (agent
 * replies, user comments, and the runner's / merge service's system notes). A
 * column move is only known for the column the card is in now.
 */
function collectEvents(cards: Map<string, CardContext>, sinceSql: string | null): KanbanActivityEvent[] {
  const events: KanbanActivityEvent[] = [];
  const push = (context: CardContext, kind: KanbanActivityKind, at: string, summary: string) => {
    const iso = sqliteDateToIso(at);
    events.push({
      id: `${kind}:${context.card.id}:${iso}`,
      projectId: context.project.id,
      projectName: context.project.name,
      cardId: context.card.id,
      cardTitle: context.card.title,
      kind,
      at: iso,
      summary,
    });
  };

  const cardsWithFailureNote = new Set<string>();
  for (const comment of kanbanDb.listCommentsSince(sinceSql)) {
    const context = cards.get(comment.card_id);
    if (!context) continue;
    if (comment.author === 'agent') {
      push(context, 'agent_finished', comment.created_at, summarize(comment.body, 'L\'agent a répondu.'));
    } else if (comment.author === 'user') {
      push(context, 'commented', comment.created_at, summarize(comment.body, 'Nouveau commentaire.'));
    } else if (comment.body.startsWith(FAILURE_COMMENT_PREFIX)) {
      cardsWithFailureNote.add(comment.card_id);
      push(context, 'failed', comment.created_at, summarize(comment.body, 'Échec de l\'agent.'));
    } else if (comment.body.startsWith(MERGE_COMMENT_PREFIX) && comment.body.includes(PUSHED_MARKER)) {
      push(context, 'deployed', comment.created_at, summarize(comment.body, 'Fusionnée et poussée.'));
    }
  }

  for (const start of kanbanDb.listCardSessionStartsSince(sinceSql)) {
    const context = cards.get(start.card_id);
    if (context) push(context, 'agent_started', start.created_at, 'Agent démarré.');
  }

  for (const context of cards.values()) {
    const { card } = context;
    if (isAfter(card.created_at, sinceSql)) push(context, 'created', card.created_at, 'Carte créée.');
    // Legacy rows predate `column_changed_at`; their last update is the best date available.
    const movedAt = card.column_changed_at ?? card.updated_at;
    if (isAfter(movedAt, sinceSql)) {
      if (card.column_key === 'ai_test') push(context, 'ai_test', movedAt, 'Passée en Test IA : l\'agent vérifie son travail.');
      if (card.column_key === 'review') push(context, 'to_test', movedAt, 'Prête : à tester.');
      if (card.column_key === 'done') push(context, 'done', movedAt, 'Terminée.');
    }
    // A failure without the runner's note (older rows, or a failure outside a run).
    if (card.agent_status === 'failed' && !cardsWithFailureNote.has(card.id) && isAfter(card.updated_at, sinceSql)) {
      push(context, 'failed', card.updated_at, summarize(card.agent_error, 'Échec de l\'agent.'));
    }
    const mergedAt = card.merged_at ?? card.updated_at;
    if (card.merge_status === 'merged' && isAfter(mergedAt, sinceSql)) {
      push(context, 'merged', mergedAt, card.merge_target ? `Fusionnée dans ${card.merge_target}.` : 'Fusionnée.');
    }
  }

  // Newest first; ties keep a stable order so pages don't shuffle between polls.
  return events.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
}

function latestDate(card: KanbanCardRow): string {
  return [card.created_at, card.updated_at, card.column_changed_at, card.merged_at]
    .filter((date): date is string => Boolean(date))
    .reduce((latest, date) => (date > latest ? date : latest));
}

function columnSinceOf(card: KanbanCardRow): string | null {
  const date = card.column_changed_at ?? card.updated_at ?? card.created_at;
  return date ? sqliteDateToIso(date) : null;
}

function runningAgentOf(card: KanbanCardRow): KanbanProjectRunningAgent {
  let lastAction: KanbanProjectRunningAgent['lastAction'] = null;
  try {
    const step = kanbanService.getActivity(card.id).steps[0];
    if (step) lastAction = { label: step.label, detail: step.detail, at: step.at };
  } catch {
    // The card vanished between the two reads: no action to show.
  }
  return { cardId: card.id, title: card.title, column: card.column_key, agentStatus: card.agent_status, lastAction, since: columnSinceOf(card) };
}

// Consumed by the Kanban routes (GET /activity, GET /overview): the iOS galaxy home.
export const kanbanActivityService = {
  /** The latest events of every active project, newest first, after `since` (ISO) when given. */
  listActivity(input: { since: string | null; limit: number | null }): KanbanActivityFeed {
    const limit = Math.min(Math.max(input.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
    const sinceSql = input.since ? isoToSqliteDate(input.since) : null;
    const events = collectEvents(loadActiveCards().cards, sinceSql);
    return {
      since: input.since ? new Date(input.since).toISOString() : null,
      events: events.slice(0, limit),
      hasMore: events.length > limit,
    };
  },

  /**
   * One entry per active project for the galaxy: column counts, working agents
   * with their last step, last activity and favourite flag. Favourites come
   * first, then the most recently active.
   */
  getOverview(userId: number | null, now: Date = new Date()): KanbanOverview {
    const { projects, cards } = loadActiveCards();
    const recentSince = isoToSqliteDate(new Date(now.getTime() - RECENT_WINDOW_DAYS * 86_400_000).toISOString());
    const recentCounts = new Map<string, number>();
    for (const event of collectEvents(cards, recentSince)) {
      recentCounts.set(event.projectId, (recentCounts.get(event.projectId) ?? 0) + 1);
    }

    const overviews = projects.map((project): KanbanProjectOverview => {
      const projectCards = [...cards.values()].filter((context) => context.project.id === project.id).map((context) => context.card);
      const counts = Object.fromEntries(COLUMN_KEYS.map((key) => [key, 0])) as Record<KanbanColumnKey, number>;
      let lastActivity: string | null = null;
      for (const card of projectCards) {
        counts[card.column_key] += 1;
        const latest = latestDate(card);
        if (!lastActivity || latest > lastActivity) lastActivity = latest;
      }
      return {
        projectId: project.id,
        projectName: project.name,
        projectPath: project.path,
        isStarred: project.isStarred,
        autopilot: Boolean(kanbanDb.getBoard(project.id).autopilot),
        counts,
        total: projectCards.length,
        running: projectCards
          .filter((card) => card.agent_status === 'running' || card.agent_status === 'blocked')
          .map(runningAgentOf),
        toTest: projectCards
          .filter((card) => card.column_key === 'ai_test' || card.column_key === 'review')
          .sort((a, b) => Number(b.column_key === 'ai_test') - Number(a.column_key === 'ai_test'))
          .map((card) => ({ cardId: card.id, title: card.title, column: card.column_key as 'ai_test' | 'review', since: columnSinceOf(card) })),
        scheduled: projectCards
          .filter((card): card is typeof card & { scheduled_at: string } => Boolean(card.scheduled_at))
          .sort((a, b) => a.scheduled_at.localeCompare(b.scheduled_at))
          .map((card) => ({ cardId: card.id, title: card.title, scheduledAt: card.scheduled_at })),
        lastActivityAt: lastActivity ? sqliteDateToIso(lastActivity) : null,
        recentEventCount: recentCounts.get(project.id) ?? 0,
        lastSeenAt: userId === null ? null : projectVisitsDb.getLastSeenAt(userId, project.id),
      };
    });

    overviews.sort((a, b) => Number(b.isStarred) - Number(a.isStarred)
      || (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? '')
      || a.projectName.localeCompare(b.projectName));
    return { generatedAt: now.toISOString(), projects: overviews };
  },
};
