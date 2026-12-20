import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { appConfigDb, closeConnection, getConnection, initializeDatabase, kanbanDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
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

test('provider changes preserve hidden histories and use the selected model for project and card sessions', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const card = kanbanDb.createCard({ projectId, title: 'Carte', description: '', columnKey: 'todo', provider: 'claude', model: null, attachments: [] } as never);
    const claude = mascotService.ensureSession(1, projectId, null);
    sessionsDb.setSessionModel(claude.sessionId, 'opus');
    await mascotService.setModel('gpt-6-luna', 'codex');
    const codex = mascotService.ensureSession(1, projectId, null);
    const cardCodex = mascotService.ensureSession(1, projectId, card.id);
    assert.equal(codex.provider, 'codex');
    assert.equal(sessionsDb.getSessionById(codex.sessionId)?.model, 'gpt-6-luna');
    assert.notEqual(codex.sessionId, claude.sessionId);
    assert.equal(mascotService.resolveSessionModel(codex.sessionId), 'gpt-6-luna');
    assert.equal(mascotService.resolveSessionModel(cardCodex.sessionId), 'gpt-6-luna');
    assert.equal(mascotService.resolveSessionModel(claude.sessionId), 'opus');
    assert.match(mascotService.buildSystemPrompt(cardCodex.sessionId)!, /Carte en cours/);
    assert.deepEqual(sessionsDb.getSessionsByProjectPath(workspace), []);
    await assert.rejects(() => mascotService.setModel('opus', 'codex'), /indisponible/);
    assert.deepEqual(mascotService.getSelection(), { provider: 'codex', model: 'gpt-6-luna' });
    await mascotService.setModel('sonnet', 'claude');
    assert.equal(mascotService.ensureSession(1, projectId, null).sessionId, claude.sessionId);
    await mascotService.setModel('gpt-6-astra', 'codex');
    assert.equal(mascotService.ensureSession(1, projectId, null).sessionId, codex.sessionId);
    assert.equal(mascotService.resolveSessionModel(codex.sessionId), 'gpt-6-astra');
  });
});


test('legacy model preference remains Claude and malformed new preferences fall back safely', async () => {
  await withIsolatedDatabase(async () => {
    appConfigDb.set('mascot_model', 'haiku');
    assert.deepEqual(mascotService.getSelection(), { provider: 'claude', model: 'haiku' });
    appConfigDb.set('mascot_selection', '{broken');
    assert.deepEqual(mascotService.getSelection(), { provider: 'claude', model: 'haiku' });
  });
});


test('migrates the old single-provider mascot mapping without losing its session', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const first = mascotService.ensureSession(1, projectId, null);
    const db = getConnection();
    db.exec(`ALTER TABLE mascot_sessions RENAME TO mascot_sessions_new;
      CREATE TABLE mascot_sessions (
        user_id INTEGER NOT NULL, project_id TEXT NOT NULL, card_id TEXT DEFAULT NULL,
        card_key TEXT NOT NULL DEFAULT '', session_id TEXT NOT NULL, provider TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (user_id, project_id, card_key));
      INSERT INTO mascot_sessions SELECT * FROM mascot_sessions_new;
      DROP TABLE mascot_sessions_new;`);
    await initializeDatabase();
    assert.equal(mascotService.ensureSession(1, projectId, null).sessionId, first.sessionId);
    await mascotService.setModel('gpt-6-luna', 'codex');
    const second = mascotService.ensureSession(1, projectId, null);
    assert.notEqual(second.sessionId, first.sessionId);
    assert.equal(sessionsDb.getSessionById(first.sessionId)?.provider, 'claude');
    assert.deepEqual(sessionsDb.getSessionsByProjectPath(workspace), []);
  });
});
