import { useCallback, useEffect, useState } from 'react';

import type { KanbanCard, MascotDigest } from '@/shared/types';
import { buildMascotDigest } from '@/modules/mascot/utils/mascotDigest';

const LAST_VISIT_KEY_PREFIX = 'mascotLastVisit:';

/** Projects already greeted since the page loaded, so flipping between tabs does not repeat the bubble. */
const greetedProjects = new Set<string>();

function readLastVisit(projectId: string): string | null {
  try {
    return localStorage.getItem(`${LAST_VISIT_KEY_PREFIX}${projectId}`);
  } catch {
    return null;
  }
}

function recordVisit(projectId: string): void {
  try {
    localStorage.setItem(`${LAST_VISIT_KEY_PREFIX}${projectId}`, new Date().toISOString());
  } catch {
    // A full or blocked storage only means the next greeting covers a longer period.
  }
}

/**
 * The greeting shown when a project's board opens: a digest of what changed since
 * the last visit, frozen when the board first loads (the live board keeps
 * moving). `dismiss` records the visit, so the next greeting starts from now.
 */
export function useMascotGreeting(projectId: string, cards: KanbanCard[], isLoading: boolean, enabled: boolean) {
  // The digest being shown; null when there is no greeting (already seen, disabled or empty board).
  const [digest, setDigest] = useState<MascotDigest | null>(null);

  useEffect(() => {
    setDigest(null);
  }, [projectId]);

  useEffect(() => {
    if (!enabled || isLoading || cards.length === 0 || greetedProjects.has(projectId)) return;
    greetedProjects.add(projectId);
    setDigest(buildMascotDigest(cards, readLastVisit(projectId)));
  }, [cards, enabled, isLoading, projectId]);

  const dismiss = useCallback(() => {
    recordVisit(projectId);
    setDigest(null);
  }, [projectId]);

  return { digest, dismiss };
}
