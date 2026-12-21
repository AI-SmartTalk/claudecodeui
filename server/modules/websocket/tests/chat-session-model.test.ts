import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import {
  addSessionModelOverrideResolver,
  handleChatConnection,
  setSessionModelResolver,
} from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

const MASCOT_SESSION = 'mascot-session';
const CARD_AGENT_SESSION = 'card-agent-session';

type RunCall = { options: Record<string, unknown> };

/** A gateway with a stub runtime and a resolver that only knows the mascot session. */
async function withGateway(
  runTest: (
    send: (sessionId: string, options?: Record<string, unknown>) => Promise<void>,
    runs: RunCall[],
    setMascotModel: (model: string) => void,
  ) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-session-model-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const runs: RunCall[] = [];
  const socket = new EventEmitter() as EventEmitter & { readyState: number; send: (data: string) => void };
  socket.readyState = 1;
  socket.send = () => {};

  let mascotModel = 'opus';
  setSessionModelResolver((sessionId) => (sessionId === MASCOT_SESSION ? mascotModel : null));

  try {
    const now = new Date().toISOString();
    sessionsDb.createSession(MASCOT_SESSION, 'claude', tempDirectory, 'Mascotte', now, now, null as never);
    sessionsDb.createSession(CARD_AGENT_SESSION, 'claude', tempDirectory, 'Carte', now, now, null as never);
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
      // The handler is async and the socket listener does not await it.
      await new Promise((resolve) => { setTimeout(resolve, 30); });
    };
    await runTest(send, runs, (model) => { mascotModel = model; });
  } finally {
    setSessionModelResolver(null);
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('a mascot turn without a client model runs on the resolved model, and switches at the next message', async () => {
  await withGateway(async (send, runs, setMascotModel) => {
    await send(MASCOT_SESSION);
    assert.equal(runs[0].options.model, 'opus');
    assert.equal(sessionsDb.getSessionById(MASCOT_SESSION)?.model, 'opus');

    setMascotModel('haiku');
    await send(MASCOT_SESSION);
    assert.equal(runs[1].options.model, 'haiku');
    // Recorded so the resume path does not fall back on the previous choice.
    assert.equal(sessionsDb.getSessionById(MASCOT_SESSION)?.model, 'haiku');
  });
});

test('mascot preference wins over stale client defaults, and other sessions honor the client', async () => {
  await withGateway(async (send, runs) => {
    await send(MASCOT_SESSION, { model: 'sonnet' });
    assert.equal(runs[0].options.model, 'opus');

    await send(CARD_AGENT_SESSION);
    assert.equal(runs[1].options.model, undefined);
    assert.equal(sessionsDb.getSessionById(CARD_AGENT_SESSION)?.model ?? null, null);
    await send(CARD_AGENT_SESSION, { model: 'sonnet' });
    assert.equal(runs[2].options.model, 'sonnet');
  });
});

test('a card conversation keeps the card model whatever model the composer sends', async () => {
  await withGateway(async (send, runs) => {
    const remove = addSessionModelOverrideResolver((sessionId) => (sessionId === CARD_AGENT_SESSION ? 'gpt-6-sol' : null));
    try {
      await send(CARD_AGENT_SESSION, { model: 'gpt-6.1-terra' });
      assert.equal(runs[0].options.model, 'gpt-6-sol');
      assert.equal(sessionsDb.getSessionById(CARD_AGENT_SESSION)?.model, 'gpt-6-sol');

      // Other sessions are untouched.
      await send(MASCOT_SESSION);
      assert.equal(runs[1].options.model, 'opus');
    } finally {
      remove();
    }
  });
});
