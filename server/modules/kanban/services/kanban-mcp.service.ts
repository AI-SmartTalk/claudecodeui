import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { appConfigDb, kanbanDb, projectsDb } from '@/modules/database/index.js';
import type { KanbanCardRow, KanbanColumnKey } from '@/modules/database/index.js';
import { KANBAN_COLUMNS, KANBAN_PROVIDERS, kanbanService } from '@/modules/kanban/services/kanban.service.js';
import { providerMcpService } from '@/modules/providers/index.js';
import { getGlobalImageAssetsDir } from '@/shared/image-attachments.js';
import { AppError, findApplicationRoot, formatScheduleTimeFr, getModuleDirectory } from '@/shared/utils.js';

/** Name the tools are registered under in each agent's MCP config. */
export const KANBAN_MCP_SERVER_NAME = 'cloudcli-kanban';

const TOKEN_CONFIG_KEY = 'kanban_mcp_token';

/** Longest description excerpt returned by kanban_list_cards. */
const LIST_EXCERPT_LENGTH = 240;

/** The token the MCP process presents; generated once and kept in app config. */
export function getKanbanMcpToken(): string {
  const existing = appConfigDb.get(TOKEN_CONFIG_KEY);
  if (existing) return existing;
  const token = randomBytes(32).toString('hex');
  appConfigDb.set(TOKEN_CONFIG_KEY, token);
  return token;
}

function realpathOrSelf(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return value;
  }
}

/**
 * The project whose directory contains `cwd` (the deepest one, so a worktree
 * project wins over its parent). The agent's MCP process runs in the project
 * it works on, which is how a tool call finds its board without being told.
 */
export function resolveProjectFromDirectory(cwd: string): { projectId: string; projectPath: string } {
  const target = realpathOrSelf(path.resolve(cwd));
  let best: { projectId: string; projectPath: string; depth: number } | null = null;
  for (const project of projectsDb.getProjectPaths()) {
    const projectPath = realpathOrSelf(project.project_path);
    if (target === projectPath || target.startsWith(`${projectPath}${path.sep}`)) {
      const depth = projectPath.length;
      if (!best || depth > best.depth) {
        best = { projectId: project.project_id, projectPath: project.project_path, depth };
      }
    }
  }
  if (!best) {
    throw new AppError(`Aucun projet CloudCLI ne contient le dossier ${cwd}.`, { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
  }
  return { projectId: best.projectId, projectPath: best.projectPath };
}

function findCard(projectId: string, reference: unknown): KanbanCardRow {
  const value = typeof reference === 'string' ? reference.trim() : '';
  if (!value) {
    throw new AppError('card is required.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  const cards = kanbanDb.listCards(projectId);
  const card = cards.find((candidate) => candidate.id === value)
    ?? cards.find((candidate) => candidate.external_key?.toLowerCase() === value.toLowerCase());
  if (!card) {
    throw new AppError(`Carte « ${value} » introuvable sur ce tableau.`, { code: 'KANBAN_CARD_NOT_FOUND', statusCode: 404 });
  }
  return card;
}

function readColumn(value: unknown, fallback?: KanbanColumnKey): KanbanColumnKey | undefined {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !KANBAN_COLUMNS.includes(value as KanbanColumnKey)) {
    throw new AppError(`column must be one of ${KANBAN_COLUMNS.join(', ')}.`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  return value as KanbanColumnKey;
}

function readAgent(input: Record<string, unknown>) {
  const { provider, model } = input;
  if (provider !== undefined && (typeof provider !== 'string' || !KANBAN_PROVIDERS.includes(provider))) {
    throw new AppError(`provider must be one of ${KANBAN_PROVIDERS.join(', ')}.`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  if (model != null && typeof model !== 'string') {
    throw new AppError('model must be a string or null.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  const trimmed = model?.trim();
  return { provider, model: model === undefined ? undefined : trimmed && trimmed !== 'default' ? trimmed : null };
}

function readText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function invalidSchedule(message: string): AppError {
  return new AppError(message, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
}

/**
 * The `scheduledAt` of a tool call, read so the model never has to know the
 * current time or the time zone: `undefined` = leave the schedule alone;
 * `null`, `''` or `none` = unschedule; `HH:MM` (or `2h`, `0h30`) = the next
 * time that clock time comes, in the server's local time (« cette nuit à 2 h »,
 * « à minuit »); `YYYY-MM-DD HH:MM` = that local date and time; a full ISO
 * 8601 date with an offset is taken as is. An explicit date already past is
 * refused rather than fired at once.
 */
function readScheduledAt(value: unknown, now: Date): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw invalidSchedule('scheduledAt must be a string or null.');
  const text = value.trim();
  if (!text || /^(none|null|cancel)$/i.test(text)) return null;

  const clock = /^(\d{1,2})(?::|h)(\d{2})?$/i.exec(text);
  if (clock) {
    const hours = Number(clock[1]);
    const minutes = Number(clock[2] ?? 0);
    if (hours > 23 || minutes > 59) throw invalidSchedule(`Invalid time: ${text}.`);
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours, minutes, 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    return next;
  }

  const local = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text);
  const date = local
    ? new Date(Number(local[1]), Number(local[2]) - 1, Number(local[3]), Number(local[4]), Number(local[5]), 0, 0)
    : new Date(text);
  if (Number.isNaN(date.getTime())) {
    throw invalidSchedule(`Invalid scheduledAt: ${text}. Use "HH:MM" (next occurrence), "YYYY-MM-DD HH:MM" (local time) or ISO 8601.`);
  }
  // A minute of slack: "now" said by the user is not "in the past".
  if (date.getTime() < now.getTime() - 60_000) {
    throw invalidSchedule(`${formatScheduleTimeFr(date)} is in the past (it is now ${formatScheduleTimeFr(now)}).`);
  }
  return date;
}

function readScheduledColumn(value: unknown): 'todo' | 'in_progress' {
  if (value === undefined || value === null || value === '' || value === 'todo') return 'todo';
  if (value === 'in_progress') return 'in_progress';
  throw invalidSchedule('scheduledColumn must be "todo" or "in_progress".');
}

/** The schedule as the tool result reports it, so the mascot confirms the exact time retained. */
function describeSchedule(card: KanbanCardRow, now: Date) {
  return {
    scheduledAt: card.scheduled_at,
    scheduledColumn: card.scheduled_at ? (card.scheduled_column === 'in_progress' ? 'in_progress' : 'todo') : null,
    scheduledAtLocal: card.scheduled_at ? formatScheduleTimeFr(new Date(card.scheduled_at)) : null,
    now: formatScheduleTimeFr(now),
  };
}

/** Proof files an agent may attach to one comment, and the largest one accepted. */
const MAX_PROOF_FILES = 10;
const MAX_PROOF_BYTES = 10 * 1024 * 1024;

const PROOF_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
};

/**
 * Copies the files an agent names (screenshots, test output) into the upload
 * store, where the card UI serves them from. A path that is missing, relative
 * or too big is refused loudly, so the agent knows its proof did not land.
 */
function attachProofFiles(value: unknown, storeDirectory = getGlobalImageAssetsDir()): Array<Record<string, unknown>> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new AppError('files must be an array of absolute paths.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  const files = value as string[];
  if (files.length > MAX_PROOF_FILES) {
    throw new AppError(`At most ${MAX_PROOF_FILES} files per comment.`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  const sources = files.map((file) => {
    if (!path.isAbsolute(file)) {
      throw new AppError(`${file} is not an absolute path.`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    let size: number;
    try {
      const stats = statSync(file);
      if (!stats.isFile()) throw new Error('not a file');
      size = stats.size;
    } catch {
      throw new AppError(`${file} does not exist or is not a file.`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    if (size > MAX_PROOF_BYTES) {
      throw new AppError(`${file} is larger than 10 MB.`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    return { file, size };
  });
  mkdirSync(storeDirectory, { recursive: true });
  return sources.map(({ file, size }) => {
    const name = path.basename(file);
    const safe = name.replace(/[^\w.\-]+/g, '_').slice(-80) || 'file';
    const target = path.join(storeDirectory, `kanban-proof-${randomUUID()}-${safe}`);
    copyFileSync(file, target);
    const mimeType = PROOF_MIME_TYPES[path.extname(name).toLowerCase()];
    return {
      path: target.split(path.sep).join('/'),
      name,
      size,
      ...(mimeType ? { mimeType } : {}),
    };
  });
}

function summarize(card: KanbanCardRow) {
  const description = card.description.replace(/\s+/g, ' ').trim();
  return {
    id: card.id,
    key: card.external_key,
    title: card.title,
    column: card.column_key,
    provider: card.provider,
    model: card.model,
    agentStatus: card.agent_status,
    scheduledAt: card.scheduled_at,
    description: description.length > LIST_EXCERPT_LENGTH ? `${description.slice(0, LIST_EXCERPT_LENGTH)}…` : description,
  };
}

/**
 * The tools behind the `cloudcli-kanban` MCP server. Consumed by the
 * kanban-mcp routes, which authenticate the MCP process and forward each call.
 */
export const kanbanMcpService = {
  /** Exposed for tests, which point it at a temporary store. */
  attachProofFiles,

  /** Synchronous for board reads; update/run/stop return a promise because they may drive an agent. */
  callTool(toolName: string, input: Record<string, unknown>): unknown {
    const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : '';
    if (!cwd) {
      throw new AppError('cwd is required.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    const { projectId } = resolveProjectFromDirectory(cwd);

    switch (toolName) {
      case 'kanban_list_cards': {
        const column = readColumn(input.column);
        const query = readText(input.query)?.toLowerCase();
        return kanbanDb.listCards(projectId)
          .filter((card) => !column || card.column_key === column)
          .filter((card) => !query || `${card.title} ${card.description} ${card.external_key ?? ''}`.toLowerCase().includes(query))
          .map(summarize);
      }
      case 'kanban_get_card': {
        const card = findCard(projectId, input.card);
        const details = kanbanService.getCard(card.id);
        return {
          ...details,
          attachments: details.attachments.map((attachment) => (attachment as { name?: string }).name ?? 'file'),
        };
      }
      case 'kanban_create_card': {
        const title = readText(input.title);
        if (!title) {
          throw new AppError('title is required.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
        }
        const now = new Date();
        const scheduledAt = readScheduledAt(input.scheduledAt, now);
        const agent = readAgent(input);
        const created = kanbanService.createCard(projectId, {
          title: title.trim().slice(0, 300),
          description: readText(input.description) ?? '',
          column: readColumn(input.column, 'backlog') as KanbanColumnKey,
          provider: agent.provider,
          model: agent.model ?? null,
          attachments: [],
          scheduledAt: scheduledAt ?? null,
          scheduledColumn: readScheduledColumn(input.scheduledColumn),
        });
        kanbanDb.addComment({ cardId: created.id, author: 'system', body: 'Carte créée par un agent.', delivered: true });
        const row = kanbanDb.getCard(created.id) as KanbanCardRow;
        return { id: created.id, title: created.title, column: created.column, provider: created.provider, model: created.model, ...(row.scheduled_at ? describeSchedule(row, now) : {}) };
      }
      case 'kanban_update_card': {
        const card = findCard(projectId, input.card);
        const now = new Date();
        // Parsed first: a bad time must fail the call before anything changed.
        const scheduledAt = readScheduledAt(input.scheduledAt, now);
        // Moving a card to in_progress launches its agent, hence the promise.
        const update = async () => {
          const updated = await kanbanService.updateCard(card.id, {
            ...readAgent(input),
            title: readText(input.title)?.trim().slice(0, 300),
            description: typeof input.description === 'string' ? input.description : undefined,
            // "Schedule it for tonight" may come with column todo: the schedule moves it there, later.
            column: scheduledAt && readColumn(input.column) === 'todo' ? undefined : readColumn(input.column),
          });
          if (scheduledAt !== undefined) {
            kanbanService.scheduleCard(updated.id, scheduledAt, readScheduledColumn(input.scheduledColumn));
          }
          const row = kanbanDb.getCard(updated.id) as KanbanCardRow;
          return scheduledAt === undefined ? summarize(row) : { ...summarize(row), ...describeSchedule(row, now) };
        };
        return update();
      }
      case 'kanban_comment': {
        const card = findCard(projectId, input.card);
        const body = readText(input.body);
        if (!body) {
          throw new AppError('body is required.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
        }
        const attachments = attachProofFiles(input.files);
        const comment = kanbanDb.addComment({ cardId: card.id, author: 'agent', body, attachments, delivered: true });
        return { id: comment.id, card: card.id, attached: attachments.length };
      }
      case 'kanban_run_card': {
        const card = findCard(projectId, input.card);
        const prompt = readText(input.prompt)?.trim();
        const newSession = input.newSession === true;
        const restart = input.restart === true;
        const launch = async () => {
          // A run in progress is refused unless the caller explicitly asked to replace it.
          if (card.agent_status === 'running') {
            if (!restart) {
              throw new AppError(
                'The agent is already working on this card. Call kanban_stop_card first, or pass restart: true to stop it and relaunch.',
                { code: 'KANBAN_CARD_BUSY', statusCode: 409 },
              );
            }
            await kanbanService.stopRun(card.id);
          }
          const started = await kanbanService.startRun(card.id, { userId: null, newSession, ...(prompt ? { prompt } : {}) });
          return { id: started.id, title: started.title, column: started.column, agentStatus: started.agentStatus };
        };
        return launch();
      }
      case 'kanban_stop_card': {
        const card = findCard(projectId, input.card);
        return kanbanService.stopRun(card.id)
          .then((stopped) => ({ id: stopped.id, title: stopped.title, column: stopped.column, agentStatus: stopped.agentStatus }));
      }
      default:
        throw new AppError(`Unknown tool ${toolName}.`, { code: 'UNKNOWN_TOOL', statusCode: 404 });
    }
  },
};

/**
 * How agents start the MCP process: the compiled script with node when the
 * server runs from a build, the TypeScript source through the repo's tsx when
 * it runs from source. Never the globally installed `cloudcli`, which may be a
 * different version than the server answering the calls.
 */
function resolveMcpCommand(): { command: string; args: string[] } | null {
  const moduleDirectory = getModuleDirectory(import.meta.url);
  // The service lives in services/, the script one level up.
  const scriptDirectory = path.dirname(moduleDirectory);
  const compiled = path.join(scriptDirectory, 'kanban-mcp.js');
  if (existsSync(compiled)) {
    return { command: process.execPath, args: [compiled] };
  }
  const source = path.join(scriptDirectory, 'kanban-mcp.ts');
  const root = findApplicationRoot(moduleDirectory);
  const tsx = path.join(root, 'node_modules', '.bin', 'tsx');
  if (existsSync(source) && existsSync(tsx)) {
    // An absolute tsconfig: a server started with `tsx --tsconfig server/tsconfig.json`
    // leaks that relative path to every child through TSX_TSCONFIG_PATH, and the
    // MCP process runs from the project directory, where it does not resolve.
    return { command: tsx, args: ['--tsconfig', path.join(root, 'server', 'tsconfig.json'), source] };
  }
  return null;
}

function mcpApiUrl(): string {
  const port = process.env.SERVER_PORT || process.env.PORT || '3001';
  return `http://127.0.0.1:${port}/api/kanban-mcp`;
}

/**
 * Makes the kanban tools available to every agent (user-scope MCP config of
 * each provider). Called at boot; it only writes when the registration is
 * missing or points elsewhere, because the agent CLIs also write those files.
 */
export async function registerKanbanAgentTools(): Promise<void> {
  const command = resolveMcpCommand();
  if (!command) {
    console.warn('[Kanban] MCP script not found; agents will not get the kanban tools.');
    return;
  }
  const env = { CLOUDCLI_KANBAN_MCP_TOKEN: getKanbanMcpToken(), CLOUDCLI_KANBAN_API_URL: mcpApiUrl() };
  const existing = await providerMcpService
    .listProviderMcpServersForScope('claude', 'user')
    .then((servers) => servers.find((server) => server.name === KANBAN_MCP_SERVER_NAME))
    .catch(() => undefined);
  const upToDate = existing
    && existing.command === command.command
    && JSON.stringify(existing.args ?? []) === JSON.stringify(command.args)
    && existing.env?.CLOUDCLI_KANBAN_MCP_TOKEN === env.CLOUDCLI_KANBAN_MCP_TOKEN
    && existing.env?.CLOUDCLI_KANBAN_API_URL === env.CLOUDCLI_KANBAN_API_URL;
  if (upToDate) {
    return;
  }
  const results = await providerMcpService.addMcpServerToAllProviders({
    name: KANBAN_MCP_SERVER_NAME,
    scope: 'user',
    transport: 'stdio',
    command: command.command,
    args: command.args,
    env,
  });
  const failed = results.filter((result) => !result.created);
  if (failed.length > 0) {
    console.warn('[Kanban] MCP registration incomplete', failed);
  }
}
