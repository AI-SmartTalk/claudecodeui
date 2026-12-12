import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, kanbanDb, projectsDb } from '@/modules/database/index.js';
import { createKanbanMergeService } from '@/modules/kanban/services/kanban-merge.service.js';

/** Runs git synchronously with a fixed identity, so tests do not depend on the machine's config. */
function git(args: string[], cwd: string): { code: number; stdout: string; stderr: string } {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

function mustGit(args: string[], cwd: string): string {
  const result = git(args, cwd);
  assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

async function commitFile(repo: string, file: string, content: string, message: string): Promise<void> {
  await writeFile(path.join(repo, file), content);
  mustGit(['add', file], repo);
  mustGit(['commit', '-q', '-m', message], repo);
}

type Fixture = {
  root: string;
  repo: string;
  projectId: string;
  started: Array<{ cardId: string; prompt: string }>;
  service: ReturnType<typeof createKanbanMergeService>;
};

/** An isolated database and a repository with `main` (a.txt) and a `feature` branch adding b.txt. */
async function withRepository(runTest: (fixture: Fixture) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(tmpdir(), 'kanban-merge-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await initializeDatabase();
  const repo = path.join(root, 'repo');
  try {
    mustGit(['init', '-q', '-b', 'main', repo], root);
    await commitFile(repo, 'a.txt', 'one\n', 'init');
    mustGit(['checkout', '-q', '-b', 'feature'], repo);
    await commitFile(repo, 'b.txt', 'feature\n', 'add b');
    const created = projectsDb.createProjectPath(repo);
    assert.ok(created.project);
    const started: Fixture['started'] = [];
    const service = createKanbanMergeService({
      runGit: async (args, cwd) => git(args, cwd),
      getProjectPath: (projectId) => projectsDb.getProjectPathById(projectId),
      async startRun(cardId, options) {
        started.push({ cardId, prompt: options.prompt });
        kanbanDb.updateCard(cardId, { agentStatus: 'running' });
      },
    });
    await runTest({ root, repo, projectId: created.project.project_id, started, service });
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(root, { recursive: true, force: true });
  }
}

function reviewCard(projectId: string, workBranch: string | null) {
  const card = kanbanDb.createCard({ projectId, title: 'Ajouter b', description: '', columnKey: 'review', provider: 'claude', model: null, attachments: [] });
  kanbanDb.updateCard(card.id, { workBranch });
  return card.id;
}

test('a finished card on a branch shows as pending, then merges into a target checked out nowhere', async () => {
  await withRepository(async ({ repo, projectId, service }) => {
    const cardId = reviewCard(projectId, 'feature');

    const before = await service.getBoardStates(projectId);
    assert.equal(before.target, 'main');
    assert.deepEqual(before.states[cardId], { source: 'feature', target: 'main', state: 'pending', ahead: 1, remote: { state: 'none', ref: null } });

    const info = await service.getCardInfo(cardId);
    assert.deepEqual(info.commits, ['add b']);
    assert.equal(info.sourceRecorded, true);

    // `feature` is checked out, `main` is not: the merge is a ref update, the working copy is untouched.
    const result = await service.mergeCard(cardId, { source: null, target: 'main', push: true, userId: null });
    assert.equal(result.outcome, 'merged');
    assert.equal(mustGit(['rev-parse', 'main'], repo), result.commit);
    assert.equal(mustGit(['rev-list', '--parents', '-n', '1', 'main'], repo).split(' ').length, 3, 'a real merge commit');
    assert.equal(mustGit(['show', 'main:b.txt'], repo), 'feature');
    assert.equal(mustGit(['symbolic-ref', '--short', 'HEAD'], repo), 'feature');

    const after = await service.getBoardStates(projectId);
    assert.equal(after.states[cardId].state, 'merged');
    assert.equal(kanbanDb.getCard(cardId)?.merge_status, 'merged');
    assert.equal(kanbanDb.getBoard(projectId).merge_target, 'main');
    assert.match(kanbanDb.listComments(cardId).at(-1)?.body ?? '', /Fusionnée : feature → main/);
  });
});

test('merging into the checked-out branch goes through git merge and keeps unrelated local changes', async () => {
  await withRepository(async ({ repo, projectId, service }) => {
    mustGit(['checkout', '-q', 'main'], repo);
    await writeFile(path.join(repo, 'a.txt'), 'one\nlocal edit\n');
    const cardId = reviewCard(projectId, 'feature');

    const result = await service.mergeCard(cardId, { source: null, target: 'main', push: false, userId: null });
    assert.equal(result.outcome, 'merged');
    assert.equal(await readFile(path.join(repo, 'b.txt'), 'utf8'), 'feature\n');
    assert.equal(await readFile(path.join(repo, 'a.txt'), 'utf8'), 'one\nlocal edit\n');
  });
});

test('a merge with conflicts hands the card to its agent and reads as resolving, then as a conflict if it stops', async () => {
  await withRepository(async ({ repo, projectId, service, started }) => {
    await commitFile(repo, 'a.txt', 'feature side\n', 'feature edits a');
    mustGit(['checkout', '-q', 'main'], repo);
    await commitFile(repo, 'a.txt', 'main side\n', 'main edits a');
    const mainBefore = mustGit(['rev-parse', 'main'], repo);
    const cardId = reviewCard(projectId, 'feature');

    const result = await service.mergeCard(cardId, { source: null, target: 'main', push: true, userId: 7 });
    assert.equal(result.outcome, 'resolving');
    assert.deepEqual(result.conflicts, ['a.txt']);
    assert.equal(mustGit(['rev-parse', 'main'], repo), mainBefore, 'nothing merged yet');
    assert.equal(git(['diff', '--name-only', '--diff-filter=U'], repo).stdout.trim(), '', 'no half-merge left behind');
    assert.equal(started.length, 1);
    assert.match(started[0].prompt, /fusionne la branche `feature` dans `main`/);
    assert.match(started[0].prompt, /`a\.txt`/);

    assert.equal((await service.getBoardStates(projectId)).states[cardId].state, 'resolving');

    // The agent stops without landing the branch.
    kanbanDb.updateCard(cardId, { agentStatus: 'idle' });
    assert.equal((await service.getBoardStates(projectId)).states[cardId].state, 'conflict');
    assert.equal(kanbanDb.getCard(cardId)?.merge_status, 'failed');

    // It is resolved by hand (or by a second run): the card reads as merged.
    mustGit(['merge', '-q', '-X', 'theirs', '--no-edit', 'feature'], repo);
    assert.equal((await service.getBoardStates(projectId)).states[cardId].state, 'merged');
    assert.equal(kanbanDb.getCard(cardId)?.merge_status, 'merged');
  });
});

test('a card whose branch is already in the target is reported as merged without a new commit', async () => {
  await withRepository(async ({ repo, projectId, service }) => {
    mustGit(['branch', '-f', 'main', 'feature'], repo);
    const cardId = reviewCard(projectId, 'feature');
    const result = await service.mergeCard(cardId, { source: null, target: 'main', push: true, userId: null });
    assert.equal(result.outcome, 'already-merged');
    assert.equal(result.commit, null);
  });
});

test('a merged target that tracks a remote branch is pushed', async () => {
  await withRepository(async ({ root, repo, projectId, service }) => {
    const remote = path.join(root, 'remote.git');
    mustGit(['init', '-q', '--bare', remote], root);
    mustGit(['remote', 'add', 'origin', remote], repo);
    mustGit(['push', '-q', '-u', 'origin', 'main'], repo);
    const cardId = reviewCard(projectId, 'feature');

    const info = await service.getCardInfo(cardId);
    assert.equal(info.upstream, 'origin/main');
    assert.equal(info.unpushed, 0);

    const result = await service.mergeCard(cardId, { source: null, target: 'main', push: true, userId: null });
    assert.equal(result.pushed, true);
    assert.equal(mustGit(['rev-parse', 'main'], remote), result.commit);
  });
});

test('refuses a merge while the agent works, or onto the same branch', async () => {
  await withRepository(async ({ projectId, service }) => {
    const cardId = reviewCard(projectId, 'feature');
    await assert.rejects(
      service.mergeCard(cardId, { source: 'feature', target: 'feature', push: false, userId: null }),
      /même/,
    );
    kanbanDb.updateCard(cardId, { agentStatus: 'running' });
    await assert.rejects(
      service.mergeCard(cardId, { source: null, target: 'main', push: false, userId: null }),
      /travaille encore/,
    );
  });
});

test('the badge tells whether the merged work reached the remote branch', async () => {
  await withRepository(async ({ root, repo, projectId, service }) => {
    const remote = path.join(root, 'remote.git');
    mustGit(['init', '-q', '--bare', '-b', 'main', remote], root);
    mustGit(['remote', 'add', 'origin', remote], repo);
    mustGit(['push', '-q', 'origin', 'main'], repo);
    mustGit(['branch', '--set-upstream-to=origin/main', 'main'], repo);
    const cardId = reviewCard(projectId, 'feature');

    assert.deepEqual((await service.getBoardStates(projectId)).states[cardId].remote, { state: 'local', ref: 'origin/main' });

    // Merged locally without pushing: still not deployed.
    await service.mergeCard(cardId, { source: null, target: 'main', push: false, userId: null });
    assert.deepEqual((await service.getBoardStates(projectId)).states[cardId].remote, { state: 'local', ref: 'origin/main' });

    mustGit(['push', '-q', 'origin', 'main'], repo);
    const pushed = (await service.getBoardStates(projectId)).states[cardId];
    assert.equal(pushed.state, 'merged');
    assert.deepEqual(pushed.remote, { state: 'pushed', ref: 'origin/main' });
  });
});
