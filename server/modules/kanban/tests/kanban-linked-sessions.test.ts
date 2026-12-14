import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, kanbanDb, projectsDb } from '@/modules/database/index.js';
import { kanbanService } from '@/modules/kanban/services/kanban.service.js';

test('listLinkedSessionIds returns only conversations linked to a card, once each', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'kanban-linked-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    assert.deepEqual(kanbanService.listLinkedSessionIds(), []);

    const created = projectsDb.createProjectPath('/workspace/linked');
    assert.ok(created.project);
    const projectId = created.project.project_id;
    const first = kanbanService.createCard(projectId, { title: 'A', description: '', column: 'todo', provider: 'claude', model: null, attachments: [] });
    const second = kanbanService.createCard(projectId, { title: 'B', description: '', column: 'todo', provider: 'claude', model: null, attachments: [] });
    kanbanDb.linkSession(first.id, 'session-1');
    kanbanDb.linkSession(first.id, 'session-2');
    kanbanDb.linkSession(second.id, 'session-2');

    assert.deepEqual(kanbanService.listLinkedSessionIds().sort(), ['session-1', 'session-2']);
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
