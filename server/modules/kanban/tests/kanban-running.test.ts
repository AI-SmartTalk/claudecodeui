import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, kanbanDb, projectsDb } from '@/modules/database/index.js';
import { kanbanService } from '@/modules/kanban/services/kanban.service.js';

test('listRunningCards returns running and blocked cards of every project, with the project name', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'kanban-running-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    assert.deepEqual(kanbanService.listRunningCards(), []);

    const alpha = projectsDb.createProjectPath('/workspace/alpha').project;
    const beta = projectsDb.createProjectPath('/workspace/beta').project;
    assert.ok(alpha && beta);
    const input = { description: '', column: 'in_progress' as const, provider: 'claude', model: null, attachments: [] };
    const running = kanbanService.createCard(alpha.project_id, { ...input, title: 'Running' });
    const blocked = kanbanService.createCard(beta.project_id, { ...input, title: 'Blocked' });
    kanbanService.createCard(alpha.project_id, { ...input, title: 'Idle' });
    assert.ok(kanbanDb.transitionAgentStatus(running.id, 'idle', { agentStatus: 'running' }));
    assert.ok(kanbanDb.transitionAgentStatus(blocked.id, 'idle', { agentStatus: 'blocked' }));

    const cards = kanbanService.listRunningCards();
    assert.deepEqual(
      cards.map((card) => [card.title, card.agentStatus, card.projectName]).sort(),
      [['Blocked', 'blocked', 'beta'], ['Running', 'running', 'alpha']],
    );
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
