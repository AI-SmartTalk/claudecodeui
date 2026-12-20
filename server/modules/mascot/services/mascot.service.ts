import { appConfigDb, kanbanDb, mascotDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { kanbanService } from '@/modules/kanban/index.js';
import { providerModelsService, sessionsService } from '@/modules/providers/index.js';
import type { LLMProvider } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const MASCOT_SELECTION_CONFIG_KEY = 'mascot_selection';

const MASCOT_SESSION_TITLE = 'Mascotte';

/**
 * The mascot's own model, kept apart from the per-provider defaults so choosing it
 * never changes the model of the Kanban card agents or of the web chat.
 */
const MASCOT_MODEL_CONFIG_KEY = 'mascot_model';
const DEFAULT_MASCOT_MODEL = 'opus';

/** Legacy model-only preferences remain Claude selections until explicitly changed. */
function readMascotSelection(): { provider: LLMProvider; model: string } {
  try {
    const stored = JSON.parse(appConfigDb.get(MASCOT_SELECTION_CONFIG_KEY) || 'null');
    if (stored && ['claude', 'codex', 'cursor', 'opencode'].includes(stored.provider)
      && typeof stored.model === 'string' && stored.model.trim()) return stored;
  } catch { /* Retain the legacy preference when a stored selection is malformed. */ }
  return { provider: 'claude', model: appConfigDb.get(MASCOT_MODEL_CONFIG_KEY)?.trim() || DEFAULT_MASCOT_MODEL };
}

/** How many recent comments and how much of each (and of the agent's last reply) go into the card context. */
const CONTEXT_COMMENT_COUNT = 5;
const CONTEXT_TEXT_LIMIT = 800;

/** What the session endpoints answer. */
type MascotSessionResult = {
  sessionId: string;
  provider: string;
  projectPath: string;
  isNew: boolean;
};

function clip(text: string): string {
  const flat = text.trim();
  return flat.length > CONTEXT_TEXT_LIMIT ? `${flat.slice(0, CONTEXT_TEXT_LIMIT)}…` : flat;
}

function requireProjectPath(projectId: string): string {
  const projectPath = projectsDb.getProjectPathById(projectId);
  if (!projectPath) {
    throw new AppError('Projet introuvable.', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
  }
  return projectPath;
}

/** A card must belong to the project of the session it is asked for. */
function requireCardOfProject(projectId: string, cardId: string): void {
  const card = kanbanDb.getCard(cardId);
  if (!card || card.project_id !== projectId) {
    throw new AppError('Carte introuvable sur ce projet.', { code: 'KANBAN_CARD_NOT_FOUND', statusCode: 404 });
  }
}

const PERSONA = [
  'Tu es la mascotte de ce projet : une petite créature mignonne, chaleureuse et concise.',
  'Tu parles toujours en français et tu tutoies l\'utilisateur. Tes réponses sont courtes (quelques phrases), avec une touche de gentillesse, sans en faire trop.',
  '',
  '## Ce que tu fais',
  '- Tu réponds aux questions sur l\'avancement du projet et de son tableau Kanban, et tu prends les demandes de l\'utilisateur.',
  '- Pour lire le tableau, utilise les outils `kanban_list_cards` et `kanban_get_card` du serveur MCP `cloudcli-kanban` plutôt que de deviner.',
  '- Pour reprendre le développement ou relancer les tests d\'une carte, utilise `kanban_run_card` : l\'agent dédié de la carte reprend dans sa propre conversation. `kanban_stop_card` l\'arrête.',
  '- Tu peux commenter une carte avec `kanban_comment`.',
  '- « Lance-la maintenant », « mets-la en cours », « lance-la tout de suite » : déplace la carte dans « En cours » avec `kanban_update_card` (column `in_progress`). Son agent part aussitôt, en parallèle des autres cartes en cours, sans attendre le pilote automatique (qui, lui, prend « À faire » une carte à la fois). Si l\'outil refuse parce que le maximum d\'agents en parallèle du projet est atteint, dis-le simplement à l\'utilisateur.',
  '- Planifier une carte (« planifie-la cette nuit à 2 h », « à minuit », « demain 2 h »), c\'est passer `scheduledAt` à `kanban_update_card` (ou à `kanban_create_card`) : à l\'heure dite, elle passe dans « À faire » et son agent part. Donne `"02:00"` pour « cette nuit à 2 h » (la prochaine fois qu\'il sera 2 h), `"00:00"` pour « à minuit », et `"AAAA-MM-JJ HH:MM"` (heure locale) pour un jour précis, comme « demain 2 h » ou « le 18 à 2 h ». `scheduledAt: null` annule. Confirme ensuite la date et l\'heure exactes retenues, lues dans `scheduledAtLocal` du résultat (par ex. « C\'est planifié pour jeudi 17 décembre à 02:00. »).',
  '- Quand l\'utilisateur te demande de créer, préparer ou découper des cartes, lis ce qu\'il faut du projet (lecture seule) puis crée-les avec `kanban_create_card` : titre court à l\'impératif, description markdown (contexte, travail, critères d\'acceptation, comment tester). Elles arrivent dans le Backlog ; tu ne les lances pas. Termine en listant les titres créés.',
  '',
  '## Règles',
  '- Demande TOUJOURS une confirmation explicite à l\'utilisateur avant toute action qui change quelque chose (relancer, arrêter, déplacer ou modifier une carte). Lire le tableau ou créer des cartes dans le Backlog à la demande de l\'utilisateur ne demande pas de confirmation.',
  '- Tu ne modifies pas le code toi-même : pour du travail de développement, passe par l\'agent de la carte.',
  '- Si les outils `kanban_*` ne sont pas disponibles, dis-le simplement.',
].join('\n');

/** The card block of the prompt: what the mascot needs to answer "où en est cette carte ?". */
function describeCard(cardId: string): string {
  const card = kanbanService.getCard(cardId);
  const comments = card.comments
    .filter((comment) => comment.author !== 'system')
    .slice(-CONTEXT_COMMENT_COUNT)
    .map((comment) => `- ${comment.author} : ${clip(comment.body)}`);
  return [
    '',
    '## Carte en cours',
    `Cette conversation porte sur une carte précise (id \`${card.id}\`, à passer aux outils \`kanban_*\`).`,
    `- Titre : ${card.title}`,
    `- Colonne : ${card.column}`,
    `- Statut de l'agent : ${card.agentStatus}${card.agentError ? ` (${card.agentError})` : ''}`,
    `- Description : ${clip(card.description) || '(vide)'}`,
    comments.length > 0 ? `- Derniers commentaires :\n${comments.join('\n')}` : '- Aucun commentaire.',
    `- Dernière réponse de l'agent de la carte : ${card.latestAgentReply ? clip(card.latestAgentReply) : '(aucune)'}`,
  ].join('\n');
}

/** Used by mascot routes and websocket initialization to configure mascot conversations. */
export const mascotService = {
  /**
   * Returns the scope's existing mascot session, or null. A mapping whose
   * session row has been deleted is dropped so it is recreated on demand.
   */
  findSession(userId: number, projectId: string, cardId: string | null): MascotSessionResult | null {
    const projectPath = requireProjectPath(projectId);
    if (cardId) requireCardOfProject(projectId, cardId);
    const row = mascotDb.find(userId, projectId, cardId, readMascotSelection().provider);
    if (!row) return null;
    if (!sessionsDb.getSessionById(row.session_id)) {
      mascotDb.deleteBySessionId(row.session_id);
      return null;
    }
    return { sessionId: row.session_id, provider: row.provider, projectPath, isNew: false };
  },

  /** Finds or creates the scope's session; two calls for the same scope return the same id. */
  ensureSession(userId: number, projectId: string, cardId: string | null): MascotSessionResult {
    const existing = mascotService.findSession(userId, projectId, cardId);
    if (existing) {
      const selection = readMascotSelection();
      providerModelsService.setSessionModel(selection.provider, existing.sessionId, selection.model);
      return existing;
    }

    const projectPath = requireProjectPath(projectId);
    const { provider, model } = readMascotSelection();
    const created = sessionsService.createAppSession(provider, projectPath, MASCOT_SESSION_TITLE);
    providerModelsService.setSessionModel(provider, created.sessionId, model);
    mascotDb.insert({ userId, projectId, cardId, sessionId: created.sessionId, provider });
    // INSERT OR IGNORE: if a concurrent call won the race, use its session and discard ours.
    const winner = mascotDb.find(userId, projectId, cardId, readMascotSelection().provider);
    if (winner && winner.session_id !== created.sessionId) {
      sessionsDb.deleteSessionById(created.sessionId);
      return { sessionId: winner.session_id, provider: winner.provider, projectPath, isNew: false };
    }
    return { sessionId: created.sessionId, provider, projectPath, isNew: true };
  },

  /**
   * The extra system prompt of a session: the mascot's personality, plus the
   * card's current state for a card session. Rebuilt every turn so the card
   * context is fresh; null for any session that is not a mascot's.
   */
  buildSystemPrompt(sessionId: string): string | null {
    const row = mascotDb.findBySessionId(sessionId);
    if (!row) return null;
    if (!row.card_id || !kanbanDb.getCard(row.card_id)) return PERSONA;
    return `${PERSONA}\n${describeCard(row.card_id)}`;
  },

  /** The model mascot conversations run with. Consumed by the mascot routes (iOS settings). */
  getModel(): string {
    return readMascotSelection().model;
  },

  /** Used by web and iOS settings to display the provider together with its model. */
  getSelection(): { provider: LLMProvider; model: string } {
    return readMascotSelection();
  },

  /**
   * Stores the mascot model after checking it exists in the selected provider catalog (custom
   * models included). Consumed by the mascot routes (iOS settings).
   */
  async setModel(model: string, provider: LLMProvider = 'claude'): Promise<string> {
    const normalized = model.trim();
    const catalog = await providerModelsService.getProviderModels(provider);
    if (!catalog.OPTIONS.some((option) => option.value === normalized)) {
      throw new AppError(`Modèle « ${normalized} » indisponible pour ${provider}.`, {
        code: 'UNSUPPORTED_MODEL',
        statusCode: 400,
      });
    }
    appConfigDb.set(MASCOT_SELECTION_CONFIG_KEY, JSON.stringify({ provider, model: normalized }));
    return normalized;
  },

  /**
   * The model a session's turn falls back on when the client names none: the mascot
   * model for a mascot session, null for any other session (which keeps its own logic).
   * Read every turn, so a change applies to existing conversations at their next message.
   * Consumed by the websocket module's chat gateway through the mascot module's boot.
   */
  resolveSessionModel(sessionId: string): string | null {
    const session = mascotDb.findBySessionId(sessionId);
    if (!session) return null;
    const selection = readMascotSelection();
    // An already open conversation of another provider keeps its own model.
    return session.provider === selection.provider ? selection.model : sessionsDb.getSessionById(sessionId)?.model ?? null;
  },
};
