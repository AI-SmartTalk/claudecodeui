import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Codex } from '@openai/codex-sdk';

import { providerRuntimeService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { closeConnection, initializeDatabase, kanbanDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { createKanbanAgentRunner, readKanbanRunOutcome } from '@/modules/kanban/services/kanban-agent.service.js';
import type { KanbanAgentDependencies } from '@/modules/kanban/services/kanban-agent.service.js';
import { kanbanService, setKanbanAgentRunner } from '@/modules/kanban/services/kanban.service.js';

import { practice } from '../services/project-practice.service.js';

async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'kanban-db-'));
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

/** A fake runtime whose turns stay open until the test settles them. */
function createFakeDependencies({ autoFinishAiCheck = true }: { autoFinishAiCheck?: boolean } = {}) {
  const turns: PendingTurn[] = [];
  let sessionCounter = 0;
  const sessions = new Set<string>();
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
    readLastAssistantMessage: async () => 'Fait. Pour tester : ouvrir la page.',
    getProjectPath: (projectId) => projectsDb.getProjectPathById(projectId),
  };
  return { dependencies, turns };
}

/** Lets the runner's background settle chain run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function createProject(): string {
  const created = projectsDb.createProjectPath('/workspace/board');
  assert.ok(created.project);
  return created.project.project_id;
}

test('a run moves the card to review with the agent reply and the default model', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    const runner = createKanbanAgentRunner(dependencies);
    setKanbanAgentRunner(runner);
    const projectId = createProject();
    const card = kanbanService.createCard(projectId, {
      title: 'Ajouter le mode sombre',
      description: 'Sur la page réglages',
      column: 'todo',
      provider: 'claude',
      model: null,
      attachments: [],
    });

    const started = await kanbanService.startRun(card.id, { userId: 1, newSession: false });
    assert.equal(started.agentStatus, 'running');
    assert.equal(started.column, 'in_progress');
    assert.equal(started.activeSessionId, 'session-1');
    assert.equal(turns.length, 1);
    assert.equal(turns[0].input.options.model, 'opus');
    assert.equal(turns[0].input.options.permissionMode, 'bypassPermissions');
    assert.match(turns[0].input.content, /Ajouter le mode sombre/);
    assert.match(turns[0].input.content, /Sur la page réglages/);
    // The agent is told it can link project audio/video files so chat plays them inline.
    assert.match(turns[0].input.content, /lien markdown vers le fichier/);

    turns[0].resolve({ started: true, error: null });
    await flush();

    const settled = kanbanService.getCard(card.id);
    assert.equal(settled.agentStatus, 'idle');
    assert.equal(settled.column, 'review');
    assert.equal(settled.comments.at(-1)?.author, 'agent');
    assert.match(settled.comments.at(-1)?.body ?? '', /Pour tester/);
  });
});

test('finished work goes through the AI check before it reaches "to test"', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies({ autoFinishAiCheck: false });
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const projectId = createProject();
    const card = kanbanService.createCard(projectId, {
      title: 'Écrans à jour', description: '', column: 'todo', provider: 'claude', model: null, attachments: [],
    });
    await kanbanService.startRun(card.id, { userId: 1, newSession: false });

    turns[0].resolve({ started: true, error: null });
    await flush();

    // The human must not be told to test yet: the agent is checking its own work.
    assert.equal(turns.length, 2);
    assert.match(turns[1].input.content, /Phase de test IA/);
    assert.equal(turns[1].input.sessionId, turns[0].input.sessionId, 'the check runs in the same conversation');
    const checking = kanbanService.getCard(card.id);
    assert.equal(checking.column, 'ai_test');
    assert.equal(checking.agentStatus, 'running');

    turns[1].resolve({ started: true, error: null });
    await flush();
    const ready = kanbanService.getCard(card.id);
    assert.equal(ready.column, 'review');
    assert.equal(ready.agentStatus, 'idle');
    assert.equal(turns.length, 2, 'the check is not followed by another check');
  });
});

test('a failed AI check sends the card back to in progress instead of "to test"', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies({ autoFinishAiCheck: false });
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const projectId = createProject();
    const card = kanbanService.createCard(projectId, {
      title: 'Écrans à jour', description: '', column: 'todo', provider: 'claude', model: null, attachments: [],
    });
    await kanbanService.startRun(card.id, { userId: 1, newSession: false });
    turns[0].resolve({ started: true, error: null });
    await flush();
    turns[1].resolve({ started: true, error: 'quota dépassé' });
    await flush();

    const failed = kanbanService.getCard(card.id);
    assert.equal(failed.column, 'in_progress');
    assert.equal(failed.agentStatus, 'failed');
  });
});

test('a comment relaunches the agent in the same conversation, with the chosen model', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const projectId = createProject();
    const card = kanbanService.createCard(projectId, {
      title: 'Bug login', description: '', column: 'todo', provider: 'claude', model: 'sonnet', attachments: [],
    });
    await kanbanService.startRun(card.id, { userId: 1, newSession: false });
    turns[0].resolve({ started: true, error: null });
    await flush();

    await kanbanService.addComment(card.id, { body: 'Le bouton est encore gris', attachments: [], relaunch: true, userId: 1 });
    assert.equal(turns.length, 2);
    assert.equal(turns[1].input.sessionId, 'session-1');
    assert.equal(turns[1].input.options.model, 'sonnet');
    assert.match(turns[1].input.content, /Le bouton est encore gris/);
    assert.match(turns[1].input.content, /lien markdown vers le fichier/);
    assert.equal(kanbanService.getCard(card.id).agentStatus, 'running');
  });
});

test('a comment written while the agent works is sent right after the run ends', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const projectId = createProject();
    const card = kanbanService.createCard(projectId, {
      title: 'Tâche', description: '', column: 'todo', provider: 'claude', model: null, attachments: [],
    });
    await kanbanService.startRun(card.id, { userId: 1, newSession: false });
    await kanbanService.addComment(card.id, { body: 'Pense aussi au mobile', attachments: [], relaunch: true, userId: 1 });
    assert.equal(turns.length, 1, 'no second run while the first is going');

    turns[0].resolve({ started: true, error: null });
    await flush();
    assert.equal(turns.length, 2);
    assert.match(turns[1].input.content, /Pense aussi au mobile/);
  });
});

test('a failed run sends the card back to todo with the reason', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const projectId = createProject();
    const card = kanbanService.createCard(projectId, {
      title: 'Tâche', description: '', column: 'todo', provider: 'claude', model: null, attachments: [],
    });
    await kanbanService.startRun(card.id, { userId: 1, newSession: false });
    turns[0].resolve({ started: true, error: 'quota dépassé' });
    await flush();

    const settled = kanbanService.getCard(card.id);
    assert.equal(settled.agentStatus, 'failed');
    assert.equal(settled.agentError, 'quota dépassé');
    assert.equal(settled.column, 'todo');
  });
});

test('queued cards of a project run one after the other', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const projectId = createProject();
    const first = kanbanService.createCard(projectId, {
      title: 'Première', description: '', column: 'todo', provider: 'claude', model: null, attachments: [],
    });
    const second = kanbanService.createCard(projectId, {
      title: 'Deuxième', description: '', column: 'todo', provider: 'claude', model: null, attachments: [],
    });

    const { queued } = await kanbanService.queueCards(projectId, { column: 'todo' });
    assert.equal(queued, 2);
    assert.equal(turns.length, 1);
    assert.match(turns[0].input.content, /Première/);
    assert.equal(kanbanService.getCard(second.id).agentStatus, 'queued');

    turns[0].resolve({ started: true, error: null });
    await flush();
    assert.equal(turns.length, 2);
    assert.match(turns[1].input.content, /Deuxième/);
    assert.equal(kanbanService.getCard(first.id).column, 'review');
  });
});

test('stopping a run leaves the card idle and a late settle does not move it', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const projectId = createProject();
    const card = kanbanService.createCard(projectId, {
      title: 'Tâche', description: '', column: 'todo', provider: 'claude', model: null, attachments: [],
    });
    await kanbanService.startRun(card.id, { userId: 1, newSession: false });
    const stopped = await kanbanService.stopRun(card.id);
    assert.equal(stopped.agentStatus, 'idle');
    assert.equal(stopped.column, 'todo');

    turns[0].resolve({ started: true, error: null });
    await flush();
    const after = kanbanService.getCard(card.id);
    assert.equal(after.column, 'todo');
    assert.ok(!after.comments.some((comment) => comment.author === 'agent'));
  });
});

test('recover marks cards left running as interrupted', async () => {
  await withIsolatedDatabase(async () => {
    const projectId = createProject();
    const card = kanbanDb.createCard({
      projectId, title: 'Tâche', description: '', columnKey: 'in_progress', provider: 'claude', model: null, attachments: [],
    });
    kanbanDb.updateCard(card.id, { agentStatus: 'running' });

    const { dependencies } = createFakeDependencies();
    await createKanbanAgentRunner(dependencies).recover();
    const recovered = kanbanDb.getCard(card.id);
    assert.equal(recovered?.agent_status, 'failed');
    assert.equal(recovered?.column_key, 'todo');
  });
});

test('moving a card to another column puts it at the bottom and deleting removes its thread', async () => {
  await withIsolatedDatabase(async () => {
    const projectId = createProject();
    const a = kanbanService.createCard(projectId, {
      title: 'A', description: '', column: 'todo', provider: 'claude', model: null, attachments: [],
    });
    const b = kanbanService.createCard(projectId, {
      title: 'B', description: '', column: 'backlog', provider: 'claude', model: null, attachments: [],
    });
    const moved = await kanbanService.updateCard(b.id, { column: 'todo' });
    assert.ok(moved.position > a.position);

    kanbanDb.addComment({ cardId: b.id, author: 'user', body: 'x' });
    await kanbanService.deleteCard(b.id);
    assert.equal(kanbanDb.getCard(b.id), null);
    assert.equal(kanbanDb.listComments(b.id).length, 0);
    assert.equal(kanbanService.listBoard(projectId).cards.length, 1);
  });
});

for (const [label, events] of [
  ['aborted session', [{ kind: 'complete', exitCode: 0, aborted: true }]],
  ['provider error followed by zero exit', [{ kind: 'error', content: 'Provider unavailable' }, { kind: 'complete', exitCode: 0 }]],
  ['empty provider error', [{ kind: 'error' }, { kind: 'complete', exitCode: 0 }]],
  ['nonzero exit', [{ kind: 'complete', exitCode: 1 }]],
  ['missing completion', [{ kind: 'text', role: 'assistant', content: 'Working…' }]],
  ['missing exit status', [{ kind: 'complete' }]],
] as const) {
  test(`${label} rolls back instead of starting the AI check`, async () => {
    await withIsolatedDatabase(async () => {
      const { dependencies, turns } = createFakeDependencies({ autoFinishAiCheck: false });
      dependencies.readRunOutcome = () => readKanbanRunOutcome([...events]);
      setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
      const projectId = createProject();
      const card = kanbanService.createCard(projectId, {
        title: label, description: '', column: 'review', provider: 'codex', model: null, attachments: [],
      });
      await kanbanService.startRun(card.id, { userId: 1 });
      turns[0].resolve({ started: true, error: null });
      await flush();
      const result = kanbanService.getCard(card.id);
      assert.equal(result.column, 'review');
      assert.equal(result.agentStatus, 'failed');
      assert.ok(result.agentError);
      assert.equal(turns.length, 1);
    });
  });
}

test('only explicit successful completion has no error', () => {
  assert.deepEqual(readKanbanRunOutcome([{ kind: 'complete', exitCode: 0 }]), { error: null, usageLimit: null });
});

test('dragging a card to in progress preserves its original column on failure', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const card = kanbanService.createCard(createProject(), {
      title: 'Drag failure', description: '', column: 'backlog', provider: 'claude', model: null, attachments: [],
    });
    await kanbanService.updateCard(card.id, { column: 'in_progress' });
    turns[0].resolve({ started: true, error: 'Network error' });
    await flush();
    assert.equal(kanbanService.getCard(card.id).column, 'backlog');
    assert.equal(kanbanService.getCard(card.id).agentError, 'Network error');
  });
});

test('a verification that cannot start returns to in progress with an error', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const card = kanbanService.createCard(createProject(), {
      title: 'Unavailable verification', description: '', column: 'todo', provider: 'claude', model: null, attachments: [],
    });
    await kanbanService.startRun(card.id, { userId: 1 });
    dependencies.isSessionBusy = () => true;
    turns[0].resolve({ started: true, error: null });
    await flush();
    const result = kanbanService.getCard(card.id);
    assert.equal(result.column, 'in_progress');
    assert.equal(result.agentStatus, 'failed');
    assert.ok(result.agentError);
  });
});

test('provider usage limits restore the launch column and keep the blocked indicator', async () => {
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies();
    dependencies.readRunOutcome = () => readKanbanRunOutcome([
      { kind: 'error', content: '429 Too Many Requests' },
      { kind: 'complete', exitCode: 1 },
    ]);
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const card = kanbanService.createCard(createProject(), {
      title: 'Usage limit', description: '', column: 'review', provider: 'codex', model: null, attachments: [],
    });
    await kanbanService.startRun(card.id, { userId: 1 });
    turns[0].resolve({ started: true, error: null });
    await flush();
    const result = kanbanService.getCard(card.id);
    assert.equal(result.column, 'review');
    assert.equal(result.agentStatus, 'blocked');
    assert.match(result.agentError ?? '', /429/);
  });
});

test('Codex replay preserves failure, then resumes through AI check to review', async (t) => {
  t.after(() => chatRunRegistry.clearAll());
  await withIsolatedDatabase(async () => {
    const { dependencies, turns } = createFakeDependencies({ autoFinishAiCheck: false });
    dependencies.readRunOutcome = (id) => readKanbanRunOutcome(chatRunRegistry.replayEvents(id, 0));
    setKanbanAgentRunner(createKanbanAgentRunner(dependencies));
    const card = kanbanService.createCard(createProject(), {
      title: 'Codex replay', description: '', column: 'todo', provider: 'codex', model: null, attachments: [],
    });
    let failed = true;
    const thread = {
      id: 'native-thread',
      async runStreamed() {
        return { events: (async function* () {
          yield { type: 'thread.started', thread_id: 'native-thread' };
          yield { type: 'turn.started' };
          yield { type: 'item.completed', item: { type: 'agent_message', id: 'reply', text: 'Proof' } };
          if (failed) yield { type: 'turn.failed', error: { message: 'Test failure' } };
          else yield { type: 'turn.completed', usage: { input_tokens: 3, output_tokens: 2 } };
        })() };
      },
    };
    t.mock.method(Codex.prototype, 'startThread', () => thread);
    const resume = t.mock.method(Codex.prototype, 'resumeThread', () => thread);
    async function replay(index: number) {
      const { input, resolve } = turns[index];
      const id = input.sessionId;
      const run = chatRunRegistry.startRun({
        appSessionId: id, provider: 'codex', providerSessionId: index ? thread.id : null,
        connection: null, userId: null,
      });
      assert.ok(run);
      await providerRuntimeService.run('codex', input.content, { sessionId: id, model: 'gpt-5.4' }, run.writer);
      const events = chatRunRegistry.replayEvents(id, 0);
      assert.deepEqual(events.filter(e => e.kind === 'complete').map(e => e.exitCode), [failed ? 1 : 0]);
      assert.equal(events.at(-1)?.kind, 'complete');
      if (!failed) assert.equal(events.at(-2)?.text, 'token_budget');
      resolve({ started: true, error: null });
      await flush();
      return kanbanService.getCard(card.id);
    }
    await kanbanService.startRun(card.id, { userId: 1 });
    const first = await replay(0);
    assert.equal(first.agentStatus, 'failed');
    assert.equal(first.agentError, 'Test failure');
    failed = false;
    await kanbanService.startRun(card.id, { userId: 1, newSession: false });
    assert.equal((await replay(1)).column, 'ai_test');
    assert.equal((await replay(2)).column, 'review');
    assert.equal(resume.mock.callCount(), 2);
  });
});

test('two projects: invalid configuration, four test paths, partial failure and consent-scoped live learning', async () => {
  await withIsolatedDatabase(async () => {
    const base = path.dirname(process.env.DATABASE_PATH!);
    const dir = await mkdtemp(path.join(base, 'first'));
    const first = projectsDb.createProjectPath(dir).project!.project_id;
    const secondDir = await mkdtemp(path.join(base, 'second'));
    for (const repo of [dir, secondDir]) execFileSync('git', ['init', '-q', repo]);
    const second = projectsDb.createProjectPath(secondDir).project!.project_id;
    const { dependencies, turns } = createFakeDependencies({ autoFinishAiCheck: false });
    const runner = createKanbanAgentRunner(dependencies);
    setKanbanAgentRunner(runner);
    const create = (column: 'review' | 'todo' | 'done', project = first) => kanbanService.createCard(project, {
      title: 'Filtre des notifications', description: '', column, provider: 'claude', model: null, attachments: [],
    }).id;
    const configure = (aiTest: boolean, mode: string) => practice.update(first, JSON.stringify({
      aiTest, mode, rules: ['Règle privée au projet'],
    }), practice.inspect(first).raw);
    assert.equal(practice.inspect(second).config?.aiTest, true);
    await writeFile(path.join(dir, '.maestro.json'), '{"aiTest":"no"}');
    assert.match(practice.inspect(first).error!, /aiTest/);
    const other = create('review');
    const finish = async () => {
      await flush();
      const turn = turns.shift()!;
      turn.resolve({ started: true, error: null });
      await flush();
      return turn.input;
    };
    await kanbanService.updateSettings(first, { defaultProvider: 'claude', defaultModel: 'studio' });
    assert.equal((await kanbanService.updateSettings(second, {})).defaultModel, null);
    for (const aiTest of [true, false]) {
      for (const mode of ['guided', 'batch']) {
        configure(aiTest, mode);
        const id = create('todo');
        await kanbanService.updateCard(id, { model: aiTest ? 'specific' : null, effort: 'high' });
        assert.equal(turns.length, 0);
        await runner.startRun(id, { userId: 1 });
        const turn = await finish();
        assert.equal(turn.options.model, aiTest ? 'specific' : 'studio');
        assert.equal(turn.options.effort, 'high');
        assert.match(turn.content, /Règle privée/);
        if (aiTest) assert.match((await finish()).content, /Phase de test IA/);
        assert.equal(kanbanDb.getCard(id)?.column_key, 'review');
        const ids = mode === 'guided' ? [id] : [id, other];
        dependencies.readLastAssistantMessage = async () => JSON.stringify(ids.map((id, i) => ({
          id, status: i ? 'fail' : 'pass', proof: 'npm test', next: 'Corriger le filtre',
        })));
        if (mode === 'guided') {
          const firstStep = runner.practiceRunner.review(first, ids, '', 1);
          await finish();
          assert.equal((await firstStep)[0].status, 'waiting');
        }
        const review = runner.practiceRunner.review(first, ids, 'Retour écran', 1);
        assert.match((await finish()).content, /Retour écran/);
        assert.equal((await review).length, ids.length);
        assert.equal(kanbanDb.getCard(other)?.column_key, 'review');
        assert.equal(kanbanDb.getCard(id)?.column_key, 'review');
      }
    }
    assert.ok(kanbanDb.listComments(other).some(row => row.body.includes('Test · fail')));
    dependencies.readLastAssistantMessage = async () => '[]';
    const broken = assert.rejects(runner.practiceRunner.review(first, [other], '', 1), /ambigus/);
    await finish();
    await broken;
    assert.equal(kanbanDb.getCard(other)?.column_key, 'review');
    const active = create('todo');
    await runner.startRun(active, { userId: 1 });
    const session = (await finish()).sessionId;
    const ignored = create('done');
    await runner.practiceRunner.decide(first, ignored, 'ignore', 1);
    assert.equal(turns.length, 0);
    dependencies.readLastAssistantMessage = async () => JSON.stringify({
      context: 'notifications', steps: 'Isoler les filtres', pitfalls: 'Cache périmé', checks: 'npm test',
    });
    for (let i = 0; i < 2; i++) {
      const accepted = create('done');
      if (i === 0) {
        await writeFile(path.join(dir, 'notifications.txt'), 'Filtre par projet');
        execFileSync('git', ['add', 'notifications.txt'], { cwd: dir });
        execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org',
          'commit', '-q', '-m', 'Corriger les filtres de notification'], { cwd: dir });
        const workBranch = execFileSync('git', ['branch', '--show-current'], { cwd: dir, encoding: 'utf8' }).trim();
        kanbanDb.updateCard(accepted, { workBranch });
      }
      const learned = runner.practiceRunner.decide(first, accepted, 'learn', 1);
      for (let retry = 0; !turns.length && retry < 100; retry++) await flush();
      const analysis = await finish();
      if (i === 0) {
        assert.match(analysis.content, /Corriger les filtres de notification/);
        assert.doesNotMatch(analysis.content, /fixture@example/);
      }
      await learned;
      assert.equal(kanbanDb.getCard(accepted)?.column_key, 'done');
    }
    // A real detached turn can finish before the history indexer sees its session.
    dependencies.readRunOutcome = () => readKanbanRunOutcome([
      { kind: 'text', role: 'assistant', content: JSON.stringify({
        context: 'Recherche catalogue', steps: 'Trier', pitfalls: 'Pagination', checks: 'Comparer les pages',
      }) },
      { kind: 'complete', exitCode: 0 },
    ]);
    dependencies.readLastAssistantMessage = async () => null;
    const unindexed = runner.practiceRunner.decide(first, create('done'), 'learn', 1);
    await finish();
    await unindexed;
    assert.equal(practice.inspect(first).config?.lessons[1].context, 'Recherche catalogue');
    delete dependencies.readRunOutcome;
    const unsafe = create('done');
    dependencies.readLastAssistantMessage = async () => JSON.stringify({
      context: 'notifications', steps: 'Contact a@example.com', pitfalls: 'Cache', checks: 'npm test',
    });
    const refused = assert.rejects(runner.practiceRunner.decide(first, unsafe, 'learn', 1), /privée/);
    await finish();
    await refused;
    assert.equal(practice.choices(first)[unsafe], undefined);
    assert.doesNotMatch(practice.inspect(first).raw, /example.com/);
    assert.equal(practice.choices(first)[ignored], 'ignore');
    assert.equal(practice.inspect(first).config?.lessons[0].sources.length, 2);
    assert.match(runner.guidanceForSession(session), /Cache périmé/);
    await runner.startRun(active, { userId: 1 });
    const resumed = await finish();
    assert.equal(resumed.sessionId, session);
    assert.match(resumed.content, /Cache périmé/);
    await runner.startRun(create('todo'), { userId: 1 });
    assert.match((await finish()).content, /Cache périmé/);
    await runner.startRun(create('todo', second), { userId: 1 });
    assert.doesNotMatch((await finish()).content, /Cache périmé|Règle privée/);
    await finish();
  });
});
