import type { KanbanBoardSettings, KanbanCard, MascotDigest, MascotMood } from '@/shared/types';

/**
 * What changed on the board since `since` (ISO time of the last visit; null on a
 * first visit, where only the present state is reported). Computed from the
 * cards themselves, since the server keeps no per-user digest yet.
 */
export function buildMascotDigest(cards: KanbanCard[], since: string | null): MascotDigest {
  const sinceTime = since ? new Date(since).getTime() : null;
  const isAfterVisit = (iso: string) => sinceTime !== null && new Date(iso).getTime() > sinceTime;

  return {
    since,
    finished: cards.filter((card) => (
      (card.column === 'review' || card.column === 'done')
      && card.agentStatus !== 'running'
      && card.agentStatus !== 'queued'
      && isAfterVisit(card.updatedAt)
    )),
    running: cards.filter((card) => card.agentStatus === 'running'),
    needsAttention: cards.filter((card) => card.agentStatus === 'blocked' || card.agentStatus === 'failed'),
    toTest: cards.filter((card) => card.column === 'review'),
    created: cards.filter((card) => isAfterVisit(card.createdAt)),
  };
}

/** True when the digest has nothing to say, so the greeting can stay short. */
export function isDigestEmpty(digest: MascotDigest): boolean {
  return digest.finished.length === 0
    && digest.running.length === 0
    && digest.needsAttention.length === 0
    && digest.toTest.length === 0
    && digest.created.length === 0;
}

/**
 * The dock's mood from the board: an agent at work, trouble (a blocked card or
 * a usage-limit pause), a just-finished run, or sleepy when nothing is going on.
 */
export function deriveMascotMood(
  cards: KanbanCard[],
  settings: KanbanBoardSettings,
  isCelebrating: boolean,
): MascotMood {
  const hasRunning = cards.some((card) => card.agentStatus === 'running');
  if (settings.pausedUntil || cards.some((card) => card.agentStatus === 'blocked' || card.agentStatus === 'failed')) {
    return 'worried';
  }
  if (hasRunning) return 'working';
  if (isCelebrating) return 'success';
  const hasQueued = cards.some((card) => card.agentStatus === 'queued');
  return hasQueued || cards.some((card) => card.column === 'review') ? 'idle' : 'sleepy';
}
