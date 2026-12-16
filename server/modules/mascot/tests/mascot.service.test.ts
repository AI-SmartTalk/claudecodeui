import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, kanbanDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { mascotService } from '@/modules/mascot/services/mascot.service.js';
import { sessionsService } from '@/modules/providers/index.js';

async function withIsolatedDatabase(runTest: (workspace: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'mascot-'));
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

test('the same project or card always gets the same mascot session', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const card = kanbanDb.createCard({
      projectId, title: 'Exporter en CSV', description: 'Un bouton', columnKey: 'todo', provider: 'claude', model: null, attachments: [],
    } as never);

    assert.equal(mascotService.findSession(1, projectId, null), null);
    const first = mascotService.ensureSession(1, projectId, null);
    const second = mascotService.ensureSession(1, projectId, null);
    assert.equal(first.isNew, true);
    assert.equal(second.isNew, false);
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(mascotService.findSession(1, projectId, null)?.sessionId, first.sessionId);

    const cardFirst = mascotService.ensureSession(1, projectId, card.id);
    assert.notEqual(cardFirst.sessionId, first.sessionId);
    assert.equal(mascotService.ensureSession(1, projectId, card.id).sessionId, cardFirst.sessionId);
    // Another user has their own conversation.
    assert.notEqual(mascotService.ensureSession(2, projectId, null).sessionId, first.sessionId);

    assert.throws(() => mascotService.ensureSession(1, projectId, 'nope'), /Carte introuvable/);
    assert.throws(() => mascotService.ensureSession(1, 'nope', null), /Projet introuvable/);
  });
});

test('a mascot session whose row was deleted is recreated', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const first = mascotService.ensureSession(1, projectId, null);
    sessionsDb.deleteSessionById(first.sessionId);
    const again = mascotService.ensureSession(1, projectId, null);
    assert.equal(again.isNew, true);
    assert.notEqual(again.sessionId, first.sessionId);
  });
});

test('mascot sessions are hidden from every conversation list but ordinary ones stay', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const mascot = mascotService.ensureSession(1, projectId, null);
    const ordinary = sessionsService.createAppSession('claude', workspace, 'Une vraie conversation');

    const recent = sessionsService.listRecentSessions(50, 0);
    assert.deepEqual(recent.conversations.map((entry) => entry.sessionId), [ordinary.sessionId]);
    assert.equal(recent.total, 1);
    assert.deepEqual(sessionsDb.getSessionsByProjectPath(workspace).map((row) => row.session_id), [ordinary.sessionId]);
    assert.deepEqual(sessionsDb.getSessionsByProjectPathPage(workspace, 10, 0).map((row) => row.session_id), [ordinary.sessionId]);
    assert.equal(sessionsDb.countSessionsByProjectPath(workspace), 1);
    assert.deepEqual(sessionsDb.getAllSessions().map((row) => row.session_id), [ordinary.sessionId]);

    assert.equal(sessionsService.getSessionDetailsById(mascot.sessionId).isMascot, true);
    assert.equal(sessionsService.getSessionDetailsById(ordinary.sessionId).isMascot, false);
  });
});

test('the system prompt gives the persona, and the card context for a card session', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const card = kanbanDb.createCard({
      projectId, title: 'Exporter en CSV', description: 'Un bouton export', columnKey: 'review', provider: 'claude', model: null, attachments: [],
    } as never);
    kanbanDb.addComment({ cardId: card.id, author: 'agent', body: 'Export terminé, tests verts.', delivered: true });

    const projectPrompt = mascotService.buildSystemPrompt(mascotService.ensureSession(1, projectId, null).sessionId)!;
    assert.match(projectPrompt, /tutoies/);
    assert.match(projectPrompt, /kanban_run_card/);
    assert.match(projectPrompt, /kanban_create_card/);
    assert.doesNotMatch(projectPrompt, /Carte en cours/);

    const cardPrompt = mascotService.buildSystemPrompt(mascotService.ensureSession(1, projectId, card.id).sessionId)!;
    assert.match(cardPrompt, /Exporter en CSV/);
    assert.match(cardPrompt, /Export terminé, tests verts\./);
    assert.match(cardPrompt, new RegExp(card.id));

    const ordinary = sessionsService.createAppSession('claude', workspace, 'Autre');
    assert.equal(mascotService.buildSystemPrompt(ordinary.sessionId), null);
  });
});

test('mascot sessions run on the mascot model, Opus by default; other sessions are untouched', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const mascot = mascotService.ensureSession(1, projectId, null);
    const ordinary = sessionsService.createAppSession('claude', workspace, 'Agent de carte');

    assert.equal(mascotService.getModel(), 'opus');
    assert.equal(mascotService.resolveSessionModel(mascot.sessionId), 'opus');
    assert.equal(mascotService.resolveSessionModel(ordinary.sessionId), null);

    // Read every turn: an existing conversation switches at its next message.
    assert.equal(await mascotService.setModel(' sonnet '), 'sonnet');
    assert.equal(mascotService.resolveSessionModel(mascot.sessionId), 'sonnet');
    assert.equal(mascotService.resolveSessionModel(ordinary.sessionId), null);

    await assert.rejects(() => mascotService.setModel('gpt-9'), /indisponible/);
    assert.equal(mascotService.getModel(), 'sonnet');
  });
});
