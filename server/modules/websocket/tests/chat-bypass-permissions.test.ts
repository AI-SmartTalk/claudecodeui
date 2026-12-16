import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import {
  addSessionBypassPermissionsResolver,
  handleChatConnection,
} from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

const CARD_SESSION = 'card-session';
const MASCOT_SESSION = 'mascot-session';
const PLAIN_SESSION = 'plain-session';

type RunCall = { options: Record<string, unknown> };

/** A gateway with a stub runtime; two modules flag their own sessions as « no prompts ». */
async function withGateway(
  runTest: (send: (sessionId: string, options?: Record<string, unknown>) => Promise<void>, runs: RunCall[]) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-bypass-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const runs: RunCall[] = [];
  const socket = new EventEmitter() as EventEmitter & { readyState: number; send: (data: string) => void };
  socket.readyState = 1;
  socket.send = () => {};
  // Like the Kanban and mascot modules at boot: each knows only its own sessions.
  const removeKanban = addSessionBypassPermissionsResolver((sessionId) => sessionId === CARD_SESSION);
  const removeMascot = addSessionBypassPermissionsResolver((sessionId) => sessionId === MASCOT_SESSION);

  try {
    const now = new Date().toISOString();
    for (const id of [CARD_SESSION, MASCOT_SESSION, PLAIN_SESSION]) {
      sessionsDb.createSession(id, 'claude', tempDirectory, id, now, now, null as never);
    }
    handleChatConnection(socket as never, { user: { id: 1 } } as never, {
      runtime: {
        hasRuntime: () => true,
        run: async (_provider: string, _command: string, options: Record<string, unknown>) => {
          runs.push({ options });
        },
      } as never,
    });
    const send = async (sessionId: string, options: Record<string, unknown> = {}) => {
      socket.emit('message', JSON.stringify({ type: 'chat.send', sessionId, content: 'salut', options }));
      await new Promise((resolve) => { setTimeout(resolve, 30); });
    };
    await runTest(send, runs);
  } finally {
    removeKanban();
    removeMascot();
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('a card conversation stays without prompts whatever mode the phone sends', async () => {
  await withGateway(async (send, runs) => {
    // The iOS chat sends its own default mode: the card's agent must not restart in it.
    await send(CARD_SESSION, { permissionMode: 'default', toolsSettings: { allowedTools: ['Read'], skipPermissions: false } });
    assert.equal(runs[0].options.permissionMode, 'bypassPermissions');
    const settings = runs[0].options.toolsSettings as Record<string, unknown>;
    assert.equal(settings.skipPermissions, true);
    assert.deepEqual(settings.allowedTools, ['Read']);
  });
});

test('every registered module flags its own sessions, the others keep the client mode', async () => {
  await withGateway(async (send, runs) => {
    await send(MASCOT_SESSION);
    assert.equal(runs[0].options.permissionMode, 'bypassPermissions');
    await send(PLAIN_SESSION, { permissionMode: 'default' });
    assert.equal(runs[1].options.permissionMode, 'default');
    assert.equal(runs[1].options.toolsSettings, undefined);
  });
});
