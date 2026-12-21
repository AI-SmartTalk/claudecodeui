import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, kanbanDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { createKanbanAgentRunner } from '@/modules/kanban/services/kanban-agent.service.js';
import type { KanbanAgentDependencies } from '@/modules/kanban/services/kanban-agent.service.js';
import { kanbanMcpService } from '@/modules/kanban/services/kanban-mcp.service.js';
import { fireDueScheduledCards } from '@/modules/kanban/services/kanban-schedule.service.js';
import { kanbanService, setKanbanAgentRunner } from '@/modules/kanban/services/kanban.service.js';

async function withIsolatedDatabase(runTest: (workspace: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'kanban-schedule-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    await runTest(tempDirectory);
  } finally {
    setKanbanAgentRunner(null);
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** A runner whose turns never end, recording what was started. */
function installFakeRunner(): string[] {
  const started: string[] = [];
  let counter = 0;
  const sessions = new Set<string>();
  const dependencies: KanbanAgentDependencies = {
    runTurn: (input) => {
      started.push(input.content);
      return new Promise(() => {});
    },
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
    readLastAssistantMessage: async () => null,
    getProjectPath: (projectId) => projectsDb.getProjectPathById(projectId),
    readRunOutcome: () => ({ error: null, usageLimit: null }),
  };
  setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
  return started;
}

function newCard(projectId: string, title: string, column: 'backlog' | 'todo' | 'review' = 'backlog') {
  return kanbanService.createCard(projectId, { title, description: '', column, provider: 'claude', model: null, attachments: [] });
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
const inMinutes = (minutes: number, from = new Date()) => new Date(from.getTime() + minutes * 60_000);

test('a card scheduled in two minutes waits, then goes to « À faire » and its agent starts (autopilot off)', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const started = installFakeRunner();
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const card = newCard(projectId, 'Nuit');
    const at = inMinutes(2);

    const scheduled = kanbanService.scheduleCard(card.id, at);
    assert.equal(scheduled.scheduledAt, at.toISOString());
    assert.equal(scheduled.column, 'backlog');

    assert.equal(await fireDueScheduledCards(new Date()), 0, 'not before its time');
    assert.equal(kanbanService.getCard(card.id).column, 'backlog');

    assert.equal(await fireDueScheduledCards(inMinutes(3)), 1);
    await flush();
    const fired = kanbanService.getCard(card.id);
    assert.equal(fired.column, 'in_progress', 'moved to « À faire », then picked by its agent');
    assert.equal(fired.scheduledAt, null);
    assert.equal(fired.agentStatus, 'running');
    assert.equal(started.length, 1);
    assert.ok(fired.comments.some((comment) => /Planification/.test(comment.body)));
    assert.equal(await fireDueScheduledCards(inMinutes(4)), 0, 'fired once only');
  });
});

test('scheduling a card waiting in « À faire » sets it aside, so autopilot does not take it early', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const started = installFakeRunner();
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const card = newCard(projectId, 'Plus tard');
    kanbanDb.updateCard(card.id, { columnKey: 'todo' });
    kanbanService.scheduleCard(card.id, inMinutes(60));
    await kanbanService.updateSettings(projectId, { autopilot: true });
    await flush();
    assert.equal(kanbanService.getCard(card.id).column, 'backlog');
    assert.equal(started.length, 0);

    await fireDueScheduledCards(inMinutes(61));
    await flush();
    assert.equal(kanbanService.getCard(card.id).agentStatus, 'running');
  });
});

test('a card moved by hand, unscheduled or deleted before its time is not fired', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const started = installFakeRunner();
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const moved = newCard(projectId, 'Déplacée');
    const cancelled = newCard(projectId, 'Annulée');
    const deleted = newCard(projectId, 'Supprimée');
    for (const card of [moved, cancelled, deleted]) kanbanService.scheduleCard(card.id, inMinutes(5));

    await kanbanService.updateCard(moved.id, { column: 'review' });
    kanbanService.scheduleCard(cancelled.id, null);
    await kanbanService.deleteCard(deleted.id);

    assert.equal(await fireDueScheduledCards(inMinutes(10)), 0);
    assert.equal(kanbanService.getCard(moved.id).column, 'review');
    assert.equal(kanbanService.getCard(cancelled.id).column, 'backlog');
    assert.equal(started.length, 0);
  });
});

test('after a restart, an overdue schedule fires on the first pass and a future one keeps waiting', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const overdue = newCard(projectId, 'En retard');
    const future = newCard(projectId, 'Demain');
    // Written before the "restart" with no runner installed, like a server that went down.
    kanbanDb.updateCard(overdue.id, { scheduledAt: inMinutes(-30).toISOString() });
    kanbanDb.updateCard(future.id, { scheduledAt: inMinutes(24 * 60).toISOString() });

    const started = installFakeRunner();
    assert.equal(await fireDueScheduledCards(), 1);
    await flush();
    assert.equal(kanbanService.getCard(overdue.id).agentStatus, 'running');
    assert.equal(kanbanService.getCard(future.id).column, 'backlog');
    assert.ok(kanbanService.getCard(future.id).scheduledAt);
    assert.equal(started.length, 1);
  });
});

test('a running card cannot be scheduled', async () => {
  await withIsolatedDatabase(async (workspace) => {
    installFakeRunner();
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const card = newCard(projectId, 'Occupée');
    kanbanDb.updateCard(card.id, { agentStatus: 'running' });
    assert.throws(() => kanbanService.scheduleCard(card.id, inMinutes(5)), /arrête-le/);
  });
});

test('the MCP tools schedule with a clock time, a local date, and cancel; past dates are refused', async () => {
  await withIsolatedDatabase(async (workspace) => {
    installFakeRunner();
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const card = newCard(projectId, 'Par la mascotte');

    const tonight = (await kanbanMcpService.callTool('kanban_update_card', { cwd: workspace, card: card.id, scheduledAt: '02:00', column: 'todo' })) as {
      column: string; scheduledAt: string; scheduledAtLocal: string;
    };
    const at = new Date(tonight.scheduledAt);
    assert.equal(at.getHours(), 2);
    assert.equal(at.getMinutes(), 0);
    assert.ok(at.getTime() > Date.now() && at.getTime() <= Date.now() + 24 * 3600_000, 'the next 2 o\'clock');
    assert.equal(tonight.column, 'backlog', 'column todo with a schedule waits for the schedule');
    assert.match(tonight.scheduledAtLocal, /à 02:00$/);

    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const day = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`;
    const local = (await kanbanMcpService.callTool('kanban_update_card', { cwd: workspace, card: card.id, scheduledAt: `${day} 00:30` })) as { scheduledAt: string };
    const localDate = new Date(local.scheduledAt);
    assert.equal(localDate.getDate(), tomorrow.getDate());
    assert.equal(localDate.getHours(), 0);
    assert.equal(localDate.getMinutes(), 30);

    assert.throws(() => kanbanMcpService.callTool('kanban_update_card', { cwd: workspace, card: card.id, scheduledAt: '2020-01-01 02:00' }), /in the past/);
    assert.throws(() => kanbanMcpService.callTool('kanban_update_card', { cwd: workspace, card: card.id, scheduledAt: 'bientôt' }), /Invalid scheduledAt/);

    const cancelled = (await kanbanMcpService.callTool('kanban_update_card', { cwd: workspace, card: card.id, scheduledAt: null })) as { scheduledAt: string | null };
    assert.equal(cancelled.scheduledAt, null);

    const created = kanbanMcpService.callTool('kanban_create_card', {
      cwd: workspace, title: 'Créée planifiée', description: 'x', column: 'todo', scheduledAt: '0h',
    }) as { column: string; scheduledAtLocal: string };
    assert.equal(created.column, 'backlog');
    assert.match(created.scheduledAtLocal, /à 00:00$/);
  });
});

test('a card scheduled for « En cours » starts its agent at once, in parallel, at its time (MCP included)', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const started = installFakeRunner();
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const card = newCard(projectId, 'Direct');
    const scheduled = kanbanService.scheduleCard(card.id, inMinutes(2), 'in_progress');
    assert.equal(scheduled.scheduledColumn, 'in_progress');
    assert.equal(scheduled.column, 'backlog');

    assert.equal(await fireDueScheduledCards(inMinutes(3)), 1);
    await flush();
    const fired = kanbanService.getCard(card.id);
    assert.equal(fired.column, 'in_progress');
    assert.equal(fired.agentStatus, 'running');
    assert.equal(fired.scheduledAt, null);
    assert.equal(started.length, 1);
    assert.ok(fired.comments.some((comment) => /« En cours »/.test(comment.body)));

    const viaMcp = (await kanbanMcpService.callTool('kanban_create_card', {
      cwd: workspace, title: 'Par MCP', description: 'x', scheduledAt: '23:59', scheduledColumn: 'in_progress',
    })) as { scheduledColumn: string };
    assert.equal(viaMcp.scheduledColumn, 'in_progress');
    assert.throws(() => kanbanMcpService.callTool('kanban_create_card', { cwd: workspace, title: 'x', scheduledAt: '23:59', scheduledColumn: 'done' }), /scheduledColumn/);
  });
});
