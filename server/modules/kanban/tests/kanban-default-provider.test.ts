import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb } from '@/modules/database/index.js';
import { kanbanService } from '@/modules/kanban/services/kanban.service.js';

async function withIsolatedDatabase(runTest: (workspace: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'kanban-default-provider-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    await runTest(tempDirectory);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

const base = { description: '', column: 'backlog' as const, model: null, attachments: [] };

test('new cards follow the board default agent; an explicit agent still wins', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    assert.equal((await kanbanService.updateSettings(projectId, {})).defaultProvider, 'claude');

    const settings = await kanbanService.updateSettings(projectId, { defaultProvider: 'codex' });
    assert.equal(settings.defaultProvider, 'codex');
    assert.equal(kanbanService.createCard(projectId, { ...base, title: 'A' }).provider, 'codex');
    assert.equal(kanbanService.createCard(projectId, { ...base, title: 'B', provider: 'claude' }).provider, 'claude');
  });
});

test('switching a card to another agent drops its model and never starts it', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const card = kanbanService.createCard(projectId, { ...base, title: 'C', column: 'todo', provider: 'claude', model: 'opus' });

    const switched = await kanbanService.updateCard(card.id, { provider: 'codex' });
    assert.equal(switched.provider, 'codex');
    assert.equal(switched.model, null);
    assert.equal(switched.column, 'todo');
    assert.equal(switched.agentStatus, 'idle');

    const explicit = await kanbanService.updateCard(card.id, { provider: 'claude', model: 'opus' });
    assert.equal(explicit.model, 'opus');
  });
});
