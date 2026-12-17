import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, kanbanDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { createKanbanAgentRunner } from '@/modules/kanban/services/kanban-agent.service.js';
import type { KanbanAgentDependencies, KanbanRunOutcome } from '@/modules/kanban/services/kanban-agent.service.js';
import { kanbanMcpService } from '@/modules/kanban/services/kanban-mcp.service.js';
import { kanbanService, setKanbanAgentRunner } from '@/modules/kanban/services/kanban.service.js';

type PendingTurn = {
  input: Parameters<KanbanAgentDependencies['runTurn']>[0];
  resolve(result: { started: boolean; error: string | null }): void;
};

/**
 * A board on a temporary database with a fake runtime: turns stay open until
 * the test settles them (the AI check ends on its own), and each session can
 * be given its own run outcome (a usage limit for one agent only).
 */
async function withBoard(runTest: (ctx: {
  workspace: string;
  projectId: string;
  turns: PendingTurn[];
  outcomes: Map<string, KanbanRunOutcome>;
  state: { now: Date };
  runner: ReturnType<typeof createKanbanAgentRunner>;
}) => Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'kanban-parallel-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  const turns: PendingTurn[] = [];
  const outcomes = new Map<string, KanbanRunOutcome>();
  const state = { now: new Date('2026-12-12T10:00:00Z') };
  const sessions = new Set<string>();
  let counter = 0;
  const dependencies: KanbanAgentDependencies = {
    runTurn: (input) => new Promise((resolve) => {
      if (input.content.startsWith('Phase de test IA')) {
        resolve({ started: true, error: null });
        return;
      }
      turns.push({ input, resolve });
    }),
    abortSession: async () => true,
    isSessionBusy: () => false,
    sessionExists: (sessionId) => sessions.has(sessionId),
    createSession: (provider, projectPath, title) => {
      counter += 1;
      const id = `session-${counter}`;
      sessions.add(id);
      sessionsDb.createAppSession(id, provider, projectPath, title);
      return id;
    },
    getDefaultModel: async () => 'opus',
    readLastAssistantMessage: async () => 'Fait.',
    getProjectPath: (projectId) => projectsDb.getProjectPathById(projectId),
    readRunOutcome: (sessionId) => outcomes.get(sessionId) ?? { error: null, usageLimit: null },
    now: () => state.now,
  };
  const runner = createKanbanAgentRunner(dependencies);
  setKanbanAgentRunner(runner);
  try {
    const workspace = path.join(tempDirectory, 'app');
    await mkdir(workspace, { recursive: true });
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    await runTest({ workspace, projectId, turns, outcomes, state, runner });
  } finally {
    setKanbanAgentRunner(null);
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function newCard(projectId: string, title: string, column: 'backlog' | 'todo' = 'backlog') {
  return kanbanService.createCard(projectId, { title, description: '', column, provider: 'claude', model: null, attachments: [] });
}

function turnOf(turns: PendingTurn[], title: string): PendingTurn {
  const turn = turns.find((candidate) => candidate.input.content.includes(`« ${title} »`));
  assert.ok(turn, `a turn was started for « ${title} »`);
  return turn;
}

test('three cards moved by hand to "in progress" run three agents at once, each finishing on its own', async () => {
  await withBoard(async ({ projectId, turns }) => {
    const titles = ['Alpha', 'Bravo', 'Charlie'];
    const cards = titles.map((title) => newCard(projectId, title));
    for (const card of cards) {
      const moved = await kanbanService.updateCard(card.id, { column: 'in_progress' });
      assert.equal(moved.agentStatus, 'running');
      assert.equal(moved.startedBy, 'manual');
    }
    assert.equal(turns.length, 3, 'no card waits for another');
    assert.equal(new Set(turns.map((turn) => turn.input.sessionId)).size, 3, 'each card has its own conversation');
    assert.equal(kanbanDb.listCards(projectId).filter((card) => card.agent_status === 'running').length, 3);

    // They finish in any order; each goes through its AI check to "to test".
    turnOf(turns, 'Bravo').resolve({ started: true, error: null });
    await flush();
    assert.equal(kanbanService.getCard(cards[1].id).column, 'review');
    assert.equal(kanbanService.getCard(cards[0].id).agentStatus, 'running', 'the others keep working');
    turnOf(turns, 'Alpha').resolve({ started: true, error: null });
    turnOf(turns, 'Charlie').resolve({ started: true, error: null });
    await flush();
    for (const card of cards) {
      assert.equal(kanbanService.getCard(card.id).column, 'review');
      assert.equal(kanbanService.getCard(card.id).agentStatus, 'idle');
    }
  });
});

test('moving a card that already runs to "in progress" starts nothing new', async () => {
  await withBoard(async ({ projectId, turns }) => {
    const card = newCard(projectId, 'Déjà lancée');
    await kanbanService.startRun(card.id, { userId: null });
    assert.equal(turns.length, 1);
    await kanbanService.updateCard(card.id, { column: 'in_progress', position: 5 });
    assert.equal(turns.length, 1);
  });
});

test('the autopilot keeps taking "to do" one card at a time while cards started by hand run', async () => {
  await withBoard(async ({ projectId, turns }) => {
    const queueFirst = newCard(projectId, 'File 1', 'todo');
    const queueSecond = newCard(projectId, 'File 2', 'todo');
    const manualA = newCard(projectId, 'Main A');
    const manualB = newCard(projectId, 'Main B');
    await kanbanService.updateCard(manualA.id, { column: 'in_progress' });
    await kanbanService.updateCard(manualB.id, { column: 'in_progress' });
    assert.equal(turns.length, 2);

    await kanbanService.updateSettings(projectId, { autopilot: true });
    assert.equal(turns.length, 3, 'manual cards do not hold the autopilot back');
    assert.equal(kanbanService.getCard(queueFirst.id).startedBy, 'autopilot');
    assert.equal(kanbanService.getCard(queueSecond.id).agentStatus, 'idle', 'still one queue card at a time');

    // A manual card finishing is not the queue's card: the queue still waits.
    turnOf(turns, 'Main A').resolve({ started: true, error: null });
    await flush();
    assert.equal(kanbanService.getCard(queueSecond.id).agentStatus, 'idle');

    // The queue card finishing hands the queue to the next one.
    turnOf(turns, 'File 1').resolve({ started: true, error: null });
    await flush();
    assert.equal(kanbanService.getCard(queueFirst.id).column, 'review');
    assert.equal(kanbanService.getCard(queueSecond.id).agentStatus, 'running');
    assert.equal(kanbanService.getCard(manualB.id).agentStatus, 'running');
  });
});

test('the cap on parallel agents refuses a move with a clear message and leaves the card where it was', async () => {
  await withBoard(async ({ projectId, turns }) => {
    assert.equal((await kanbanService.updateSettings(projectId, {})).maxParallelAgents, 4, 'four by default');
    const settings = await kanbanService.updateSettings(projectId, { maxParallelAgents: 2 });
    assert.equal(settings.maxParallelAgents, 2);
    const [first, second, third] = ['Un', 'Deux', 'Trois'].map((title) => newCard(projectId, title));
    await kanbanService.updateCard(first.id, { column: 'in_progress' });
    await kanbanService.updateCard(second.id, { column: 'in_progress' });

    await assert.rejects(
      kanbanService.updateCard(third.id, { column: 'in_progress' }),
      (error: Error & { code?: string }) => error.code === 'KANBAN_PARALLEL_LIMIT' && /maximum 2 en parallèle/.test(error.message),
    );
    assert.equal(kanbanService.getCard(third.id).column, 'backlog');
    assert.equal(kanbanService.getCard(third.id).agentStatus, 'idle');
    assert.equal(turns.length, 2);
    // The run button obeys the same cap.
    await assert.rejects(kanbanService.startRun(third.id, { userId: null }), /maximum 2/);

    // The autopilot does not go beyond the cap either: its card waits for a free slot.
    const queued = newCard(projectId, 'En file', 'todo');
    await kanbanService.updateSettings(projectId, { autopilot: true });
    assert.equal(kanbanService.getCard(queued.id).agentStatus, 'idle');
    turnOf(turns, 'Un').resolve({ started: true, error: null });
    await flush();
    assert.equal(kanbanService.getCard(queued.id).agentStatus, 'running');

    // Back to the default cap.
    assert.equal((await kanbanService.updateSettings(projectId, { maxParallelAgents: null })).maxParallelAgents, 4);
  });
});

test('kanban_update_card to in_progress launches the agent in parallel (mascot, agents)', async () => {
  await withBoard(async ({ workspace, projectId, turns }) => {
    const running = newCard(projectId, 'Première');
    await kanbanService.startRun(running.id, { userId: null });
    const card = newCard(projectId, 'Lance-la maintenant');
    const moved = (await kanbanMcpService.callTool('kanban_update_card', {
      cwd: workspace, card: card.id, column: 'in_progress',
    })) as { column: string; agentStatus: string };
    assert.equal(moved.column, 'in_progress');
    assert.equal(moved.agentStatus, 'running');
    assert.equal(turns.length, 2);
  });
});

test('a usage limit on one agent leaves the others running, and the blocked manual cards resume together', async () => {
  await withBoard(async ({ projectId, turns, outcomes, state, runner }) => {
    const [limited, other, third] = ['Limitée', 'Autre', 'Troisième'].map((title) => newCard(projectId, title));
    for (const card of [limited, other, third]) {
      await kanbanService.updateCard(card.id, { column: 'in_progress' });
    }
    const limit = { resetAt: '2026-12-12T14:00:00.000Z', message: 'You\'ve hit your limit · resets 3pm' };
    outcomes.set(turnOf(turns, 'Limitée').input.sessionId, { error: 'limit', usageLimit: limit });
    outcomes.set(turnOf(turns, 'Troisième').input.sessionId, { error: 'limit', usageLimit: limit });
    turnOf(turns, 'Limitée').resolve({ started: true, error: null });
    await flush();

    assert.equal(kanbanService.getCard(limited.id).agentStatus, 'blocked');
    assert.equal(kanbanDb.getBoard(projectId).paused_until, limit.resetAt);
    assert.equal(kanbanService.getCard(other.id).agentStatus, 'running', 'the other agents are not stopped');
    assert.equal(kanbanService.getCard(third.id).agentStatus, 'running');

    // The others end on their own: one finishes its work, one hits the same limit.
    turnOf(turns, 'Autre').resolve({ started: true, error: null });
    turnOf(turns, 'Troisième').resolve({ started: true, error: null });
    await flush();
    assert.equal(kanbanService.getCard(other.id).column, 'review');
    assert.equal(kanbanService.getCard(third.id).agentStatus, 'blocked');
    assert.equal(turns.length, 3, 'nothing restarts during the pause');

    // Once the limit resets, both blocked manual cards resume at once, in their own conversations.
    state.now = new Date('2026-12-12T14:01:00Z');
    outcomes.clear();
    await runner.runAutopilotTick();
    assert.equal(turns.length, 5);
    assert.equal(kanbanService.getCard(limited.id).agentStatus, 'running');
    assert.equal(kanbanService.getCard(third.id).agentStatus, 'running');
    const resumed = turns.slice(3);
    assert.deepEqual(
      new Set(resumed.map((turn) => turn.input.sessionId)),
      new Set([turnOf(turns, 'Limitée').input.sessionId, turnOf(turns, 'Troisième').input.sessionId]),
    );
    assert.ok(resumed.every((turn) => /interrompue/.test(turn.input.content)), 'each resumes where it stopped');
  });
});
