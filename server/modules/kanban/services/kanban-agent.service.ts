import { kanbanDb } from '@/modules/database/index.js';
import type {
  KanbanBoardRow,
  KanbanCardRow,
  KanbanColumnKey,
  KanbanCommentRow,
  KanbanRunOrigin,
} from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

import { createPracticeRunner, practice } from './project-practice.service.js';

/**
 * How a finished run really ended, read from its event stream. A provider
 * reports most failures (including a usage limit) as events rather than by
 * throwing, so the turn's own promise resolves as if all went well.
 */
export type KanbanRunOutcome = {
  /** Final assistant event, available before the transcript has been indexed. */
  finalReply?: string;
  /** The run failed (non-zero exit, error event); null when it completed. */
  error: string | null;
  /** Set when the failure is the provider's usage limit; `resetAt` is ISO 8601 or null when unknown. */
  usageLimit: { resetAt: string | null; message: string } | null;
};

/** Used by the Kanban runtime to classify provider events before advancing a card. */
export function readKanbanRunOutcome(events: Array<{
  kind: string; content?: unknown; text?: unknown; role?: string; exitCode?: number; aborted?: boolean;
}>): KanbanRunOutcome {
  const errors: string[] = [];
  let finalReply: string | null = null;
  let complete: (typeof events)[number] | undefined;
  let sawError = false;
  for (const event of events) {
    if (event.kind === 'error') {
      sawError = true;
      const message = event.content ?? event.text;
      if (typeof message === 'string' && message.trim()) errors.push(message.trim().slice(0, 2000));
    } else if (event.kind === 'text' && event.role === 'assistant' && typeof event.content === 'string') {
      finalReply = event.content;
    } else if (event.kind === 'complete') {
      complete = event;
    }
  }
  // Resolving the provider promise is not proof of success. Abort, missing
  // completion and error-only streams must never hand work over for testing.
  const failed = sawError || !complete || complete.aborted === true || complete.exitCode !== 0;
  return {
    error: failed ? (errors.at(-1) ?? (complete?.aborted
      ? 'Session interrompue avant la fin du travail.'
      : "L'agent ne s'est pas terminé avec succès.")) : null,
    ...(finalReply && !failed ? { finalReply } : {}),
    usageLimit: detectUsageLimit({ errors, finalReply, failed }, new Date()),
  };
}

/**
 * Everything the agent runner needs from the rest of the app, injected so the
 * card lifecycle can be tested without a provider, a socket or a transcript.
 */
export type KanbanAgentDependencies = {
  /** Runs one turn on a session with no client attached; resolves when it settles. */
  runTurn(input: {
    sessionId: string;
    userId: number | null;
    content: string;
    options: Record<string, unknown>;
  }): Promise<{ started: boolean; error: string | null }>;
  /** Aborts the session's current run, if any. */
  abortSession(sessionId: string): Promise<boolean>;
  isSessionBusy(sessionId: string): boolean;
  sessionExists(sessionId: string): boolean;
  /** Allocates an app session in the project, the same way the chat's "new session" does. */
  createSession(provider: string, projectPath: string, title: string): string;
  /** The model a new conversation of this provider starts on (Settings > default model). */
  getDefaultModel(provider: string): Promise<string | null>;
  /** The agent's final words in the session, used as its comment on the card. */
  readLastAssistantMessage(sessionId: string): Promise<string | null>;
  getProjectPath(projectId: string): string | null;
  /** Mirrors a column change made by the runner to the card's external ticket, if any. */
  onCardMoved?(cardId: string, column: KanbanColumnKey): void;
  /** Mirrors the agent's final reply to the card's external ticket, if any. */
  onAgentReply?(cardId: string, body: string): void;
  /** How the run that just settled ended; absent = trust the turn's own result. */
  readRunOutcome?(sessionId: string): KanbanRunOutcome;
  /**
   * The branch checked out in the project once a run is over, recorded as the
   * card's work branch so the board can tell whether it was merged. Null when
   * unknown (not a git repository, detached HEAD).
   */
  readWorkBranch?(projectPath: string): Promise<string | null>;
  /** The clock, injectable for tests. */
  now?(): Date;
};

/** What a run was asked to do. */
type StartRunOptions = {
  userId: number | null;
  /** Start a fresh conversation even when the card already has one. */
  newSession?: boolean;
  /**
   * The message to send instead of the brief or follow-up built from the card
   * (the merge service's conflict-resolution instructions). Pending comments
   * are still appended so none is lost.
   */
  prompt?: string;
  /**
   * This run is the agent's self-check of work it just finished: the card
   * stays in "AI check" while it runs and only reaches "to test" afterwards.
   */
  verification?: boolean;
  /** Column before a manual move or the automatic AI check. */
  previousColumn?: KanbanColumnKey;
  /**
   * Who asks for the run: `manual` (default: the user, the mascot, a route)
   * runs right away in parallel with the project's other cards, within the
   * board's cap; `autopilot` is the board's queue, one card at a time.
   */
  startedBy?: KanbanRunOrigin;
  /**
   * The run continues the card's previous one (its AI check, pending comments)
   * or the caller already checked the cap: it keeps the card's origin and is
   * never refused by the parallel cap, so finished work is not left stranded.
   */
  continuation?: boolean;
};

/** How many agents of one project may run at once when the board sets no cap. */
const DEFAULT_MAX_PARALLEL_AGENTS = 4;

/** Bounds of the cap a board may set (validated by the settings route). */
export const MAX_PARALLEL_AGENTS_RANGE = { min: 1, max: 20 } as const;

/**
 * The board's effective cap on agents running at once. Consumed by the Kanban
 * service (board settings DTO) and by the runner itself.
 */
export function maxParallelAgentsOf(board: KanbanBoardRow): number {
  const cap = board.max_parallel_agents;
  return typeof cap === 'number' && Number.isInteger(cap) && cap >= MAX_PARALLEL_AGENTS_RANGE.min
    ? Math.min(cap, MAX_PARALLEL_AGENTS_RANGE.max)
    : DEFAULT_MAX_PARALLEL_AGENTS;
}

/** Cards started by hand run in parallel; anything else (queue, autopilot, legacy NULL) is the queue's one card. */
function isManualRun(card: KanbanCardRow): boolean {
  return card.started_by === 'manual';
}

/** Columns where the agent is at work; a failed run restores its launch column. */
const WORKING_COLUMNS = new Set<KanbanColumnKey>(['in_progress', 'ai_test']);

/**
 * The instruction of the self-check run. The human only gets the card once
 * this pass is over, so it insists on really being finished (proofs attached,
 * nothing left running) rather than on announcing it.
 */
function buildVerificationPrompt(card: KanbanCardRow): string {
  return [
    `Phase de test IA sur la carte « ${card.title} ». Personne ne la testera avant que cette phase soit terminée.`,
    '',
    '1. Relis la demande de la carte et vérifie que tout est réellement fait, pas seulement annoncé.',
    '2. Lance toi-même les vérifications (tests, typecheck, lint, build, rendu réel si l\'interface change) et corrige ce qui échoue.',
    `3. Si le résultat se voit, vérifie que des captures À JOUR sont jointes avec \`kanban_comment\` (\`card\` = « ${card.id} », \`files\`) ; refais-les sinon.`,
    '4. Assure-toi que le commit et le push sont faits et qu\'aucune tâche de fond ou attente (déploiement, génération, mise à jour d\'écran…) n\'est encore en cours.',
    '',
    'Quand tout est vraiment prêt, termine par un court résumé final et les étapes précises pour tester. Si quelque chose ne peut pas être terminé, dis-le clairement dans ce résumé.',
  ].join('\n');
}

/** Tools the planning agent may not use: it reads the code and fills the board, it does not change files. */
const PLANNER_DISALLOWED_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];

/** Planning runs remembered per project for the board's "preparing" strip. */
const MAX_PLANS_PER_PROJECT = 5;

/** A planning run the board shows while (and shortly after) it works. */
type KanbanPlan = { sessionId: string; prompt: string; startedAt: string };

/**
 * The planning agent's instructions. It explores the project read-only and
 * creates the cards through the `cloudcli-kanban` MCP tools, so they show up on
 * the board as it goes.
 */
function buildPlanningPrompt(request: string): string {
  return [
    'Tu prépares les cartes du tableau Kanban de ce projet à partir de cette demande :',
    '',
    request.trim(),
    '',
    '## Comment procéder',
    '',
    '1. Explore le code du projet pour comprendre ce qui est concerné. Lecture seule : ne modifie, ne crée et ne supprime aucun fichier, et ne lance aucune commande qui change l\'état du projet.',
    '2. Consulte les cartes existantes avec l\'outil `kanban_list_cards` (serveur MCP `cloudcli-kanban`) pour ne pas créer de doublon ; complète plutôt une carte existante avec `kanban_update_card` ou `kanban_comment`.',
    '3. Découpe le travail en cartes indépendantes, chacune réalisable par un agent en une seule session. Crée chaque carte avec `kanban_create_card` dans la colonne `backlog`.',
    '4. Décris chaque carte en markdown avec ces sections : **Contexte**, **À faire**, **Critères d\'acceptation**, **Comment tester**, **Fichiers concernés** (chemins réels du projet). Un schéma Mermaid est bienvenu s\'il clarifie.',
    '5. Termine par un court récapitulatif des cartes créées ou modifiées.',
    '',
    'Si les outils `kanban_*` ne sont pas disponibles, dis-le clairement et rédige les cartes dans ta réponse à la place.',
  ].join('\n');
}

/** Longest agent reply copied onto the card; the full one is in the conversation. */
const MAX_AGENT_COMMENT_LENGTH = 8000;

/** How often the runner looks after autopilot and paused boards (new "to do" cards, a pause that ended). */
const AUTOPILOT_TICK_MS = 30_000;

/** When a usage limit gives no reset time, the blocked cards are retried after this long. */
const USAGE_LIMIT_FALLBACK_RETRY_MS = 30 * 60_000;

/** Phrases only a usage-limit notice uses: safe to look for even in the agent's own last words. */
const STRONG_USAGE_LIMIT_PATTERN = /usage limit reached|hit your (?:usage )?limit|limit reached\s*[·∙•|-]?\s*resets|out of (?:extra )?usage|credit balance is too low/i;
/** Broader phrases, trusted only in the error events of a failed run: a reply may legitimately talk about rate limits. */
const WEAK_USAGE_LIMIT_PATTERN = /rate.?limit|quota|insufficient.?credit|too many requests|\b429\b/i;
/** A reply longer than this is the agent talking, not a limit notice. */
const MAX_LIMIT_NOTICE_LENGTH = 400;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The wall-clock fields of `date` in `timeZone` (the server's zone when undefined or unknown). */
function wallClock(date: Date, timeZone: string | undefined) {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
    });
  } catch {
    format = new Intl.DateTimeFormat('en-US', {
      hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
    });
  }
  const parts = Object.fromEntries(format.formatToParts(date).map((part) => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month) - 1, day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute) };
}

/**
 * Reads the reset time out of a limit notice: `…limit reached|1765540800`
 * (epoch), or `resets 3pm`, `resets 10:30pm (Europe/Paris)`, `resets Dec 14,
 * 3pm`. The wall time is turned into an instant by its distance from the
 * current wall time in that zone, which sidesteps zone-offset arithmetic.
 */
function parseResetTime(text: string, now: Date): string | null {
  const epoch = /limit reached\|(\d{10,13})/i.exec(text);
  if (epoch) {
    const value = Number(epoch[1]);
    return new Date(epoch[1].length > 10 ? value : value * 1000).toISOString();
  }
  const match = /resets?\s+(?:at\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i.exec(text);
  if (!match) {
    return null;
  }
  const [, monthName, dayText, hourText, minuteText, meridiem, zone] = match;
  let hour = Number(hourText);
  if (meridiem) {
    hour = (hour % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0);
  }
  const minute = minuteText ? Number(minuteText) : 0;
  if (hour > 23 || minute > 59) {
    return null;
  }
  const current = wallClock(now, zone?.trim());
  const currentWall = Date.UTC(current.year, current.month, current.day, current.hour, current.minute);
  const monthIndex = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : -1;
  let targetWall: number;
  if (monthIndex >= 0 && dayText) {
    targetWall = Date.UTC(current.year, monthIndex, Number(dayText), hour, minute);
    if (targetWall <= currentWall) {
      targetWall = Date.UTC(current.year + 1, monthIndex, Number(dayText), hour, minute);
    }
  } else {
    targetWall = Date.UTC(current.year, current.month, current.day, hour, minute);
    if (targetWall <= currentWall) {
      targetWall += 24 * 60 * 60_000;
    }
  }
  return new Date(now.getTime() + (targetWall - currentWall)).toISOString();
}

/**
 * Tells whether a run stopped on the provider's usage limit, from its error
 * events and its final reply, and when the limit resets.
 *
 * Used by the Kanban module to classify a finished card run: a limit blocks
 * the card and pauses the board instead of failing the card.
 */
export function detectUsageLimit(
  input: { errors: string[]; finalReply: string | null; failed: boolean },
  now: Date,
): { resetAt: string | null; message: string } | null {
  const candidates = input.errors.filter((text) => (
    STRONG_USAGE_LIMIT_PATTERN.test(text) || (input.failed && WEAK_USAGE_LIMIT_PATTERN.test(text))
  ));
  const reply = input.finalReply?.trim() ?? '';
  if (reply && reply.length <= MAX_LIMIT_NOTICE_LENGTH && STRONG_USAGE_LIMIT_PATTERN.test(reply)) {
    candidates.push(reply);
  }
  if (candidates.length === 0) {
    return null;
  }
  const resetAt = candidates.map((text) => parseResetTime(text, now)).find(Boolean) ?? null;
  return { resetAt, message: candidates[0].trim().slice(0, 500) };
}

/** Whether a board is paused right now (a past deadline counts as no longer paused). */
function isBoardPaused(board: KanbanBoardRow, now: Date): boolean {
  return Boolean(board.paused_until) && Date.parse(board.paused_until as string) > now.getTime();
}

function formatResumeTime(iso: string): string {
  return new Date(iso).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
}

function readAttachments(raw: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function describeComments(comments: KanbanCommentRow[]): string {
  return comments
    .map((comment) => `- ${comment.body.trim() || '(pièce jointe)'}`)
    .join('\n');
}

/**
 * The first message of a card's conversation. It carries the whole card, and
 * the closing instructions are what make the reply usable as the card's
 * "what to test" comment.
 */
function buildBriefPrompt(
  card: KanbanCardRow,
  comments: KanbanCommentRow[],
  context: { autopilot: boolean; resumed: boolean } = { autopilot: false, resumed: false },
): string {
  const sections = [
    `Tu travailles sur la carte Kanban « ${card.title} » de ce projet.`,
  ];
  if (context.resumed) {
    sections.push(
      'Une tentative précédente sur cette carte a été interrompue (limite d\'usage du fournisseur ou redémarrage). '
      + 'Regarde d\'abord l\'état du dépôt et de cette conversation, et reprends là où le travail s\'était arrêté plutôt que de tout recommencer.',
    );
  }
  if (card.description.trim()) {
    sections.push(`## Description\n\n${card.description.trim()}`);
  }
  if (comments.length > 0) {
    sections.push(`## Commentaires\n\n${describeComments(comments)}`);
  }
  sections.push(
    [
      '## Ce que j\'attends',
      '',
      'Réalise la tâche de bout en bout, de façon autonome : je ne suis pas là pour répondre aux questions.',
      'Si un point est ambigu, fais le choix le plus raisonnable et signale-le.',
      'Termine ta réponse par un court résumé : ce que tu as fait, puis les étapes précises pour que je teste.',
    ].join('\n'),
  );
  sections.push(
    [
      '## Preuves',
      '',
      'La carte arrivera dans « À tester » : je dois pouvoir juger sans relancer le projet.',
      'Dès que le changement se voit (interface, jeu, rendu, page web), prends une ou plusieurs captures d\'écran du résultat avec les outils dont tu disposes (navigateur, simulateur, banc de test, capture du jeu).',
      `Joins-les à la carte avec l'outil \`kanban_comment\` : \`card\` = « ${card.id} », \`body\` = une ligne par capture qui dit ce qu'elle montre, \`files\` = les chemins absolus des images.`,
      'Si rien ne peut se voir (refactor, back-end), joins plutôt la sortie des tests ou de la commande qui prouve que ça marche.',
    ].join('\n'),
  );
  sections.push(
    [
      '## Fichiers à écouter ou à voir',
      '',
      MEDIA_LINK_HINT,
    ].join('\n'),
  );
  if (context.autopilot) {
    sections.push(
      [
        '## Livraison',
        '',
        'Le tableau est en pilote automatique : personne ne valide pendant que tu travailles. À la fin, la carte passera en « À tester » avec ton résumé et tes preuves.',
        'Une fois la tâche réalisée, applique le processus de fin de tâche défini par les instructions du projet (CLAUDE.md, AGENTS.md) : vérifications de qualité, commit, push.',
        'Ne traite que cette carte : les autres seront confiées à d\'autres conversations.',
      ].join('\n'),
    );
  }
  return sections.join('\n\n');
}

// Tells the agent that chat renders project audio/video/image files inline, so
// it links them instead of copying them anywhere (the user listens from the iPhone app).
const MEDIA_LINK_HINT =
  'Le chat sait lire les fichiers du projet : si ton travail produit ou modifie un son, une musique, une vidéo ou une image que je dois écouter ou voir, ne les copie nulle part et ne les décris pas seulement. Mets dans ta réponse finale un lien markdown vers le fichier, avec son chemin relatif à la racine du projet (ex. `[Nouvelle musique](assets/music/theme.mp3)` ; `![capture](docs/shot.png)` pour une image). Chaque fichier lié apparaît dans la section « Médias » de la carte avec un lecteur intégré (mp3, wav, m4a, ogg, flac, mp4, webm, mov…, les .ogg sont convertis pour l\'iPhone).';

/** A follow-up turn on a card's existing conversation, carrying the new comments. */
function buildFollowUpPrompt(card: KanbanCardRow, comments: KanbanCommentRow[]): string {
  if (comments.length === 0) {
    return `Reprends le travail sur la carte « ${card.title} » là où tu t'étais arrêté. Termine par un court résumé et les étapes pour tester, et joins tes captures avec \`kanban_comment\` (\`card\` = « ${card.id} », \`files\`) si le résultat se voit. ${MEDIA_LINK_HINT}`;
  }
  return [
    `Nouveaux commentaires sur la carte « ${card.title} » :`,
    '',
    describeComments(comments),
    '',
    'Prends-les en compte, puis termine par un court résumé et les étapes pour tester.',
    `Si le résultat se voit, joins de nouvelles captures avec \`kanban_comment\` (\`card\` = « ${card.id} », \`files\`).`,
    MEDIA_LINK_HINT,
  ].join('\n');
}

/**
 * Creates the runner that launches agents on kanban cards.
 *
 * Consumed by the Kanban service (routes) and started by the server at boot.
 * The card is the source of truth for what was asked: `agent_status` moves
 * idle/queued → running → idle (column: review, where the author tests
 * it), failed (column: todo) or blocked (usage limit, column: todo), and
 * every transition back from running is conditional on the card still being
 * running, so a stop or a newer run is never overwritten by a late settle.
 *
 * On an autopilot board the "to do" column is the work queue: whenever none
 * of the queue's cards runs, the next one is started, top of the column first.
 * Cards started by hand (moved to "in progress", run button, mascot) run at
 * once, in parallel with the queue and each other, up to the board's cap.
 * A usage limit pauses the board until the limit resets; the blocked card is
 * then resumed first, in its own conversation.
 */
export function createKanbanAgentRunner(dependencies: KanbanAgentDependencies) {
  const now = () => dependencies.now?.() ?? new Date();
  /** The autopilot timer; null when the loop is not started (tests, before boot). */
  let tick: ReturnType<typeof setInterval> | null = null;
  /** Recent planning runs per project, newest first (in memory: they are only a progress strip). */
  const plans = new Map<string, KanbanPlan[]>();

  /** Notifies the sync hook when a transition actually moved the card. */
  function notifyMove(cardId: string, before: KanbanColumnKey, after: KanbanColumnKey | undefined): void {
    if (after && after !== before) {
      dependencies.onCardMoved?.(cardId, after);
    }
  }

  /** Projects whose queue is being advanced right now, so two settles cannot both start the next card. */
  const pumping = new Set<string>();

  async function resolveSession(card: KanbanCardRow, projectPath: string, newSession: boolean) {
    const linked = kanbanDb.listCardSessions(card.id);
    const latest = linked.at(-1);
    // A session's provider is fixed for life: a card switched to another
    // provider needs a new conversation.
    const reusable = !newSession
      && latest
      && (latest.session_provider ?? card.provider) === card.provider
      && dependencies.sessionExists(latest.session_id);
    if (reusable) {
      return { sessionId: latest.session_id, isNew: false };
    }
    const sessionId = dependencies.createSession(card.provider, projectPath, card.title);
    kanbanDb.linkSession(card.id, sessionId);
    return { sessionId, isNew: true };
  }

  async function settle(
    cardId: string,
    sessionId: string,
    claimed: KanbanCommentRow[],
    result: { started: boolean; error: string | null },
    userId: number | null,
    previousColumn: KanbanColumnKey,
  ): Promise<void> {
    const card = kanbanDb.getCard(cardId);
    if (!card) {
      return;
    }

    let outcome: KanbanRunOutcome = { error: null, usageLimit: null };
    if (result.started && dependencies.readRunOutcome) {
      try {
        outcome = dependencies.readRunOutcome(sessionId);
      } catch {
        // An unreadable outcome cannot authorize a move to testing.
        outcome.error = "Impossible de vérifier le résultat de la session.";
      }
    }
    if (outcome.usageLimit) {
      blockForUsageLimit(card, sessionId, outcome.usageLimit, previousColumn);
      return;
    }
    if (result.started && !result.error && outcome.error) {
      result = { started: true, error: outcome.error };
    }

    let needsCheck = true;
    if (result.started && !result.error && card.column_key === 'in_progress') {
      try {
        const path = dependencies.getProjectPath(card.project_id);
        if (path) needsCheck = practice.needsCheck(path);
      } catch (error) {
        result.error = (error as Error).message;
      }
    }
    if (!result.started || result.error) {
      if (!result.started) {
        // Never reached the agent: the comments it was carrying are still owed.
        kanbanDb.releaseComments(claimed.map((comment) => comment.id));
      }
      const reason = result.error ?? 'L\'agent n\'a pas pu démarrer.';
      const failedColumn = WORKING_COLUMNS.has(card.column_key) ? previousColumn : undefined;
      const transitioned = kanbanDb.transitionAgentStatus(cardId, 'running', {
        agentStatus: 'failed',
        agentError: reason,
        columnKey: failedColumn,
      });
      if (transitioned) {
        notifyMove(cardId, card.column_key, failedColumn);
        kanbanDb.addComment({ cardId, author: 'system', body: `Échec de l'agent : ${reason}`, sessionId, delivered: true });
      }
      await pump(card.project_id);
      return;
    }

    // Finished work first goes through the agent's own check ("AI check"),
    // and only then lands in "to test", autopilot or not: the author tests
    // with the agent's summary and proofs, then moves it to done.
    const doneColumn = card.column_key === 'in_progress'
      ? needsCheck ? 'ai_test' as const : 'review' as const
      : card.column_key === 'ai_test' ? 'review' as const : undefined;
    const transitioned = kanbanDb.transitionAgentStatus(cardId, 'running', {
      agentStatus: 'idle',
      agentError: null,
      columnKey: doneColumn,
    });
    if (!transitioned) {
      // Stopped by the user, or superseded: whoever changed the state owns the card now.
      return;
    }
    notifyMove(cardId, card.column_key, doneColumn);
    await recordWorkBranch(card);

    let reply: string | null = null;
    try {
      reply = outcome.finalReply ?? await dependencies.readLastAssistantMessage(sessionId);
    } catch {
      // The card still moves on; the conversation link is there to read it.
    }
    if (reply?.trim()) {
      const body = reply.length > MAX_AGENT_COMMENT_LENGTH
        ? `${reply.slice(0, MAX_AGENT_COMMENT_LENGTH)}\n\n… (suite dans la conversation)`
        : reply;
      kanbanDb.addComment({ cardId, author: 'agent', body, sessionId, delivered: true });
      // The tracker hears the reply that hands the card over, not the one before the self-check.
      if (doneColumn !== 'ai_test') {
        dependencies.onAgentReply?.(cardId, reply);
      }
    }

    // A comment written while the agent worked is answered right away, in the same conversation.
    if (kanbanDb.hasUndeliveredUserComments(cardId)) {
      try {
        await startRun(cardId, { userId, startedBy: card.started_by ?? 'autopilot', continuation: true });
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[Kanban] Could not relaunch for pending comments', { cardId, error: message });
      }
    }
    if (doneColumn === 'ai_test') {
      try {
        await startRun(cardId, {
          userId,
          prompt: buildVerificationPrompt(card),
          verification: true,
          previousColumn: card.column_key,
          startedBy: card.started_by ?? 'autopilot',
          continuation: true,
        });
        return;
      } catch (error) {
        // A check that never started must not be presented as ready for testing.
        const message = error instanceof Error ? error.message : String(error);
        console.error('[Kanban] Could not start the AI check', { cardId, error: message });
        if (kanbanDb.updateCard(cardId, { columnKey: card.column_key, agentStatus: 'failed', agentError: message })) {
          notifyMove(cardId, 'ai_test', card.column_key);
        }
      }
    }
    await pump(card.project_id);
  }

  /** Remembers the branch the agent left its work on; best effort, a git failure never fails the card. */
  async function recordWorkBranch(card: KanbanCardRow): Promise<void> {
    const projectPath = dependencies.getProjectPath(card.project_id);
    if (!projectPath || !dependencies.readWorkBranch) {
      return;
    }
    // A merge run ends on the target branch: that is not where the card's work lives.
    if (card.merge_status === 'resolving') {
      return;
    }
    try {
      const branch = await dependencies.readWorkBranch(projectPath);
      // Ending on the branch the card merges into says nothing new: keep the known work branch.
      const isMergeTarget = Boolean(card.work_branch) && branch === card.merge_target;
      if (branch && !isMergeTarget) {
        kanbanDb.updateCard(card.id, { workBranch: branch });
      }
    } catch {
      // Not a repository, or git unavailable: the merge panel lets the user pick the branch.
    }
  }

  /**
   * A run stopped on the provider's usage limit: the card goes back to the top
   * of its previous column as blocked, and the whole board pauses until the limit resets
   * (every other card would hit the same wall). The timer resumes it then.
   * Agents already running on other cards are left alone: each one that hits
   * the limit blocks its own card, and the pause only stops new starts.
   */
  function blockForUsageLimit(card: KanbanCardRow, sessionId: string, limit: { resetAt: string | null; message: string }, previousColumn: KanbanColumnKey): void {
    const blockedColumn = WORKING_COLUMNS.has(card.column_key) ? previousColumn : undefined;
    const reason = `Limite d'usage du fournisseur atteinte : ${limit.message}`;
    const transitioned = kanbanDb.transitionAgentStatus(card.id, 'running', {
      agentStatus: 'blocked',
      agentError: reason,
      columnKey: blockedColumn,
    });
    if (!transitioned) {
      return;
    }
    notifyMove(card.id, card.column_key, blockedColumn);
    if (blockedColumn) {
      // Back at the top of the column: it is the next card to resume.
      const topPosition = Math.min(0, ...kanbanDb.listCards(card.project_id)
        .filter((candidate) => candidate.column_key === blockedColumn && candidate.id !== card.id)
        .map((candidate) => candidate.position)) - 1;
      kanbanDb.updateCard(card.id, { position: topPosition });
    }

    const resumeAt = limit.resetAt ?? new Date(now().getTime() + USAGE_LIMIT_FALLBACK_RETRY_MS).toISOString();
    const board = kanbanDb.getBoard(card.project_id);
    const pausedUntil = board.paused_until && Date.parse(board.paused_until) > Date.parse(resumeAt) ? board.paused_until : resumeAt;
    kanbanDb.saveBoard(card.project_id, { pausedUntil, pauseReason: limit.message });
    kanbanDb.addComment({
      cardId: card.id,
      author: 'system',
      body: `${reason}\n\nReprise automatique prévue le ${formatResumeTime(pausedUntil)}${limit.resetAt ? '' : ' (heure de réinitialisation inconnue : nouvel essai)'}.`,
      sessionId,
      delivered: true,
    });
  }

  /**
   * Launches the agent on a card and returns as soon as the run is admitted;
   * the run itself goes on in the background and settles the card when done.
   */
  async function startRun(cardId: string, options: StartRunOptions): Promise<KanbanCardRow> {
    const card = kanbanDb.getCard(cardId);
    if (!card) {
      throw new AppError('Carte introuvable.', { code: 'KANBAN_CARD_NOT_FOUND', statusCode: 404 });
    }
    if (card.agent_status === 'running') {
      throw new AppError('L\'agent travaille déjà sur cette carte.', { code: 'KANBAN_CARD_BUSY', statusCode: 409 });
    }
    const projectPath = dependencies.getProjectPath(card.project_id);
    if (!projectPath) {
      throw new AppError('Projet introuvable.', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
    }
    const startedBy = options.startedBy ?? 'manual';
    if (startedBy === 'manual' && !options.continuation) {
      assertParallelCapacity(card.project_id, card.id);
    }

    const { sessionId, isNew } = await resolveSession(card, projectPath, Boolean(options.newSession));
    if (dependencies.isSessionBusy(sessionId)) {
      throw new AppError(
        'La conversation de cette carte est déjà en cours d\'exécution. Réessaie quand elle aura fini.',
        { code: 'KANBAN_SESSION_BUSY', statusCode: 409 },
      );
    }

    const guidance = practice.context(projectPath, card);
    const claimed = kanbanDb.claimUndeliveredUserComments(cardId, sessionId);
    const autopilot = Boolean(kanbanDb.getBoard(card.project_id).autopilot);
    // A blocked card resumes with the whole brief: its conversation may never
    // have reached the provider, so the first message cannot be taken as read.
    const resumed = card.agent_status === 'blocked';
    let prompt = isNew || resumed
      ? buildBriefPrompt(card, claimed, { autopilot, resumed })
      : buildFollowUpPrompt(card, claimed);
    if (options.prompt) {
      prompt = claimed.length > 0
        ? `${options.prompt}\n\n## Commentaires en attente sur la carte\n\n${describeComments(claimed)}`
        : options.prompt;
    }
    const lastReview = kanbanDb.listComments(cardId).reverse().find(row => row.author === 'system' && row.body.startsWith('Test · '));
    if (lastReview?.body.startsWith('Test · fail')) prompt += '\nDernier test à corriger\n' + lastReview.body;
    const attachments = [
      ...(isNew ? readAttachments(card.attachments) : []),
      ...claimed.flatMap((comment) => readAttachments(comment.attachments)),
    ];

    const board = kanbanDb.getBoard(card.project_id);
    let model = card.model ?? (card.provider === (board.default_provider ?? 'claude') ? board.default_model : null);
    if (!model) {
      try {
        model = await dependencies.getDefaultModel(card.provider);
      } catch {
        model = null;
      }
    }

    // The self-check stays in its column; any other run (re)opens the card as "in progress".
    const runningColumn = card.column_key === 'done' || (options.verification && card.column_key === 'ai_test')
      ? undefined
      : 'in_progress' as const;
    const updated = kanbanDb.updateCard(cardId, {
      agentStatus: 'running',
      agentError: null,
      columnKey: runningColumn,
      startedBy,
    }) as KanbanCardRow;
    notifyMove(cardId, card.column_key, runningColumn);

    const turn = Promise.resolve().then(() => dependencies.runTurn({
      sessionId,
      userId: options.userId,
      content: prompt + guidance,
      options: {
        ...(model ? { model } : {}),
        ...(card.effort ? { effort: card.effort } : {}),
        // Nobody is watching to approve tools: that is the whole point of the board.
        permissionMode: 'bypassPermissions',
        skipPermissions: true,
        attachments,
        sessionSummary: card.title,
      },
    }));

    void turn
      .catch((error: unknown) => ({
        started: true,
        error: error instanceof Error ? error.message : String(error),
      }))
      .then((result) => settle(cardId, sessionId, claimed, result, options.userId, options.previousColumn ?? card.column_key))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[Kanban] Settling a card run failed', { cardId, error: message });
      });

    return updated;
  }

  /** Stops the agent on a card; the card goes back to "to do" and keeps its conversation. */
  async function stopRun(cardId: string): Promise<KanbanCardRow> {
    const card = kanbanDb.getCard(cardId);
    if (!card) {
      throw new AppError('Carte introuvable.', { code: 'KANBAN_CARD_NOT_FOUND', statusCode: 404 });
    }
    if (card.agent_status === 'queued' || card.agent_status === 'blocked') {
      const autopilot = Boolean(kanbanDb.getBoard(card.project_id).autopilot);
      // On autopilot an idle card in "to do" is picked again: leaving the queue means leaving the column.
      return kanbanDb.updateCard(cardId, {
        agentStatus: 'idle',
        agentError: null,
        columnKey: autopilot && card.column_key === 'todo' ? 'backlog' : undefined,
      }) as KanbanCardRow;
    }
    if (card.agent_status !== 'running') {
      return card;
    }
    // Card first: the run's settle then sees it is no longer running and leaves it alone.
    // On autopilot, "to do" would hand it straight back to an agent: a stopped card leaves the queue.
    const autopilot = Boolean(kanbanDb.getBoard(card.project_id).autopilot);
    const stoppedColumn = WORKING_COLUMNS.has(card.column_key) ? (autopilot ? 'backlog' as const : 'todo' as const) : undefined;
    if (kanbanDb.transitionAgentStatus(cardId, 'running', { agentStatus: 'idle', columnKey: stoppedColumn })) {
      notifyMove(cardId, card.column_key, stoppedColumn);
    }
    kanbanDb.addComment({ cardId, author: 'system', body: 'Agent arrêté.', delivered: true });
    const latest = kanbanDb.listCardSessions(cardId).at(-1);
    if (latest) {
      await dependencies.abortSession(latest.session_id).catch(() => false);
    }
    await pump(card.project_id);
    return kanbanDb.getCard(cardId) as KanbanCardRow;
  }

  /** The project's cards whose agent is at work right now. */
  function runningCards(projectId: string): KanbanCardRow[] {
    return kanbanDb.listCards(projectId).filter((card) => card.agent_status === 'running');
  }

  /**
   * Refuses a manual start when the project already has as many agents at
   * work as its board allows. Checked before a card is moved to "in progress"
   * so a refused move leaves the card where it was.
   */
  function assertParallelCapacity(projectId: string, cardId: string): void {
    const cap = maxParallelAgentsOf(kanbanDb.getBoard(projectId));
    const others = runningCards(projectId).filter((card) => card.id !== cardId);
    if (others.length >= cap) {
      throw new AppError(
        `Déjà ${others.length} agent${others.length > 1 ? 's' : ''} en cours sur ce projet (maximum ${cap} en parallèle). `
        + 'Attends qu\'un agent finisse, arrêtes-en un, ou augmente la limite dans les réglages du tableau.',
        { code: 'KANBAN_PARALLEL_LIMIT', statusCode: 409 },
      );
    }
  }

  /** Marks a card the pump could not start as failed, so the next one gets its turn. */
  function failPumpedCard(card: KanbanCardRow, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    kanbanDb.updateCard(card.id, { agentStatus: 'failed', agentError: message });
    kanbanDb.addComment({ cardId: card.id, author: 'system', body: `Échec de l'agent : ${message}`, delivered: true });
  }

  /**
   * Advances a project's board. Two lanes share it:
   *
   * - Cards started by hand that a usage limit (or a restart) blocked are
   *   resumed together, in parallel, as they were started.
   * - The queue (blocked queue cards, queued cards, then on autopilot the top
   *   of "to do") runs one card at a time: it waits while one of its own cards
   *   runs, and ignores the cards started by hand.
   *
   * Nothing starts while the board is paused, nor beyond the board's cap on
   * agents running at once.
   */
  async function pump(projectId: string): Promise<void> {
    if (pumping.has(projectId)) {
      return;
    }
    pumping.add(projectId);
    try {
      const board = kanbanDb.getBoard(projectId);
      if (isBoardPaused(board, now())) {
        return;
      }
      const cap = maxParallelAgentsOf(board);
      const byPosition = (left: KanbanCardRow, right: KanbanCardRow) => left.position - right.position;

      const blockedManual = kanbanDb.listCards(projectId)
        .filter((card) => card.agent_status === 'blocked' && isManualRun(card))
        .sort(byPosition);
      for (const card of blockedManual) {
        if (runningCards(projectId).length >= cap) {
          return;
        }
        try {
          await startRun(card.id, { userId: null, startedBy: 'manual', continuation: true });
        } catch (error) {
          failPumpedCard(card, error);
        }
      }

      for (;;) {
        const cards = kanbanDb.listCards(projectId);
        const running = cards.filter((card) => card.agent_status === 'running');
        if (running.some((card) => !isManualRun(card)) || running.length >= cap) {
          return;
        }
        const first = (candidates: KanbanCardRow[]) => candidates.sort(byPosition)[0];
        // Blocked cards were started first, so they finish first; then the
        // explicit queue; then, on autopilot, the next approved card.
        const next = first(cards.filter((card) => card.agent_status === 'blocked' && !isManualRun(card)))
          ?? first(cards.filter((card) => card.agent_status === 'queued'))
          ?? (board.autopilot
            ? first(cards.filter((card) => card.column_key === 'todo' && card.agent_status === 'idle'))
            : undefined);
        if (!next) {
          return;
        }
        try {
          await startRun(next.id, { userId: null, startedBy: 'autopilot' });
          return;
        } catch (error) {
          // Mark it failed and try the one after it, rather than stalling the whole queue.
          failPumpedCard(next, error);
        }
      }
    } finally {
      pumping.delete(projectId);
    }
  }

  /** Queues cards (all of a column when no ids are given) and starts the first one. */
  async function queueCards(projectId: string, input: { cardIds?: string[]; columnKey?: string }): Promise<number> {
    const cards = kanbanDb.listCards(projectId).filter((card) => (
      input.cardIds ? input.cardIds.includes(card.id) : card.column_key === (input.columnKey ?? 'todo')
    ));
    let queued = 0;
    for (const card of cards) {
      if (card.agent_status === 'idle' || card.agent_status === 'failed') {
        kanbanDb.updateCard(card.id, { agentStatus: 'queued', agentError: null });
        queued += 1;
      }
    }
    await pump(projectId);
    return queued;
  }

  /**
   * Run at boot. A card left "running" belonged to a process that is gone, so
   * it is reported as interrupted; queued cards survive the restart and their
   * queues start again.
   */
  async function recover(): Promise<void> {
    for (const card of kanbanDb.listCardsByAgentStatus('running')) {
      // On autopilot the work is resumed (blocked cards restart first, with
      // the "pick up where you left off" brief); elsewhere the user decides.
      const autopilot = Boolean(kanbanDb.getBoard(card.project_id).autopilot);
      kanbanDb.transitionAgentStatus(card.id, 'running', {
        agentStatus: autopilot ? 'blocked' : 'failed',
        agentError: 'Interrompu par un redémarrage du serveur.',
        columnKey: WORKING_COLUMNS.has(card.column_key) ? 'todo' : undefined,
      });
    }
    const projects = new Set([
      ...kanbanDb.listCardsByAgentStatus('queued').map((card) => card.project_id),
      ...kanbanDb.listCardsByAgentStatus('blocked').map((card) => card.project_id),
      ...kanbanDb.listActiveBoards().map((board) => board.project_id),
    ]);
    for (const projectId of projects) {
      await pump(projectId);
    }
  }

  /**
   * One pass of the autopilot loop: ends the pauses whose deadline passed and
   * advances every board that may have work (autopilot on, or blocked cards).
   * Catches what no route sees: cards moved to "to do" by the tracker sync, a
   * limit that reset.
   */
  async function runAutopilotTick(): Promise<void> {
    for (const board of kanbanDb.listActiveBoards()) {
      if (board.paused_until && !isBoardPaused(board, now())) {
        kanbanDb.saveBoard(board.project_id, { pausedUntil: null, pauseReason: null });
      }
      await pump(board.project_id).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[Kanban] Autopilot tick failed', { projectId: board.project_id, error: message });
      });
    }
  }

  /** Starts the autopilot timer (once); the server calls it at boot. */
  function startAutopilotLoop(): void {
    if (tick) {
      return;
    }
    tick = setInterval(() => void runAutopilotTick(), AUTOPILOT_TICK_MS);
    tick.unref?.();
  }

  function stopAutopilotLoop(): void {
    if (tick) {
      clearInterval(tick);
      tick = null;
    }
  }

  /** Turns the board's autopilot on or off; turning it on starts the next approved card right away. */
  async function setAutopilot(projectId: string, enabled: boolean): Promise<void> {
    kanbanDb.saveBoard(projectId, { autopilot: enabled });
    if (enabled) {
      await pump(projectId);
    }
  }

  /** Ends a usage-limit pause now (the user knows credits are back) and resumes the blocked cards. */
  async function resumeBoard(projectId: string): Promise<void> {
    kanbanDb.saveBoard(projectId, { pausedUntil: null, pauseReason: null });
    await pump(projectId);
  }

  /** Something on the board changed (a card moved to "to do"…): start the next card if one is due. */
  function wake(projectId: string): void {
    void pump(projectId).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[Kanban] Could not advance the board', { projectId, error: message });
    });
  }

  /**
   * Starts an agent that turns a free-form request into cards: a new
   * conversation in the project, read-only, filling the board through the
   * kanban MCP tools. Returns as soon as the run is admitted.
   */
  async function startPlanning(
    projectId: string,
    input: { prompt: string; model: string | null; attachments: unknown[]; userId: number | null },
  ): Promise<{ sessionId: string }> {
    const projectPath = dependencies.getProjectPath(projectId);
    if (!projectPath) {
      throw new AppError('Projet introuvable.', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
    }
    let model = input.model;
    if (!model) {
      model = await dependencies.getDefaultModel('claude').catch(() => null);
    }
    const sessionId = dependencies.createSession('claude', projectPath, `Préparation Kanban : ${input.prompt}`);
    const list = [{ sessionId, prompt: input.prompt, startedAt: new Date().toISOString() }, ...(plans.get(projectId) ?? [])];
    plans.set(projectId, list.slice(0, MAX_PLANS_PER_PROJECT));

    void dependencies.runTurn({
      sessionId,
      userId: input.userId,
      content: buildPlanningPrompt(input.prompt),
      options: {
        ...(model ? { model } : {}),
        // Unattended, so no approvals; writing tools are removed instead.
        permissionMode: 'bypassPermissions',
        toolsSettings: { allowedTools: [], disallowedTools: PLANNER_DISALLOWED_TOOLS, skipPermissions: true },
        attachments: input.attachments,
        sessionSummary: 'Préparation Kanban',
      },
    }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[Kanban] Planning run failed', { projectId, sessionId, error: message });
    });
    return { sessionId };
  }

  /** The project's recent planning runs, with whether each is still working. */
  function listPlans(projectId: string): Array<KanbanPlan & { running: boolean }> {
    return (plans.get(projectId) ?? []).map((plan) => ({ ...plan, running: dependencies.isSessionBusy(plan.sessionId) }));
  }

  return {
    practiceRunner: createPracticeRunner(dependencies),
    guidanceForSession(sessionId: string) {
      const card = kanbanDb.findCardBySession(sessionId);
      const path = card && dependencies.getProjectPath(card.project_id);
      return path && card ? practice.context(path, card) : '';
    },
    startRun,
    assertParallelCapacity,
    stopRun,
    queueCards,
    recover,
    startPlanning,
    listPlans,
    setAutopilot,
    resumeBoard,
    wake,
    runAutopilotTick,
    startAutopilotLoop,
    stopAutopilotLoop,
  };
}

/** The runner's public surface, as the Kanban service holds it. */
export type KanbanAgentRunner = ReturnType<typeof createKanbanAgentRunner>;
