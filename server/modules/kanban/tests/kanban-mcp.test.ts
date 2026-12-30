import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import { closeConnection, initializeDatabase, kanbanDb, projectsDb } from '@/modules/database/index.js';
import kanbanRoutes from '@/modules/kanban/kanban.routes.js';
import kanbanMcpRoutes from '@/modules/kanban/kanban-mcp.routes.js';
import { getKanbanMcpToken, kanbanMcpService, resolveProjectFromDirectory } from '@/modules/kanban/services/kanban-mcp.service.js';
import { kanbanService } from '@/modules/kanban/services/kanban.service.js';
import { findApplicationRoot, getModuleDirectory } from '@/shared/utils.js';

async function withIsolatedDatabase(runTest: (workspace: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'kanban-mcp-'));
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

test('the board is found from any directory inside the project, deepest project first', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const app = path.join(workspace, 'app');
    const worktree = path.join(app, '.worktrees', 'feature');
    await mkdir(path.join(app, 'src'), { recursive: true });
    await mkdir(worktree, { recursive: true });
    const parent = projectsDb.createProjectPath(app)!.project!.project_id;
    const child = projectsDb.createProjectPath(worktree)!.project!.project_id;
    assert.equal(resolveProjectFromDirectory(path.join(app, 'src')).projectId, parent);
    assert.equal(resolveProjectFromDirectory(worktree).projectId, child);
    assert.throws(() => resolveProjectFromDirectory(path.join(workspace, 'elsewhere')), /Aucun projet/);
  });
});

test('the tools create, find by ticket key, move and comment cards', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const created = kanbanMcpService.callTool('kanban_create_card', {
      cwd: workspace,
      title: 'Exporter les commandes en CSV',
      description: '## À faire\n- bouton export',
    }) as { id: string; column: string };
    assert.equal(created.column, 'backlog');
    assert.match(kanbanDb.listComments(created.id)[0].body, /créée par un agent/);

    kanbanDb.upsertExternalCard({
      projectId, source: 'jira', externalId: '1', externalKey: 'SHOP-42', externalUrl: null, externalStatus: 'To Do',
      externalUpdatedAt: 't', externalMeta: {}, title: 'Pagination', description: '', columnKey: 'todo',
    });
    const listed = kanbanMcpService.callTool('kanban_list_cards', { cwd: workspace, query: 'csv' }) as Array<{ id: string }>;
    assert.deepEqual(listed.map((card) => card.id), [created.id]);

    const moved = (await kanbanMcpService.callTool('kanban_update_card', { cwd: workspace, card: 'shop-42', column: 'review' })) as { column: string };
    assert.equal(moved.column, 'review');
    kanbanMcpService.callTool('kanban_comment', { cwd: workspace, card: 'SHOP-42', body: 'Vu' });
    const card = kanbanMcpService.callTool('kanban_get_card', { cwd: workspace, card: 'SHOP-42' }) as { comments: Array<{ author: string; body: string }> };
    assert.equal(card.comments.at(-1)?.author, 'agent');
    assert.throws(() => kanbanMcpService.callTool('kanban_update_card', { cwd: workspace, card: 'nope' }), /introuvable/);
    assert.throws(() => kanbanMcpService.callTool('kanban_create_card', { cwd: workspace, title: 'x', column: 'later' }), /column must be/);
  });
});

test('an agent comment can carry its screenshots as proof', async () => {
  await withIsolatedDatabase(async (workspace) => {
    projectsDb.createProjectPath(workspace);
    const created = kanbanMcpService.callTool('kanban_create_card', { cwd: workspace, title: 'Menu principal' }) as { id: string };
    const screenshot = path.join(workspace, 'menu après.png');
    await writeFile(screenshot, 'png-bytes');
    const store = path.join(workspace, 'store');

    const copied = kanbanMcpService.attachProofFiles([screenshot], store);
    assert.equal(copied.length, 1);
    assert.equal(copied[0].name, 'menu après.png');
    assert.equal(copied[0].mimeType, 'image/png');
    assert.equal(await readFile(copied[0].path as string, 'utf8'), 'png-bytes', 'the file is copied into the store');
    assert.match(path.basename(copied[0].path as string), /^kanban-proof-.+-menu_apr.+s\.png$/);

    assert.throws(() => kanbanMcpService.attachProofFiles(['relatif.png'], store), /absolute/);
    assert.throws(() => kanbanMcpService.attachProofFiles([path.join(workspace, 'absent.png')], store), /does not exist/);
    assert.throws(() => kanbanMcpService.attachProofFiles('x', store), /array/);

    kanbanDb.addComment({ cardId: created.id, author: 'agent', body: 'Le menu', attachments: [...copied, { path: '/x/sortie.log', name: 'sortie.log' }], delivered: true });
    kanbanDb.addComment({ cardId: created.id, author: 'user', body: 'ma photo', attachments: [{ path: '/x/moi.png', name: 'moi.png' }], delivered: true });
    const proofs = kanbanService.getCard(created.id).proofs as Array<{ name: string }>;
    assert.deepEqual(proofs.map((proof) => proof.name), ['menu après.png'], 'only the agent\'s images count as proof');

    const result = kanbanMcpService.callTool('kanban_comment', { cwd: workspace, card: created.id, body: 'Le menu', files: [] }) as { attached: number };
    assert.equal(result.attached, 0);
    assert.throws(
      () => kanbanMcpService.callTool('kanban_comment', { cwd: workspace, card: created.id, body: 'x', files: ['nope.png'] }),
      /absolute/,
    );
  });
});

/** Talks to the real MCP script over stdio, the way an agent CLI does. */
test('the MCP script speaks JSON-RPC over stdio and reaches the board through the routes', async () => {
  await withIsolatedDatabase(async (workspace) => {
    const projectId = projectsDb.createProjectPath(workspace)!.project!.project_id;
    const app = express();
    app.use(express.json());
    app.use('/api/kanban', kanbanRoutes);
    app.use('/api/kanban-mcp', kanbanMcpRoutes);
    const server = app.listen(0);
    const port = (server.address() as AddressInfo).port;

    const root = findApplicationRoot(getModuleDirectory(import.meta.url));
    const script = path.join(root, 'server', 'modules', 'kanban', 'kanban-mcp.ts');
    const child = spawn(path.join(root, 'node_modules', '.bin', 'tsx'), ['--tsconfig', path.join(root, 'server', 'tsconfig.json'), script], {
      cwd: workspace,
      env: {
        ...process.env,
        CLOUDCLI_KANBAN_MCP_TOKEN: getKanbanMcpToken(),
        CLOUDCLI_KANBAN_API_URL: `http://127.0.0.1:${port}/api/kanban-mcp`,
      },
    });
    const responses = new Map<number, Record<string, unknown>>();
    let buffer = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const message = JSON.parse(buffer.slice(0, index)) as { id: number };
        buffer = buffer.slice(index + 1);
        responses.set(message.id, message);
      }
    });
    const call = async (id: number, method: string, params: Record<string, unknown> = {}) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      for (let attempt = 0; attempt < 200 && !responses.has(id); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return responses.get(id) as { result?: Record<string, unknown>; error?: unknown };
    };

    try {
      const init = await call(1, 'initialize');
      assert.ok(init.result);
      assert.equal((init.result.serverInfo as { name: string }).name, 'cloudcli-kanban');
      const list = await call(2, 'tools/list');
      assert.ok(list.result);
      const tools = list.result.tools as Array<{ name: string; inputSchema: { properties: { provider?: { enum: string[] } } } }>;
      for (const name of ['kanban_create_card', 'kanban_update_card']) {
        assert.ok(tools.find(tool => tool.name === name)?.inputSchema.properties.provider?.enum.includes('codex'));
      }
      // Same PATCH as the iOS project menu, followed by creation without an explicit agent.
      const projectUrl = `http://127.0.0.1:${port}/api/kanban/projects/${projectId}`;
      const saved = await fetch(`${projectUrl}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultProvider: 'codex', defaultModel: 'test-model' }),
      });
      assert.equal(saved.status, 200);
      const board = await (await fetch(`${projectUrl}/cards`)).json() as { data: { settings: { defaultProvider: string; defaultModel: string } } };
      assert.equal(board.data.settings.defaultModel, 'test-model');
      assert.equal(board.data.settings.defaultProvider, 'codex');
      const created = await call(3, 'tools/call', { name: 'kanban_create_card', arguments: { title: 'Depuis le MCP', description: 'ok' } });
      assert.ok(created.result);
      const text = (created.result.content as Array<{ text: string }>)[0].text;
      const card = JSON.parse(text);
      assert.equal(card.title, 'Depuis le MCP');
      assert.equal(card.provider, 'codex');
      const patch = await fetch(`http://127.0.0.1:${port}/api/kanban/cards/${card.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'custom', effort: 'high' }),
      });
      assert.equal(patch.status, 200);
      const changed = kanbanService.getCard(card.id);
      assert.equal(changed.effort, 'high');
      assert.equal(changed.model, 'custom');
      assert.equal(changed.agentStatus, 'idle');
      for (const [id, provider] of [[5, 'claude'], [6, 'codex']] as const) {
        const updated = await call(id, 'tools/call', { name: 'kanban_update_card', arguments: { card: card.id, provider } });
        assert.ok(updated.result);
        assert.equal(JSON.parse((updated.result.content as Array<{ text: string }>)[0].text).provider, provider);
        assert.equal(kanbanService.getCard(card.id).provider, provider);
        assert.equal(kanbanService.getCard(card.id).effort, null);
      }
      const failed = await call(4, 'tools/call', { name: 'kanban_get_card', arguments: { card: 'missing' } });
      assert.equal(failed.result?.isError, true);
    } finally {
      child.kill();
      server.close();
    }
  });
});

test('MCP assigns Codex on create and update, clears stale models and honors the board default', async () => {
  await withIsolatedDatabase(async (cwd) => {
    const projectId = projectsDb.createProjectPath(cwd)!.project!.project_id;
    await kanbanService.updateSettings(projectId, { defaultProvider: 'codex' });
    const create = (args: Record<string, unknown>) =>
      kanbanMcpService.callTool('kanban_create_card', { cwd, title: 'Test', ...args }) as { id: string; provider: string };
    assert.equal(create({}).provider, 'codex');
    const card = create({ provider: 'claude', model: 'opus' }).id;
    const update = async (args: Record<string, unknown>) =>
      await kanbanMcpService.callTool('kanban_update_card', { cwd, card, ...args }) as { provider: string; model: string | null };
    await assert.rejects(update({ provider: 'unknown' }), /provider/);
    assert.equal(kanbanService.getCard(card).model, 'opus');
    const switched = await update({ provider: 'codex' });
    assert.equal(switched.provider, 'codex');
    assert.equal(switched.model, null);
    assert.equal((await update({ model: 'gpt-5' })).model, 'gpt-5');
    assert.equal((await update({ title: 'Renamed' })).model, 'gpt-5');
    assert.equal((await update({ model: null })).model, null);
    await kanbanService.updateSettings(projectId, { defaultProvider: 'claude' });
    assert.equal(create({ provider: 'codex' }).provider, 'codex');
  });
});
