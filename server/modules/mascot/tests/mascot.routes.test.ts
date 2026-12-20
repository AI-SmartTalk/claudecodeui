import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, initializeDatabase, projectsDb } from '@/modules/database/index.js';
import mascotRoutes from '@/modules/mascot/mascot.routes.js';
import { AppError } from '@/shared/utils.js';

test('POST is idempotent, GET never creates, and bad input is refused', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'mascot-routes-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  const projectId = projectsDb.createProjectPath(tempDirectory)!.project!.project_id;

  const app = express().use(express.json());
  app.use((req, _res, next) => { (req as Request & { user?: { id: number } }).user = { id: 1 }; next(); });
  app.use('/api/mascot', mascotRoutes);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = error instanceof AppError ? error.statusCode : 500;
    res.status(status).json({ success: false, error: String(error) });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mascot/projects`;
  const post = (id: string, body: unknown) => fetch(`${base}/${id}/session`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  try {
    const before = await (await fetch(`${base}/${projectId}/session`)).json() as { data: unknown };
    assert.equal(before.data, null);

    const first = await (await post(projectId, {})).json() as { data: { sessionId: string; isNew: boolean; isMascot: boolean; provider: string } };
    const second = await (await post(projectId, {})).json() as { data: { sessionId: string; isNew: boolean } };
    assert.equal(first.data.isNew, true);
    assert.equal(first.data.isMascot, true);
    assert.equal(second.data.isNew, false);
    assert.equal(second.data.sessionId, first.data.sessionId);

    const found = await (await fetch(`${base}/${projectId}/session`)).json() as { data: { sessionId: string } };
    assert.equal(found.data.sessionId, first.data.sessionId);

    assert.equal((await post(projectId, { cardId: 42 })).status, 400);
    assert.equal((await post('missing', {})).status, 404);

    // The mascot model: Opus until changed, validated against the Claude catalog.
    const modelUrl = base.replace(/\/projects$/, '/model');
    const put = (body: unknown) => fetch(modelUrl, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.deepEqual(((await (await fetch(modelUrl)).json()) as { data: unknown }).data, { provider: 'claude', model: 'opus' });
    assert.equal((await put({ model: 'sonnet' })).status, 200);
    assert.deepEqual(((await (await fetch(modelUrl)).json()) as { data: unknown }).data, { provider: 'claude', model: 'sonnet' });
    assert.equal((await put({ model: 'gpt-9' })).status, 400);
    assert.equal((await put({})).status, 400);
    assert.equal((await put({ model: 'gpt-6-luna', provider: 'codex' })).status, 200);
    assert.deepEqual(((await (await fetch(modelUrl)).json()) as { data: unknown }).data, { provider: 'codex', model: 'gpt-6-luna' });
    const codex = await (await post(projectId, {})).json() as { data: { sessionId: string; provider: string } };
    assert.equal(codex.data.provider, 'codex');
    assert.notEqual(codex.data.sessionId, first.data.sessionId);
    assert.equal((await put({ model: 'opus', provider: 'codex' })).status, 400);
    assert.equal((await put({ model: 'opus', provider: 42 })).status, 400);
    assert.equal((await put({ model: 'opus', provider: 'unknown' })).status, 400);
    assert.equal((await put({ model: 'opus' })).status, 200);
    const restored = await (await post(projectId, {})).json() as { data: { sessionId: string } };
    assert.equal(restored.data.sessionId, first.data.sessionId);
  } finally {
    server.close();
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
