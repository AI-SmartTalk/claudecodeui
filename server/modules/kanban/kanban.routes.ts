import { z } from 'zod';
import express from 'express';
import type { Request, Response } from 'express';

import type { KanbanColumnKey } from '@/modules/database/index.js';
import {
  KANBAN_COLUMNS,
  KANBAN_PROVIDERS,
  kanbanService,
} from '@/modules/kanban/services/kanban.service.js';
import { MAX_PARALLEL_AGENTS_RANGE } from '@/modules/kanban/services/kanban-agent.service.js';
import { kanbanActivityService } from '@/modules/kanban/services/kanban-activity.service.js';
import { kanbanDigestService } from '@/modules/kanban/services/kanban-digest.service.js';
import type { KanbanCardUpdateInput } from '@/modules/kanban/services/kanban.service.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { practice } from './services/project-practice.service.js';

type AuthenticatedRequest = Request & { user?: { id?: number | string } };

/** Longest title accepted; a card title is a one-liner on the board. */
const MAX_TITLE_LENGTH = 300;

function invalid(message: string): AppError {
  return new AppError(message, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
}

function readUserId(request: Request): number | null {
  const userId = Number((request as AuthenticatedRequest).user?.id);
  return Number.isInteger(userId) ? userId : null;
}

function readBody(request: Request): Record<string, unknown> {
  const body: unknown = request.body;
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

function readParam(request: Request, name: string): string {
  const value = request.params[name];
  if (typeof value !== 'string' || !value.trim()) {
    throw invalid(`${name} is required.`);
  }
  return value;
}

function readTitle(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw invalid('title is required.');
  }
  return value.trim().slice(0, MAX_TITLE_LENGTH);
}

function readColumn(value: unknown): KanbanColumnKey {
  if (typeof value !== 'string' || !KANBAN_COLUMNS.includes(value as KanbanColumnKey)) {
    throw invalid(`column must be one of ${KANBAN_COLUMNS.join(', ')}.`);
  }
  return value as KanbanColumnKey;
}

function readProvider(value: unknown): string {
  if (typeof value !== 'string' || !KANBAN_PROVIDERS.includes(value)) {
    throw invalid(`provider must be one of ${KANBAN_PROVIDERS.join(', ')}.`);
  }
  return value;
}

/** `null`, `''` or `'default'` all mean "use the app's default model". */
function readModel(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw invalid('model must be a string or null.');
  }
  const trimmed = value.trim();
  return trimmed && trimmed !== 'default' ? trimmed : null;
}

/** Longest branch name accepted (git itself has no limit; this is a sanity bound). */
const MAX_BRANCH_LENGTH = 250;

/**
 * A branch name, or null when absent. Names git would read as an option or a
 * revision expression are refused, since they end up as git arguments.
 */
function readBranch(value: unknown): string | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  if (typeof value !== 'string') {
    throw invalid('branch must be a string.');
  }
  const branch = value.trim();
  if (!branch || branch.length > MAX_BRANCH_LENGTH || branch.startsWith('-') || /[\s~^:?*[\\]|\.\.|@\{/.test(branch)) {
    throw invalid(`Invalid branch name: ${branch}`);
  }
  return branch;
}

function readAttachments(value: unknown): unknown[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw invalid('attachments must be an array.');
  }
  return value.filter((entry) => entry && typeof entry === 'object');
}

function readUpdate(body: Record<string, unknown>): KanbanCardUpdateInput {
  const update: KanbanCardUpdateInput = {};
  if ('title' in body) update.title = readTitle(body.title);
  if ('description' in body) {
    if (typeof body.description !== 'string') throw invalid('description must be a string.');
    update.description = body.description;
  }
  if ('column' in body) update.column = readColumn(body.column);
  if ('position' in body) {
    if (typeof body.position !== 'number' || !Number.isFinite(body.position)) throw invalid('position must be a number.');
    update.position = body.position;
  }
  if ('provider' in body) update.provider = readProvider(body.provider);
  if ('effort' in body) {
    const effort = readModel(body.effort);
    if (effort && !/^[a-z0-9_-]{1,32}$/i.test(effort)) throw invalid('Invalid effort.');
    update.effort = effort;
  }
  if ('model' in body) update.model = readModel(body.model);
  if ('attachments' in body) update.attachments = readAttachments(body.attachments);
  return update;
}

/** A schedule instant: an ISO-8601 date with its offset (clients compute it in the user's time zone), or null to unschedule. */
function readScheduledAt(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const date = typeof value === 'string' ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) {
    throw invalid('scheduledAt must be an ISO-8601 date or null.');
  }
  return date;
}

/** Where a schedule puts the card: « À faire » (default) or « En cours ». */
function readScheduledColumn(value: unknown): 'todo' | 'in_progress' {
  if (value === undefined || value === null || value === '' || value === 'todo') return 'todo';
  if (value === 'in_progress') return 'in_progress';
  throw invalid('scheduledColumn must be "todo" or "in_progress".');
}

/** The optional `since` query parameter: an ISO-8601 date, or null when absent. */
function readSince(value: unknown): string | null {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw invalid('since must be an ISO-8601 date.');
  }
  return value;
}

/** Optional positive integer query parameter (`limit`); absent means the service default. */
function readLimit(value: unknown): number | null {
  if (value === undefined || value === '') return null;
  const limit = Number(value);
  if (typeof value !== 'string' || !Number.isInteger(limit) || limit < 1) {
    throw invalid('limit must be a positive integer.');
  }
  return limit;
}

const router = express.Router();

router.get('/projects/:projectId/practice', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse(practice.inspect(readParam(req, 'projectId'))));
}));

router.post('/projects/:projectId/practice', asyncHandler(async (req, res) => {
  const { raw, previous } = readBody(req);
  if (typeof raw !== 'string' || typeof previous !== 'string') throw invalid('Fichier et version précédente requis.');
  res.json(createApiSuccessResponse(practice.update(readParam(req, 'projectId'), raw, previous)));
}));

router.get('/projects/:projectId/learning', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse(practice.choices(readParam(req, 'projectId'))));
}));

router.post('/projects/:projectId/learning', asyncHandler(async (req, res) => {
  const { cardId, choice } = readBody(req);
  if (typeof cardId !== 'string' || !cardId || (choice !== 'ignore' && choice !== 'learn')) throw invalid('Décision invalide.');
  res.json(createApiSuccessResponse(await kanbanService.practiceRunner.decide(readParam(req, 'projectId'), cardId, choice, readUserId(req))));
}));

router.post('/projects/:projectId/review', asyncHandler(async (req, res) => {
  const body = z.object({ ids: z.array(z.string().min(1)).min(1).max(20), feedback: z.string().max(4000) }).safeParse(readBody(req));
  if (!body.success || new Set(body.data.ids).size !== body.data.ids.length) throw invalid('Sélectionnez 1 à 20 cartes distinctes et limitez le retour à 4000 caractères.');
  res.json(createApiSuccessResponse(await kanbanService.practiceRunner.review(readParam(req, 'projectId'), body.data.ids, body.data.feedback, readUserId(req))));
}));

router.get(
  '/projects/:projectId/cards',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(kanbanService.listBoard(readParam(req, 'projectId'))));
  }),
);

router.post(
  '/projects/:projectId/cards',
  asyncHandler(async (req: Request, res: Response) => {
    const body = readBody(req);
    const card = kanbanService.createCard(readParam(req, 'projectId'), {
      title: readTitle(body.title),
      description: typeof body.description === 'string' ? body.description : '',
      column: body.column === undefined ? 'backlog' : readColumn(body.column),
      provider: body.provider === undefined ? undefined : readProvider(body.provider),
      model: readModel(body.model),
      attachments: readAttachments(body.attachments),
      scheduledAt: readScheduledAt(body.scheduledAt),
      scheduledColumn: readScheduledColumn(body.scheduledColumn),
    });
    res.status(201).json(createApiSuccessResponse(card));
  }),
);

/** What changed since `since` (ISO) or, by default, the user's last visit: the mascot's welcome. */
router.get(
  '/projects/:projectId/digest',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = readUserId(req);
    if (userId === null) throw new AppError('Authentication required.', { code: 'UNAUTHORIZED', statusCode: 401 });
    res.json(createApiSuccessResponse(kanbanDigestService.getDigest(userId, readParam(req, 'projectId'), readSince(req.query.since))));
  }),
);

/** Marks the project as seen now; the client calls it once the welcome is displayed. */
router.post(
  '/projects/:projectId/visit',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = readUserId(req);
    if (userId === null) throw new AppError('Authentication required.', { code: 'UNAUTHORIZED', statusCode: 401 });
    res.json(createApiSuccessResponse(kanbanDigestService.markVisited(userId, readParam(req, 'projectId'))));
  }),
);

/**
 * Board settings: `autopilot` makes "to do" a queue the agent works through on
 * its own; `maxParallelAgents` caps the project's agents running at once
 * (cards moved to "in progress" by hand run in parallel), `null` = default.
 */
router.patch(
  '/projects/:projectId/settings',
  asyncHandler(async (req: Request, res: Response) => {
    const body = readBody(req);
    const input: { autopilot?: boolean; maxParallelAgents?: number | null; defaultProvider?: string; defaultModel?: string | null } = {};
    if ('defaultModel' in body) input.defaultModel = readModel(body.defaultModel);
    if ('defaultProvider' in body) input.defaultProvider = readProvider(body.defaultProvider);
    if ('autopilot' in body) {
      if (typeof body.autopilot !== 'boolean') throw invalid('autopilot must be a boolean.');
      input.autopilot = body.autopilot;
    }
    if ('maxParallelAgents' in body) {
      const cap = body.maxParallelAgents;
      const { min, max } = MAX_PARALLEL_AGENTS_RANGE;
      if (cap !== null && (typeof cap !== 'number' || !Number.isInteger(cap) || cap < min || cap > max)) {
        throw invalid(`maxParallelAgents must be an integer between ${min} and ${max}, or null.`);
      }
      input.maxParallelAgents = cap;
    }
    res.json(createApiSuccessResponse(await kanbanService.updateSettings(readParam(req, 'projectId'), input)));
  }),
);

/** Lifts a usage-limit pause now and resumes the blocked cards. */
router.post(
  '/projects/:projectId/resume',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(await kanbanService.resumeBoard(readParam(req, 'projectId'))));
  }),
);

/** The project's deliveries, newest first, with their cards. */
router.get(
  '/projects/:projectId/releases',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(kanbanService.listReleases(readParam(req, 'projectId'))));
  }),
);

/** Closes the done cards into a delivery; `name` defaults to the date. */
router.post(
  '/projects/:projectId/releases',
  asyncHandler(async (req: Request, res: Response) => {
    const body = readBody(req);
    if (body.name !== undefined && body.name !== null && typeof body.name !== 'string') {
      throw invalid('name must be a string.');
    }
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, MAX_TITLE_LENGTH) : null;
    res.status(201).json(createApiSuccessResponse(kanbanService.closeRelease(readParam(req, 'projectId'), { name })));
  }),
);

/** Queues cards for the agent, one at a time: the given ids, or every card of a column (default: todo). */
router.post(
  '/projects/:projectId/queue',
  asyncHandler(async (req: Request, res: Response) => {
    const body = readBody(req);
    const cardIds = Array.isArray(body.cardIds)
      ? body.cardIds.filter((id): id is string => typeof id === 'string')
      : undefined;
    const result = await kanbanService.queueCards(readParam(req, 'projectId'), {
      cardIds,
      column: body.column === undefined ? undefined : readColumn(body.column),
    });
    res.json(createApiSuccessResponse(result));
  }),
);

/** Reads a connector payload: type, config object, optional new secret, enabled flag. */
function readConnectorInput(body: Record<string, unknown>) {
  const type = typeof body.type === 'string' && body.type.trim() ? body.type.trim() : null;
  if (!type) {
    throw invalid('type is required.');
  }
  const config = body.config && typeof body.config === 'object' && !Array.isArray(body.config)
    ? body.config as Record<string, unknown>
    : {};
  // An empty secret means "keep the stored one": the client never receives it to send it back.
  const secret = typeof body.secret === 'string' && body.secret.trim() ? body.secret.trim() : undefined;
  return { type, config, secret, enabled: body.enabled !== false };
}

/** The tracker linked to a project (null when none); never includes the token. */
router.get(
  '/projects/:projectId/connector',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(kanbanService.getConnector(readParam(req, 'projectId'))));
  }),
);

router.put(
  '/projects/:projectId/connector',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(
      kanbanService.saveConnector(readParam(req, 'projectId'), readConnectorInput(readBody(req))),
    ));
  }),
);

router.delete(
  '/projects/:projectId/connector',
  asyncHandler(async (req: Request, res: Response) => {
    kanbanService.deleteConnector(readParam(req, 'projectId'));
    res.json(createApiSuccessResponse({ deleted: true }));
  }),
);

/** Checks settings before saving them, and lists the tracker's statuses with their default column. */
router.post(
  '/projects/:projectId/connector/test',
  asyncHandler(async (req: Request, res: Response) => {
    const { type, config, secret } = readConnectorInput(readBody(req));
    res.json(createApiSuccessResponse(await kanbanService.testConnector(readParam(req, 'projectId'), { type, config, secret })));
  }),
);

router.post(
  '/projects/:projectId/connector/sync',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(await kanbanService.syncConnector(readParam(req, 'projectId'))));
  }),
);

/** Starts an agent that turns a free-form request into cards on this board. */
router.post(
  '/projects/:projectId/plan',
  asyncHandler(async (req: Request, res: Response) => {
    const body = readBody(req);
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) {
      throw invalid('prompt is required.');
    }
    const result = await kanbanService.startPlanning(readParam(req, 'projectId'), {
      prompt,
      model: readModel(body.model),
      attachments: readAttachments(body.attachments),
      userId: readUserId(req),
    });
    res.status(201).json(createApiSuccessResponse(result));
  }),
);

/** The project's recent planning runs and whether they still work. */
router.get(
  '/projects/:projectId/plans',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(kanbanService.listPlans(readParam(req, 'projectId'))));
  }),
);

/** What the agent of a conversation is doing right now (used for planning runs). */
router.get(
  '/sessions/:sessionId/activity',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(kanbanService.getSessionActivity(readParam(req, 'sessionId'))));
  }),
);

/** What the agent is doing on the card right now. */
router.get(
  '/cards/:cardId/activity',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(kanbanService.getActivity(readParam(req, 'cardId'))));
  }),
);

/** Cards with a working agent, across every project (the iOS Live Activities). */
router.get(
  '/running',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(createApiSuccessResponse(kanbanService.listRunningCards()));
  }),
);

/** The latest events of every project, newest first (the iOS galaxy's comets and beacons). */
router.get(
  '/activity',
  asyncHandler(async (req: Request, res: Response) => {
    const since = readSince(req.query.since);
    const limit = readLimit(req.query.limit);
    res.json(createApiSuccessResponse(kanbanActivityService.listActivity({ since, limit })));
  }),
);

/** One summary per project (column counts, working agents, last activity, favourite): the galaxy's planets. */
router.get(
  '/overview',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(kanbanActivityService.getOverview(readUserId(req))));
  }),
);

/** Ids of every conversation linked to a card. */
router.get(
  '/linked-sessions',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(createApiSuccessResponse({ sessionIds: kanbanService.listLinkedSessionIds() }));
  }),
);

/** The card a conversation belongs to (null when it belongs to none). */
router.get(
  '/sessions/:sessionId/card',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(kanbanService.findCardBySession(readParam(req, 'sessionId'))));
  }),
);

router.get(
  '/cards/:cardId',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(await kanbanService.getCardWithMedia(readParam(req, 'cardId'))));
  }),
);

router.patch(
  '/cards/:cardId',
  asyncHandler(async (req: Request, res: Response) => {
    const card = await kanbanService.updateCard(readParam(req, 'cardId'), readUpdate(readBody(req)), { userId: readUserId(req) });
    res.json(createApiSuccessResponse(card));
  }),
);

/** Schedules the card to go to « À faire » (or « En cours » with `scheduledColumn`) at `scheduledAt` (ISO-8601), or unschedules it with `null`. */
router.put(
  '/cards/:cardId/schedule',
  asyncHandler(async (req: Request, res: Response) => {
    const body = readBody(req);
    if (!('scheduledAt' in body)) throw invalid('scheduledAt is required (null to unschedule).');
    res.json(createApiSuccessResponse(kanbanService.scheduleCard(readParam(req, 'cardId'), readScheduledAt(body.scheduledAt), readScheduledColumn(body.scheduledColumn))));
  }),
);

/** Unschedules the card. */
router.delete(
  '/cards/:cardId/schedule',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(kanbanService.scheduleCard(readParam(req, 'cardId'), null)));
  }),
);

router.delete(
  '/cards/:cardId',
  asyncHandler(async (req: Request, res: Response) => {
    await kanbanService.deleteCard(readParam(req, 'cardId'));
    res.json(createApiSuccessResponse({ deleted: true }));
  }),
);

router.post(
  '/cards/:cardId/comments',
  asyncHandler(async (req: Request, res: Response) => {
    const body = readBody(req);
    const text = typeof body.body === 'string' ? body.body.trim() : '';
    const attachments = readAttachments(body.attachments);
    if (!text && attachments.length === 0) {
      throw invalid('body or attachments is required.');
    }
    const card = await kanbanService.addComment(readParam(req, 'cardId'), {
      body: text,
      attachments,
      // Relaunching is the default: that is what a comment on a card is for.
      relaunch: body.relaunch !== false,
      // Kept for the card's next run without starting one (feedback on a card sent back to « À faire »).
      pending: body.pending === true,
      userId: readUserId(req),
    });
    res.status(201).json(createApiSuccessResponse(card));
  }),
);

/** Where each finished card's work stands against its merge target (board badges). */
router.get(
  '/projects/:projectId/merge-states',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(await kanbanService.getMergeStates(readParam(req, 'projectId'))));
  }),
);

/** The card's merge panel; `?source=&target=` previews another pair of branches. */
router.get(
  '/cards/:cardId/merge',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(await kanbanService.getMergeInfo(readParam(req, 'cardId'), {
      source: readBranch(req.query.source),
      target: readBranch(req.query.target),
    })));
  }),
);

/** Merges the card's branch into `target`; on conflicts the card's agent resolves them. */
router.post(
  '/cards/:cardId/merge',
  asyncHandler(async (req: Request, res: Response) => {
    const body = readBody(req);
    const target = readBranch(body.target);
    if (!target) {
      throw invalid('target is required.');
    }
    const result = await kanbanService.mergeCard(readParam(req, 'cardId'), {
      source: readBranch(body.source),
      target,
      // Pushing is the default: a merge that stays local is the doubt this exists to remove.
      push: body.push !== false,
      userId: readUserId(req),
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/cards/:cardId/run',
  asyncHandler(async (req: Request, res: Response) => {
    const body = readBody(req);
    const card = await kanbanService.startRun(readParam(req, 'cardId'), {
      userId: readUserId(req),
      newSession: body.newSession === true,
    });
    res.json(createApiSuccessResponse(card));
  }),
);

router.post(
  '/cards/:cardId/stop',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(await kanbanService.stopRun(readParam(req, 'cardId'))));
  }),
);

export default router;
