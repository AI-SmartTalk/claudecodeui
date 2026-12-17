import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, kanbanDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { createKanbanAgentRunner, detectUsageLimit } from '@/modules/kanban/services/kanban-agent.service.js';
import type { KanbanAgentDependencies, KanbanRunOutcome } from '@/modules/kanban/services/kanban-agent.service.js';
import { kanbanService, setKanbanAgentRunner } from '@/modules/kanban/services/kanban.service.js';

async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'kanban-autopilot-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    await runTest();
  } finally {
    setKanbanAgentRunner(null);
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

type PendingTurn = {
  input: Parameters<KanbanAgentDependencies['runTurn']>[0];
  resolve(result: { started: boolean; error: string | null }): void;
};

/** A fake runtime whose turns stay open until the test settles them, with a settable run outcome and clock. */
function createFakeDependencies({ autoFinishAiCheck = true }: { autoFinishAiCheck?: boolean } = {}) {
  const turns: PendingTurn[] = [];
  let sessionCounter = 0;
  const sessions = new Set<string>();
  const state: { outcome: KanbanRunOutcome; now: Date } = {
    outcome: { error: null, usageLimit: null },
    now: new Date('2026-12-12T10:00:00Z'),
  };
  const dependencies: KanbanAgentDependencies = {
    runTurn: (input) => new Promise((resolve) => {
      // The agent's self-check ends on its own unless a test wants to watch it.
      if (autoFinishAiCheck && input.content.startsWith('Phase de test IA')) {
        resolve({ started: true, error: null });
        return;
      }
      turns.push({ input, resolve });
    }),
    abortSession: async () => true,
    isSessionBusy: () => false,
    sessionExists: (sessionId) => sessions.has(sessionId),
    createSession: (provider, projectPath, title) => {
      sessionCounter += 1;
      const id = `session-${sessionCounter}`;
      sessions.add(id);
      sessionsDb.createAppSession(id, provider, projectPath, title);
      return id;
    },
    getDefaultModel: async () => 'opus',
    readLastAssistantMessage: async () => 'Livré : commit abc123 poussé.',
    getProjectPath: (projectId) => projectsDb.getProjectPathById(projectId),
    readRunOutcome: () => state.outcome,
    now: () => state.now,
  };
  return { dependencies, turns, state };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function createProject(): string {
  const created = projectsDb.createProjectPath('/workspace/autopilot');
  assert.ok(created.project);
  return created.project.project_id;
}

function newCard(projectId: string, title: string, column: 'backlog' | 'todo' = 'todo') {
  return kanbanService.createCard(projectId, { title, description: '', column, provider: 'claude', model: null, attachments: [] });
}

test('autopilot works through "to do" one card at a time and moves each to done', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const projectId = createProject();
    const first = newCard(projectId, 'Première');
    const second = newCard(projectId, 'Deuxième');
    newCard(projectId, 'Idée', 'backlog');
    assert.equal(turns.length, 0, 'nothing starts while autopilot is off');

    await kanbanService.updateSettings(projectId, { autopilot: true });
    assert.equal(turns.length, 1);
    assert.match(turns[0].input.content, /Première/);
    assert.match(turns[0].input.content, /CLAUDE\.md/, 'the brief points at the project delivery process');

    turns[0].resolve({ started: true, error: null });
    await flush();
    assert.equal(kanbanService.getCard(first.id).column, 'review');
    assert.equal(turns.length, 2);
    assert.match(turns[1].input.content, /Deuxième/);
    assert.notEqual(turns[1].input.sessionId, turns[0].input.sessionId, 'each card gets its own conversation');

    turns[1].resolve({ started: true, error: null });
    await flush();
    assert.equal(kanbanService.getCard(second.id).column, 'review');
    assert.equal(turns.length, 2, 'the backlog is never picked');
  });
});

test('a card moved to "to do" on an autopilot board starts when the agent is free', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const projectId = createProject();
    await kanbanService.updateSettings(projectId, { autopilot: true });
    const card = newCard(projectId, 'Approuvée plus tard', 'backlog');
    assert.equal(turns.length, 0);

    await kanbanService.updateCard(card.id, { column: 'todo' });
    await flush();
    assert.equal(turns.length, 1);
    assert.equal(kanbanService.getCard(card.id).agentStatus, 'running');
  });
});

test('a usage limit blocks the card, pauses the board, and the board resumes once the limit resets', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns, state } = createFakeDependencies();
    const runner = createKanbanAgentRunner(dependencies);
    setKanbanAgentRunner(runner);
    const projectId = createProject();
    const blocked = newCard(projectId, 'Bloquée');
    const next = newCard(projectId, 'Suivante');
    await kanbanService.updateSettings(projectId, { autopilot: true });

    state.outcome = { error: 'limit', usageLimit: { resetAt: '2026-12-12T14:00:00.000Z', message: 'You\'ve hit your limit · resets 3pm' } };
    turns[0].resolve({ started: true, error: null });
    await flush();

    const card = kanbanService.getCard(blocked.id);
    assert.equal(card.agentStatus, 'blocked');
    assert.equal(card.column, 'todo');
    assert.ok(card.position < kanbanService.getCard(next.id).position, 'the blocked card stays first in line');
    assert.equal(turns.length, 1, 'no other card starts against the same limit');
    assert.equal(kanbanDb.getBoard(projectId).paused_until, '2026-12-12T14:00:00.000Z');

    // Before the reset: still paused.
    await runner.runAutopilotTick();
    assert.equal(turns.length, 1);

    // After it: the blocked card resumes first, with the full brief and a resume note.
    state.now = new Date('2026-12-12T14:01:00Z');
    state.outcome = { error: null, usageLimit: null };
    await runner.runAutopilotTick();
    assert.equal(turns.length, 2);
    assert.equal(turns[1].input.sessionId, turns[0].input.sessionId, 'the blocked card keeps its conversation');
    assert.match(turns[1].input.content, /interrompue/);
    assert.match(turns[1].input.content, /Bloquée/);
    assert.equal(kanbanDb.getBoard(projectId).paused_until, null);

    turns[1].resolve({ started: true, error: null });
    await flush();
    assert.equal(kanbanService.getCard(blocked.id).column, 'review');
    assert.match(turns[2].input.content, /Suivante/);
  });
});

test('resuming by hand lifts the pause before the reset time', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns, state } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const projectId = createProject();
    newCard(projectId, 'Bloquée');
    await kanbanService.updateSettings(projectId, { autopilot: true });
    state.outcome = { error: 'limit', usageLimit: { resetAt: null, message: 'Claude AI usage limit reached' } };
    turns[0].resolve({ started: true, error: null });
    await flush();
    assert.ok(kanbanDb.getBoard(projectId).paused_until, 'an unknown reset still pauses, with a retry time');

    state.outcome = { error: null, usageLimit: null };
    await kanbanService.resumeBoard(projectId);
    assert.equal(turns.length, 2);
  });
});

test('a failed card is skipped by autopilot, and dragging it back to "to do" retries it', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns, state } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const projectId = createProject();
    const failing = newCard(projectId, 'Échoue');
    newCard(projectId, 'Suivante');
    await kanbanService.updateSettings(projectId, { autopilot: true });

    state.outcome = { error: 'Tests en échec', usageLimit: null };
    turns[0].resolve({ started: true, error: null });
    await flush();
    assert.equal(kanbanService.getCard(failing.id).agentStatus, 'failed');
    assert.match(turns[1].input.content, /Suivante/);

    state.outcome = { error: null, usageLimit: null };
    turns[1].resolve({ started: true, error: null });
    await flush();
    assert.equal(turns.length, 2, 'the failed card is not retried on its own');

    await kanbanService.updateCard(failing.id, { column: 'backlog' });
    await kanbanService.updateCard(failing.id, { column: 'todo' });
    await flush();
    assert.equal(turns.length, 3);
    assert.match(turns[2].input.content, /Échoue/);
  });
});

test('stopping a card on an autopilot board takes it out of the queue', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const projectId = createProject();
    const card = newCard(projectId, 'Stoppée');
    await kanbanService.updateSettings(projectId, { autopilot: true });
    const stopped = await kanbanService.stopRun(card.id);
    assert.equal(stopped.column, 'backlog');
    assert.equal(turns.length, 1, 'it is not picked again');
  });
});

test('recover resumes an interrupted card on an autopilot board', async () => {
  await withIsolatedDatabase(async () => {
    const projectId = createProject();
    kanbanDb.saveBoard(projectId, { autopilot: true });
    const card = kanbanDb.createCard({
      projectId, title: 'Interrompue', description: '', columnKey: 'in_progress', provider: 'claude', model: null, attachments: [],
    });
    kanbanDb.updateCard(card.id, { agentStatus: 'running' });

    const { dependencies, turns } = createFakeDependencies();
    await createKanbanAgentRunner(dependencies).recover();
    assert.equal(turns.length, 1);
    assert.match(turns[0].input.content, /interrompue/);
  });
});

test('closing a delivery takes the done cards off the board and lists them under it', async () => {
  await withIsolatedDatabase(async () => {
    const projectId = createProject();
    const done = newCard(projectId, 'Livrée');
    await kanbanService.updateCard(done.id, { column: 'done' });
    newCard(projectId, 'Pas finie');

    const empty = projectsDb.createProjectPath('/workspace/empty').project;
    assert.ok(empty);
    assert.throws(() => kanbanService.closeRelease(empty.project_id, { name: null }), /Aucune carte/);
    const release = kanbanService.closeRelease(projectId, { name: 'Sprint 1' });
    assert.equal(release.cardCount, 1);
    assert.equal(release.name, 'Sprint 1');

    const board = kanbanService.listBoard(projectId);
    assert.deepEqual(board.cards.map((card) => card.title), ['Pas finie']);
    assert.equal(board.releaseCount, 1);
    const releases = kanbanService.listReleases(projectId);
    assert.deepEqual(releases[0].cards.map((card) => card.title), ['Livrée']);
    assert.throws(() => kanbanService.closeRelease(projectId, { name: null }), /Aucune carte/);
  });
});

test('detectUsageLimit reads the reset time of the known notices', () => {
  const now = new Date('2026-12-12T10:00:00Z');
  assert.deepEqual(
    detectUsageLimit({ errors: [], finalReply: 'Claude AI usage limit reached|1765548000', failed: true }, now)?.resetAt,
    new Date(1765548000 * 1000).toISOString(),
  );
  // 10:00 UTC is 11:00 in Paris: "3pm" Paris is four hours away.
  assert.equal(
    detectUsageLimit({ errors: ['You\'ve hit your limit · resets 3pm (Europe/Paris)'], finalReply: null, failed: true }, now)?.resetAt,
    '2026-12-12T14:00:00.000Z',
  );
  // Already past today: tomorrow.
  assert.equal(
    detectUsageLimit({ errors: ['5-hour limit reached ∙ resets 9:30am (UTC)'], finalReply: null, failed: true }, now)?.resetAt,
    '2026-12-13T09:30:00.000Z',
  );
  assert.equal(
    detectUsageLimit({ errors: ['Weekly limit reached · resets Dec 15, 8am (UTC)'], finalReply: null, failed: true }, now)?.resetAt,
    '2026-12-15T08:00:00.000Z',
  );
  assert.equal(detectUsageLimit({ errors: ['429 Too Many Requests'], finalReply: null, failed: true }, now)?.resetAt, null);
});

test('detectUsageLimit ignores an agent that merely talks about limits', () => {
  const now = new Date('2026-12-12T10:00:00Z');
  assert.equal(detectUsageLimit({ errors: [], finalReply: 'J\'ai ajouté un rate limit de 100 requêtes par minute.', failed: false }, now), null);
  assert.equal(detectUsageLimit({ errors: ['tool returned 429'], finalReply: null, failed: false }, now), null);
  assert.equal(detectUsageLimit({ errors: [], finalReply: `${'x'.repeat(500)} usage limit reached`, failed: false }, now), null);
});

test('a finished run records the branch the agent left its work on, and a custom prompt replaces the brief', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner({ ...dependencies, readWorkBranch: async () => 'feat/ajout' }));
    const projectId = createProject();
    const card = newCard(projectId, 'Sur une branche', 'backlog');

    await kanbanService.startRun(card.id, { userId: null, newSession: false });
    turns[0].resolve({ started: true, error: null });
    await flush();
    assert.equal(kanbanService.getCard(card.id).workBranch, 'feat/ajout');

    const runner = createKanbanAgentRunner(dependencies);
    await runner.startRun(card.id, { userId: null, prompt: 'Résous les conflits de fusion.' });
    assert.equal(turns[1].input.content, 'Résous les conflits de fusion.');
  });
});

test('a merge run that ends on the target branch keeps the card\'s work branch', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner({ ...dependencies, readWorkBranch: async () => 'main' }));
    const projectId = createProject();
    const card = newCard(projectId, 'Conflits', 'backlog');
    kanbanDb.updateCard(card.id, { workBranch: 'feat/x', mergeTarget: 'main', mergeStatus: 'resolving' });

    await kanbanService.startRun(card.id, { userId: null, newSession: false });
    turns[0].resolve({ started: true, error: null });
    await flush();
    assert.equal(kanbanService.getCard(card.id).workBranch, 'feat/x');

    kanbanDb.updateCard(card.id, { mergeStatus: 'failed' });
    await kanbanService.startRun(card.id, { userId: null, newSession: false });
    turns[1].resolve({ started: true, error: null });
    await flush();
    assert.equal(kanbanService.getCard(card.id).workBranch, 'feat/x', 'ending on the merge target is not a new work branch');
  });
});

test('feedback left "pending" on a card sent back to "to do" starts nothing and reaches the agent on its next run', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const projectId = createProject();
    await kanbanService.updateSettings(projectId, { autopilot: true });
    const card = newCard(projectId, 'Écran à revoir');
    await flush();
    turns[0].resolve({ started: true, error: null });
    await flush();
    assert.equal(kanbanService.getCard(card.id).column, 'review');

    // Autopilot off while the feedback is written: the comment alone must not start a run.
    await kanbanService.updateSettings(projectId, { autopilot: false });
    await kanbanService.addComment(card.id, { body: 'Le bouton est mal aligné', attachments: [], relaunch: false, pending: true, userId: null });
    await kanbanService.updateCard(card.id, { column: 'todo' });
    await flush();
    assert.equal(turns.length, 1, 'a pending comment starts no run');
    assert.equal(kanbanService.getCard(card.id).column, 'todo');

    await kanbanService.updateSettings(projectId, { autopilot: true });
    await flush();
    assert.equal(turns.length, 2);
    assert.match(turns[1].input.content, /Le bouton est mal aligné/, 'the agent reads the feedback when it takes the card again');
  });
});
