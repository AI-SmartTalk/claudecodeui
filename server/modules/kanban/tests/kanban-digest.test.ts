import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import { closeConnection, getConnection, initializeDatabase, kanbanDb, projectsDb } from '@/modules/database/index.js';
import kanbanRoutes from '@/modules/kanban/kanban.routes.js';
import { kanbanDigestService } from '@/modules/kanban/services/kanban-digest.service.js';

async function withProject(run: (projectId: string) => Promise<void> | void): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const dir = await mkdtemp(path.join(tmpdir(), 'kanban-digest-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  try {
    await run(projectsDb.createProjectPath(dir)!.project!.project_id);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

const newCard = (projectId: string, title: string) =>
  kanbanDb.createCard({ projectId, title, description: '', columnKey: 'todo', provider: 'claude', model: null, attachments: [] });

/** Pushes every stored date of the project's cards and comments into the past. */
function ageData(): void {
  const past = '2020-01-01 00:00:00';
  const db = getConnection();
  db.prepare('UPDATE kanban_cards SET created_at = ?, updated_at = ?, column_changed_at = NULL').run(past, past);
  db.prepare('UPDATE kanban_card_comments SET created_at = ?').run(past);
}

test('a first visit summarises the whole board', async () => {
  await withProject((projectId) => {
    newCard(projectId, 'A');
    newCard(projectId, 'B');
    const digest = kanbanDigestService.getDigest(1, projectId);
    assert.equal(digest.isFirstVisit, true);
    assert.equal(digest.since, null);
    assert.equal(digest.counts.created, 2);
    assert.equal(digest.highlights.length, 2);
  });
});

test('after a visit the counters are zero until something moves, then a card sent to review is "to_test"', async () => {
  await withProject((projectId) => {
    const card = newCard(projectId, 'Feature');
    ageData();
    kanbanDigestService.markVisited(1, projectId);

    const quiet = kanbanDigestService.getDigest(1, projectId);
    assert.equal(quiet.isFirstVisit, false);
    assert.deepEqual(quiet.counts, { created: 0, finished: 0, toTest: 0, failed: 0, merged: 0, running: 0 });
    assert.deepEqual(quiet.highlights, []);

    // The visit is stored with millisecond precision; stored dates have second precision.
    getConnection().prepare("UPDATE project_visits SET last_seen_at = '2020-06-01T00:00:00.000Z'").run();
    kanbanDb.updateCard(card.id, { columnKey: 'review' });
    kanbanDb.addComment({ cardId: card.id, author: 'agent', body: 'Fait, à tester.' });
    kanbanDb.addComment({ cardId: card.id, author: 'system', body: 'bruit' });

    const digest = kanbanDigestService.getDigest(1, projectId);
    assert.equal(digest.counts.finished, 1);
    assert.deepEqual(digest.highlights.map((h) => h.kind), ['to_test']);
    assert.equal(digest.highlights[0].cardId, card.id);
  });
});

test('failed, merged, running, comments and the 10-event cap', async () => {
  await withProject((projectId) => {
    const failed = newCard(projectId, 'Failed');
    const merged = newCard(projectId, 'Merged');
    const running = newCard(projectId, 'Running');
    const replied = newCard(projectId, 'Replied');
    ageData();
    kanbanDigestService.markVisited(1, projectId);
    getConnection().prepare("UPDATE project_visits SET last_seen_at = '2020-06-01T00:00:00.000Z'").run();

    kanbanDb.updateCard(failed.id, { agentStatus: 'failed', agentError: 'boom' });
    kanbanDb.updateCard(merged.id, { mergeStatus: 'merged' });
    kanbanDb.updateCard(running.id, { agentStatus: 'running' });
    kanbanDb.addComment({ cardId: replied.id, author: 'agent', body: 'Une réponse' });
    kanbanDb.addComment({ cardId: replied.id, author: 'user', body: 'Un avis' });

    const digest = kanbanDigestService.getDigest(1, projectId);
    assert.deepEqual(digest.highlights.map((h) => h.kind).sort(), ['agent_reply', 'commented', 'failed', 'merged']);
    assert.equal(digest.highlights.find((h) => h.kind === 'failed')?.excerpt, 'boom');
    assert.equal(digest.counts.failed, 1);
    assert.equal(digest.counts.merged, 1);
    assert.equal(digest.counts.running, 1);
    assert.deepEqual(digest.running.map((r) => r.cardId), [running.id]);

    for (let i = 0; i < 12; i += 1) newCard(projectId, `Extra ${i}`);
    const capped = kanbanDigestService.getDigest(1, projectId);
    assert.equal(capped.highlights.length, 10);
    assert.equal(capped.counts.created, 12);
  });
});

test('an explicit since overrides the stored visit', async () => {
  await withProject((projectId) => {
    newCard(projectId, 'A');
    kanbanDigestService.markVisited(1, projectId);
    const future = new Date(Date.now() + 3_600_000).toISOString();
    assert.equal(kanbanDigestService.getDigest(1, projectId, '2000-01-01T00:00:00Z').counts.created, 1);
    assert.equal(kanbanDigestService.getDigest(1, projectId, future).counts.created, 0);
  });
});

test('visits are isolated per user and per project', async () => {
  await withProject((projectId) => {
    newCard(projectId, 'A');
    kanbanDigestService.markVisited(1, projectId);
    assert.equal(kanbanDigestService.getDigest(1, projectId).isFirstVisit, false);
    assert.equal(kanbanDigestService.getDigest(2, projectId).isFirstVisit, true);
    const other = projectsDb.createProjectPath(path.join(tmpdir(), 'kanban-digest-other'))?.project?.project_id;
    if (other) assert.equal(kanbanDigestService.getDigest(1, other).isFirstVisit, true);
  });
});

test('unknown projects are refused', async () => {
  await withProject(() => {
    assert.throws(() => kanbanDigestService.getDigest(1, 'nope'), /introuvable/);
    assert.throws(() => kanbanDigestService.markVisited(1, 'nope'), /introuvable/);
  });
});

test('routes: digest and visit parse the user and since', async () => {
  await withProject(async (projectId) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { user: { id: number } }).user = { id: 7 };
      next();
    });
    app.use('/api/kanban', kanbanRoutes);
    const server = app.listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/kanban/projects/${projectId}`;
      const first = await (await fetch(`${base}/digest`)).json() as { data: { isFirstVisit: boolean } };
      assert.equal(first.data.isFirstVisit, true);
      assert.equal((await fetch(`${base}/digest?since=garbage`)).status, 400);
      assert.equal((await fetch(`${base}/visit`, { method: 'POST' })).status, 200);
      const after = await (await fetch(`${base}/digest`)).json() as { data: { isFirstVisit: boolean } };
      assert.equal(after.data.isFirstVisit, false);
    } finally {
      server.close();
    }
  });
});
