import assert from 'node:assert/strict';

import { test } from 'vitest';

import { buildMascotDigest, deriveCardMascot, deriveMascotMood, isDigestEmpty } from '@/modules/mascot/utils/mascotDigest';
import type { KanbanBoardSettings, KanbanCard } from '@/shared/types';

const settings: KanbanBoardSettings = { autopilot: false, pausedUntil: null, pauseReason: null };

const card = (overrides: Partial<KanbanCard>): KanbanCard => ({
  id: 'c', projectId: 'p', title: 'Card', description: '', column: 'todo', position: 0, provider: 'claude', model: null,
  attachments: [], agentStatus: 'idle', agentError: null, sessions: [], activeSessionId: null, commentCount: 0, external: null,
  latestAgentReply: null, workBranch: null, mergeTarget: null, mergeStatus: null, scheduledAt: null, scheduledColumn: null,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...overrides,
});

test('the digest separates what finished, what runs and what waits for a test', () => {
  const cards = [
    card({ id: 'a', column: 'review', updatedAt: '2026-02-02T00:00:00Z' }),
    card({ id: 'b', column: 'in_progress', agentStatus: 'running' }),
    card({ id: 'c', column: 'review', updatedAt: '2025-12-01T00:00:00Z' }),
    card({ id: 'd', column: 'todo', agentStatus: 'blocked', createdAt: '2026-02-03T00:00:00Z' }),
  ];
  const digest = buildMascotDigest(cards, '2026-02-01T00:00:00Z');
  assert.deepEqual(digest.finished.map((entry) => entry.id), ['a']);
  assert.deepEqual(digest.running.map((entry) => entry.id), ['b']);
  assert.deepEqual(digest.toTest.map((entry) => entry.id), ['a', 'c']);
  assert.deepEqual(digest.needsAttention.map((entry) => entry.id), ['d']);
  assert.deepEqual(digest.created.map((entry) => entry.id), ['d']);
});

test('a first visit reports no history, and a quiet board is empty', () => {
  const digest = buildMascotDigest([card({ column: 'todo' })], null);
  assert.equal(digest.finished.length + digest.created.length, 0);
  assert.equal(isDigestEmpty(digest), true);
});

test('the mood follows the agents: worried beats working, which beats success', () => {
  const running = card({ agentStatus: 'running' });
  const blocked = card({ agentStatus: 'blocked' });
  assert.equal(deriveMascotMood([running, blocked], settings, true), 'worried');
  assert.equal(deriveMascotMood([running], settings, true), 'working');
  assert.equal(deriveMascotMood([card({})], settings, true), 'success');
  assert.equal(deriveMascotMood([card({})], settings, false), 'sleepy');
  assert.equal(deriveMascotMood([card({})], { ...settings, pausedUntil: '2026-01-01T00:00:00Z' }, false), 'worried');
});

test('the card mascot is worried when blocked, working when running and happy when waiting for a test', () => {
  assert.deepEqual(deriveCardMascot({ agentStatus: 'running', column: 'in_progress' }), { mood: 'working', state: 'running' });
  assert.deepEqual(deriveCardMascot({ agentStatus: 'blocked', column: 'in_progress' }), { mood: 'worried', state: 'blocked' });
  assert.deepEqual(deriveCardMascot({ agentStatus: 'idle', column: 'review' }), { mood: 'success', state: 'review' });
  assert.deepEqual(deriveCardMascot({ agentStatus: 'idle', column: 'todo' }), { mood: 'sleepy', state: 'todo' });
});
