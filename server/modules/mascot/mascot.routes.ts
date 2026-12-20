import express from 'express';
import type { Request, Response } from 'express';

import { mascotService } from '@/modules/mascot/services/mascot.service.js';
import type { LLMProvider } from '@/shared/types.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

type AuthenticatedRequest = Request & { user?: { id?: number | string } };

const router = express.Router();

function invalid(message: string): AppError {
  return new AppError(message, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
}

function readUserId(request: Request): number {
  const userId = Number((request as AuthenticatedRequest).user?.id);
  if (!Number.isInteger(userId)) {
    throw new AppError('Authentication required.', { code: 'UNAUTHORIZED', statusCode: 401 });
  }
  return userId;
}

function readProjectId(request: Request): string {
  const value = request.params.projectId;
  if (typeof value !== 'string' || !value.trim()) throw invalid('projectId is required.');
  return value;
}

/** An absent or empty cardId means the project-level conversation. */
function readCardId(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw invalid('cardId must be a string.');
  return value.trim() || null;
}

/** Finds or creates the mascot conversation of a project, or of one of its cards. */
router.post(
  '/projects/:projectId/session',
  asyncHandler(async (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
    const result = mascotService.ensureSession(readUserId(req), readProjectId(req), readCardId(body.cardId));
    res.json(createApiSuccessResponse({ ...result, isMascot: true }));
  }),
);

/** Returns the existing mascot conversation without creating one (`session: null` when there is none). */
router.get(
  '/projects/:projectId/session',
  asyncHandler(async (req: Request, res: Response) => {
    const result = mascotService.findSession(readUserId(req), readProjectId(req), readCardId(req.query.cardId));
    res.json(createApiSuccessResponse(result ? { ...result, isMascot: true } : null));
  }),
);

/** The model mascot conversations run with (Opus by default), shown in the iOS settings. */
router.get(
  '/model',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(createApiSuccessResponse(mascotService.getSelection()));
  }),
);

/** Changes the mascot model; it applies from the next message of every mascot conversation. */
router.put(
  '/model',
  asyncHandler(async (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
    if (typeof body.model !== 'string' || !body.model.trim()) throw invalid('model is required.');
    const provider = body.provider ?? 'claude';
    if (typeof provider !== 'string' || !['claude', 'codex', 'cursor', 'opencode'].includes(provider)) {
      throw invalid('Unsupported provider.');
    }
    await mascotService.setModel(body.model, provider as LLMProvider);
    res.json(createApiSuccessResponse(mascotService.getSelection()));
  }),
);

export default router;
