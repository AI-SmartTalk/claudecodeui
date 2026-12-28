import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import kanbanRoutes from '../kanban.routes.js';

test('practice routes reject ambiguous batches, malformed decisions and incomplete writes before dispatch', async () => {
  const app = express();
  app.use(express.json());
  app.use(kanbanRoutes);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', () => resolve(null)));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/projects/example`;
    for (const [endpoint, body] of [
      ['review', { ids: ['same', 'same'], feedback: '' }],
      ['review', { ids: [], feedback: '' }],
      ['learning', { cardId: 'a', choice: 'yes' }],
      ['practice', { raw: '{}' }],
    ]) {
      const response = await fetch(`${base}/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400);
    }
  } finally {
    server.close();
  }
});
