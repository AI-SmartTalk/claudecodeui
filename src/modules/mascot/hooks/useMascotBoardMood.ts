import { useEffect, useMemo, useRef, useState } from 'react';

import type { KanbanBoardSettings, KanbanCard, MascotMood } from '@/shared/types';
import { deriveMascotMood } from '@/modules/mascot/utils/mascotDigest';

/** How long the mascot celebrates after an agent finishes. */
const CELEBRATION_MS = 8000;

/** The mascot's mood as the board dictates it; briefly `success` when the last running agent finishes. */
export function useMascotBoardMood(cards: KanbanCard[], settings: KanbanBoardSettings): MascotMood {
  // True during the short celebration after the board goes from "an agent is running" to "none is".
  const [isCelebrating, setIsCelebrating] = useState(false);
  const hadRunningRef = useRef(false);

  const hasRunning = cards.some((card) => card.agentStatus === 'running');
  useEffect(() => {
    const finished = hadRunningRef.current && !hasRunning;
    hadRunningRef.current = hasRunning;
    if (!finished) return undefined;
    setIsCelebrating(true);
    const timer = window.setTimeout(() => setIsCelebrating(false), CELEBRATION_MS);
    return () => window.clearTimeout(timer);
  }, [hasRunning]);

  return useMemo(() => deriveMascotMood(cards, settings, isCelebrating), [cards, settings, isCelebrating]);
}
