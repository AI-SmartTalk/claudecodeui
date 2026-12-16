import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import { closeConnection, getConnection, initializeDatabase, kanbanDb, projectsDb } from '@/modules/database/index.js';
import kanbanRoutes from '@/modules/kanban/kanban.routes.js';
import { kanbanActivityService } from '@/modules/kanban/services/kanban-activity.service.js';
import { setKanbanRuntime } from '@/modules/kanban/services/kanban.service.js';

type Projects = { alpha: string; beta: string; archived: string };

/** A fresh database with three projects under a temp dir; `archived` is archived. */
async function withProjects(run: (projects: Projects) => Promise<void> | void): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const dir = await mkdtemp(path.join(tmpdir(), 'kanban-activity-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  try {
    const create = (name: string) => projectsDb.createProjectPath(path.join(dir, name))!.project!.project_id;
    const projects = { alpha: create('alpha'), beta: create('beta'), archived: create('archived') };
    projectsDb.updateProjectIsArchivedById(projects.archived, true);
    await run(projects);
  } finally {
    setKanbanRuntime({ sync: null });
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

const newCard = (projectId: string, title: string, columnKey: 'todo' | 'in_progress' | 'review' | 'ai_test' = 'todo') =>
  kanbanDb.createCard({ projectId, title, description: '', columnKey, provider: 'claude', model: null, attachments: [] });

/** Moves every stored date into the past so only what happens next is "new". */
function ageData(): void {
  const past = '2020-01-01 00:00:00';
  const db = getConnection();
  db.prepare('UPDATE kanban_cards SET created_at = ?, updated_at = ?, column_changed_at = NULL').run(past, past);
  db.prepare('UPDATE kanban_card_comments SET created_at = ?').run(past);
  db.prepare('UPDATE kanban_card_sessions SET created_at = ?').run(past);
}

const SINCE = '2021-01-01T00:00:00.000Z';

test('the feed merges every active project, newest first, with project and card labels', async () => {
  await withProjects(({ alpha, beta, archived }) => {
    const a = newCard(alpha, 'Alpha card');
    const b = newCard(beta, 'Beta card');
    newCard(archived, 'Hidden card');
    const feed = kanbanActivityService.listActivity({ since: null, limit: null });
    assert.equal(feed.since, null);
    assert.equal(feed.hasMore, false);
    assert.deepEqual(feed.events.map((event) => event.kind), ['created', 'created']);
    const byCard = new Map(feed.events.map((event) => [event.cardId, event]));
    assert.equal(byCard.get(a.id)?.projectName, 'alpha');
    assert.equal(byCard.get(b.id)?.cardTitle, 'Beta card');
    assert.equal(byCard.get(b.id)?.projectId, beta);
    assert.match(byCard.get(a.id)!.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.ok(byCard.get(a.id)!.summary.length > 0);
    assert.ok(byCard.get(a.id)!.id.startsWith('created:'));
  });
});

test('each kind of event is deduced from the stored card, sessions and comments', async () => {
  await withProjects(({ alpha, beta }) => {
    const started = newCard(alpha, 'Started', 'in_progress');
    const aiTest = newCard(alpha, 'Self-check');
    const toTest = newCard(beta, 'To test');
    const done = newCard(beta, 'Done');
    const failed = newCard(alpha, 'Failed');
    const merged = newCard(beta, 'Merged');
    const commented = newCard(alpha, 'Commented');
    ageData();

    kanbanDb.linkSession(started.id, 'session-1');
    kanbanDb.updateCard(aiTest.id, { columnKey: 'ai_test' });
    kanbanDb.updateCard(toTest.id, { columnKey: 'review' });
    kanbanDb.addComment({ cardId: toTest.id, author: 'agent', body: 'Fait :\n  la page est prête.' });
    kanbanDb.updateCard(done.id, { columnKey: 'done' });
    kanbanDb.addComment({ cardId: failed.id, author: 'system', body: 'Échec de l\'agent : timeout' });
    kanbanDb.updateCard(failed.id, { agentStatus: 'failed', agentError: 'timeout' });
    kanbanDb.updateCard(merged.id, { mergeStatus: 'merged', mergeTarget: 'main' });
    kanbanDb.addComment({ cardId: merged.id, author: 'system', body: 'Fusionnée : feat → main (abc1234), poussée sur origin/main.' });
    kanbanDb.addComment({ cardId: commented.id, author: 'user', body: 'Peux-tu changer la couleur ?' });
    kanbanDb.addComment({ cardId: commented.id, author: 'system', body: 'Agent arrêté.' });

    const feed = kanbanActivityService.listActivity({ since: SINCE, limit: null });
    const kinds = feed.events.map((event) => `${event.kind}:${event.cardTitle}`).sort();
    assert.deepEqual(kinds, [
      'agent_finished:To test',
      'agent_started:Started',
      'ai_test:Self-check',
      'commented:Commented',
      'deployed:Merged',
      'done:Done',
      'failed:Failed',
      'merged:Merged',
      'to_test:To test',
    ]);
    const reply = feed.events.find((event) => event.kind === 'agent_finished');
    assert.equal(reply?.summary, 'Fait : la page est prête.');
    assert.equal(feed.events.find((event) => event.kind === 'merged')?.summary, 'Fusionnée dans main.');
    assert.equal(feed.since, SINCE);
  });
});

test('a failed card without the runner note still yields one failed event', async () => {
  await withProjects(({ alpha }) => {
    const card = newCard(alpha, 'Old failure');
    ageData();
    kanbanDb.updateCard(card.id, { agentStatus: 'failed', agentError: 'crash' });
    const feed = kanbanActivityService.listActivity({ since: SINCE, limit: null });
    assert.deepEqual(feed.events.map((event) => [event.kind, event.summary]), [['failed', 'crash']]);
  });
});

test('limit cuts the newest events and reports hasMore', async () => {
  await withProjects(({ alpha }) => {
    for (let index = 0; index < 5; index += 1) newCard(alpha, `Card ${index}`);
    const page = kanbanActivityService.listActivity({ since: null, limit: 3 });
    assert.equal(page.events.length, 3);
    assert.equal(page.hasMore, true);
    assert.equal(kanbanActivityService.listActivity({ since: null, limit: 0 }).events.length, 1);
  });
});

test('overview: counts per column, running agents with their last step, favourites first', async () => {
  await withProjects(({ alpha, beta }) => {
    newCard(alpha, 'Todo');
    const running = newCard(alpha, 'Running', 'in_progress');
    kanbanDb.transitionAgentStatus(running.id, 'idle', { agentStatus: 'running' });
    kanbanDb.linkSession(running.id, 'session-live');
    getConnection().prepare('INSERT INTO sessions (session_id, provider) VALUES (?, ?)').run('session-live', 'claude');
    setKanbanRuntime({
      sync: null,
      isSessionBusy: () => true,
      readActivity: () => [{ kind: 'tool', label: 'Édite', detail: 'App.swift', at: '2026-01-01T00:00:00Z' }],
    });
    newCard(beta, 'Beta');
    projectsDb.updateProjectIsStarredById(beta, true);
    newCard(alpha, 'Review me', 'review');
    newCard(alpha, 'AI checks', 'ai_test');

    const overview = kanbanActivityService.getOverview(7, new Date());
    assert.deepEqual(overview.projects.map((project) => project.projectName), ['beta', 'alpha']);
    const [betaOverview, alphaOverview] = overview.projects;
    assert.equal(betaOverview.isStarred, true);
    assert.equal(alphaOverview.isStarred, false);
    assert.equal(alphaOverview.autopilot, false);
    assert.deepEqual(alphaOverview.counts, { backlog: 0, todo: 1, in_progress: 1, ai_test: 1, review: 1, done: 0 });
    assert.equal(alphaOverview.total, 4);
    assert.deepEqual(alphaOverview.toTest.map((card) => [card.title, card.column]), [['AI checks', 'ai_test'], ['Review me', 'review']]);
    assert.ok(alphaOverview.toTest.every((card) => typeof card.since === 'string'));
    assert.equal(alphaOverview.running.length, 1);
    assert.equal(alphaOverview.running[0].title, 'Running');
    assert.ok(alphaOverview.running[0].since);
    assert.deepEqual(alphaOverview.running[0].lastAction, { label: 'Édite', detail: 'App.swift', at: '2026-01-01T00:00:00Z' });
    assert.ok(alphaOverview.lastActivityAt);
    assert.ok(alphaOverview.recentEventCount >= 3);
    assert.equal(alphaOverview.lastSeenAt, null);
    assert.ok(alphaOverview.projectPath.endsWith('alpha'));
  });
});

test('overview: an empty board has no activity and old events are not "recent"', async () => {
  await withProjects(({ alpha }) => {
    newCard(alpha, 'Old');
    ageData();
    const overview = kanbanActivityService.getOverview(null);
    const alphaOverview = overview.projects.find((project) => project.projectId === alpha)!;
    assert.equal(alphaOverview.recentEventCount, 0);
    assert.equal(alphaOverview.lastActivityAt, '2020-01-01T00:00:00Z');
    const beta = overview.projects.find((project) => project.projectName === 'beta')!;
    assert.equal(beta.lastActivityAt, null);
    assert.equal(beta.total, 0);
    assert.equal(overview.projects.some((project) => project.projectName === 'archived'), false);
  });
});

test('routes: activity validates since/limit and overview answers', async () => {
  await withProjects(async ({ alpha }) => {
    newCard(alpha, 'Card');
    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { user: { id: number } }).user = { id: 7 };
      next();
    });
    app.use('/api/kanban', kanbanRoutes);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/kanban`;
      const feed = await (await fetch(`${base}/activity?limit=10`)).json() as { data: { events: unknown[] } };
      assert.equal(feed.data.events.length, 1);
      assert.equal((await fetch(`${base}/activity?since=garbage`)).status, 400);
      assert.equal((await fetch(`${base}/activity?limit=abc`)).status, 400);
      assert.equal((await fetch(`${base}/activity?limit=0`)).status, 400);
      const future = await (await fetch(`${base}/activity?since=2999-01-01T00:00:00Z`)).json() as { data: { events: unknown[] } };
      assert.deepEqual(future.data.events, []);
      const overview = await (await fetch(`${base}/overview`)).json() as { data: { projects: Array<{ projectName: string }> } };
      assert.deepEqual(overview.data.projects.map((project) => project.projectName).sort(), ['alpha', 'beta']);
    } finally {
      server.close();
    }
  });
});

test('overview: the board\'s autopilot is reported per project (the galaxy\'s ships)', async () => {
  await withProjects(({ alpha, beta }) => {
    newCard(alpha, 'Queued');
    newCard(beta, 'Idle');
    kanbanDb.saveBoard(alpha, { autopilot: true });
    const overview = kanbanActivityService.getOverview(null);
    assert.equal(overview.projects.find((project) => project.projectId === alpha)!.autopilot, true);
    assert.equal(overview.projects.find((project) => project.projectId === beta)!.autopilot, false);
  });
});
