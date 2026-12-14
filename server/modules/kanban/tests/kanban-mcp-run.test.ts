import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { createKanbanAgentRunner } from '@/modules/kanban/services/kanban-agent.service.js';
import type { KanbanAgentDependencies } from '@/modules/kanban/services/kanban-agent.service.js';
import { kanbanMcpService } from '@/modules/kanban/services/kanban-mcp.service.js';
import { kanbanService, setKanbanAgentRunner } from '@/modules/kanban/services/kanban.service.js';

async function withBoard(runTest: (ctx: {
  workspace: string;
  projectId: string;
  turns: Array<{ content: string }>;
  aborted: string[];
}) => Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'kanban-mcp-run-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  const turns: Array<{ content: string }> = [];
  const aborted: string[] = [];
  let counter = 0;
  const dependencies: KanbanAgentDependencies = {
    // Turns stay open: the run is "running" until the test stops it.
    runTurn: (input) => new Promise(() => { turns.push({ content: input.content }); }),
    abortSession: async (id) => { aborted.push(id); return true; },
    isSessionBusy: () => false,
    sessionExists: () => true,
    createSession: (provider, projectPath, title) => {
      counter += 1;
      const id = `session-${counter}`;
      sessionsDb.createAppSession(id, provider, projectPath, title);
      return id;
    },
    getDefaultModel: async () => 'opus',
    readLastAssistantMessage: async () => '',
    getProjectPath: (projectId) => projectsDb.getProjectPathById(projectId),
  };
  setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
  try {
    const workspace = path.join(tempDirectory, 'app');
    await mkdir(workspace, { recursive: true });
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    await runTest({ workspace, projectId, turns, aborted });
  } finally {
    setKanbanAgentRunner(null);
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

function makeCard(projectId: string, title: string) {
  return kanbanService.createCard(projectId, {
    title, description: 'desc', column: 'backlog', provider: 'claude', model: null, attachments: [],
  });
}

test('kanban_run_card launches the agent with the prompt, and kanban_stop_card stops it', async () => {
  await withBoard(async ({ workspace, projectId, turns, aborted }) => {
    const card = makeCard(projectId, 'Export CSV');
    const started = await kanbanMcpService.callTool('kanban_run_card', {
      cwd: workspace, card: card.id, prompt: 'relance les tests',
    }) as { agentStatus: string; column: string };
    assert.equal(started.agentStatus, 'running');
    assert.equal(started.column, 'in_progress');
    assert.equal(turns.length, 1);
    assert.match(turns[0].content, /relance les tests/);

    // A second run is refused, and nothing is launched.
    await assert.rejects(
      async () => kanbanMcpService.callTool('kanban_run_card', { cwd: workspace, card: card.id }),
      /already working/,
    );
    assert.equal(turns.length, 1);

    const stopped = await kanbanMcpService.callTool('kanban_stop_card', { cwd: workspace, card: card.id }) as { agentStatus: string };
    assert.equal(stopped.agentStatus, 'idle');
    assert.equal(aborted.length, 1);
  });
});

test('kanban_run_card with restart replaces a running agent', async () => {
  await withBoard(async ({ workspace, projectId, turns, aborted }) => {
    const card = makeCard(projectId, 'Export CSV');
    await kanbanMcpService.callTool('kanban_run_card', { cwd: workspace, card: card.id });
    const restarted = await kanbanMcpService.callTool('kanban_run_card', {
      cwd: workspace, card: card.id, prompt: 'reprends', restart: true,
    }) as { agentStatus: string };
    assert.equal(restarted.agentStatus, 'running');
    assert.equal(aborted.length, 1);
    assert.equal(turns.length, 2);
    assert.match(turns[1].content, /reprends/);
  });
});

test('newSession starts a fresh conversation', async () => {
  await withBoard(async ({ workspace, projectId }) => {
    const card = makeCard(projectId, 'Export CSV');
    await kanbanMcpService.callTool('kanban_run_card', { cwd: workspace, card: card.id });
    await kanbanMcpService.callTool('kanban_stop_card', { cwd: workspace, card: card.id });
    const rerun = await kanbanMcpService.callTool('kanban_run_card', { cwd: workspace, card: card.id, newSession: true }) as { id: string };
    assert.equal(kanbanService.getCard(rerun.id).activeSessionId, 'session-2');
  });
});

test('run and stop refuse a card of another project', async () => {
  await withBoard(async ({ workspace, turns }) => {
    const otherPath = path.join(path.dirname(workspace), 'other');
    await mkdir(otherPath, { recursive: true });
    const otherProject = projectsDb.createProjectPath(otherPath)!.project!.project_id;
    const foreign = makeCard(otherProject, 'Foreign');
    await assert.rejects(async () => kanbanMcpService.callTool('kanban_run_card', { cwd: workspace, card: foreign.id }), /introuvable/);
    await assert.rejects(async () => kanbanMcpService.callTool('kanban_stop_card', { cwd: workspace, card: foreign.id }), /introuvable/);
    assert.equal(turns.length, 0);
  });
});
