import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { KanbanBoardSettings, KanbanCard, KanbanCardMergeSummary, KanbanColumnKey, LLMProvider } from '@/shared/types';

/**
 * How often the board refreshes while it is on screen. The agent moves cards
 * on its own (running → review), and there is no realtime event for it, so the
 * board polls; a few seconds is plenty for a view the user glances at.
 */
const BOARD_POLL_INTERVAL_MS = 4000;

type BoardResponse = {
  data: { columns: KanbanColumnKey[]; cards: KanbanCard[]; settings: KanbanBoardSettings; releaseCount: number };
};

type MergeStatesResponse = {
  data: { target: string | null; states: Record<string, KanbanCardMergeSummary> };
};

const DEFAULT_SETTINGS: KanbanBoardSettings = { autopilot: false, pausedUntil: null, pauseReason: null };

/** Loads one project's board, keeps it fresh while visible, and exposes the card moves. */
export function useKanbanBoard(projectId: string | null, isVisible: boolean) {
  // The board as last read from the server; every mutation re-reads it.
  const [cards, setCards] = useState<KanbanCard[]>([]);
  // True only until the first read of a project lands, so polls never flash a spinner.
  const [isLoading, setIsLoading] = useState(true);
  // Autopilot and pause as last read; the server changes the pause on its own, so it is polled with the cards.
  const [settings, setSettings] = useState<KanbanBoardSettings>(DEFAULT_SETTINGS);
  // How many deliveries were closed, for the "Deliveries" button; also server-owned.
  const [releaseCount, setReleaseCount] = useState(0);
  // Where each finished card's branch stands against its merge target (badges); empty outside a git repository.
  const [mergeStates, setMergeStates] = useState<Record<string, KanbanCardMergeSummary>>({});
  // The last load failure, shown above the board until a read succeeds.
  const [error, setError] = useState<string | null>(null);
  // Ignores a response for a project the user has since navigated away from.
  const requestedProjectRef = useRef<string | null>(projectId);

  const refresh = useCallback(async () => {
    if (!projectId) {
      return;
    }
    requestedProjectRef.current = projectId;
    try {
      const body = await readApiJson<BoardResponse>(await api.kanban.board(projectId));
      if (requestedProjectRef.current !== projectId) {
        return;
      }
      setCards(body.data.cards);
      setSettings(body.data.settings ?? DEFAULT_SETTINGS);
      setReleaseCount(body.data.releaseCount ?? 0);
      setError(null);
      // Best effort: a project that is not a git repository simply shows no merge badges.
      try {
        const merge = await readApiJson<MergeStatesResponse>(await api.kanban.mergeStates(projectId));
        if (requestedProjectRef.current === projectId) {
          setMergeStates(merge.data.states ?? {});
        }
      } catch {
        if (requestedProjectRef.current === projectId) {
          setMergeStates({});
        }
      }
    } catch (loadError) {
      if (requestedProjectRef.current === projectId) {
        setError(loadError instanceof Error ? loadError.message : String(loadError));
      }
    } finally {
      if (requestedProjectRef.current === projectId) {
        setIsLoading(false);
      }
    }
  }, [projectId]);

  useEffect(() => {
    setCards([]);
    setSettings(DEFAULT_SETTINGS);
    setReleaseCount(0);
    setMergeStates({});
    setIsLoading(true);
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!isVisible || !projectId) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refresh();
      }
    }, BOARD_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [isVisible, projectId, refresh]);

  /** Moves a card to a column, optimistically, then re-reads the board. */
  const moveCard = useCallback(async (cardId: string, column: KanbanColumnKey, position?: number) => {
    setCards((current) => current.map((card) => (
      card.id === cardId ? { ...card, column, position: position ?? Number.MAX_SAFE_INTEGER } : card
    )));
    try {
      await readApiJson(await api.kanban.updateCard(cardId, position === undefined ? { column } : { column, position }));
    } catch (moveError) {
      setError(moveError instanceof Error ? moveError.message : String(moveError));
    }
    await refresh();
  }, [refresh]);

  /** Moves several cards to one column at once (multi-select), optimistically, then re-reads the board. */
  const moveCards = useCallback(async (cardIds: string[], column: KanbanColumnKey) => {
    if (cardIds.length === 0) {
      return;
    }
    const moved = new Set(cardIds);
    setCards((current) => current.map((card) => (
      moved.has(card.id) ? { ...card, column, position: Number.MAX_SAFE_INTEGER } : card
    )));
    // One request per card, in order, so the cards land in the column in the order they were listed.
    for (const cardId of cardIds) {
      try {
        await readApiJson(await api.kanban.updateCard(cardId, { column }));
      } catch (moveError) {
        setError(moveError instanceof Error ? moveError.message : String(moveError));
      }
    }
    await refresh();
  }, [refresh]);

  /** Schedules a card (ISO instant) or unschedules it (null), then re-reads the board; rejects with the server's message. */
  const scheduleCard = useCallback(async (cardId: string, scheduledAt: string | null, scheduledColumn: 'todo' | 'in_progress' = 'todo') => {
    try {
      await readApiJson(await api.kanban.schedule(cardId, scheduledAt, scheduledColumn));
    } finally {
      await refresh();
    }
  }, [refresh]);

  /** Queues every card of a column for the agent, one after the other. */
  const queueColumn = useCallback(async (column: KanbanColumnKey): Promise<number> => {
    if (!projectId) {
      return 0;
    }
    const body = await readApiJson<{ data: { queued: number } }>(await api.kanban.queue(projectId, { column }));
    await refresh();
    return body.data.queued;
  }, [projectId, refresh]);

  /** Turns autopilot on or off; on, the agent starts the top "to do" card right away. */
  const setAutopilot = useCallback(async (enabled: boolean) => {
    if (!projectId) {
      return;
    }
    setSettings((current) => ({ ...current, autopilot: enabled }));
    try {
      await readApiJson(await api.kanban.updateSettings(projectId, { autopilot: enabled }));
    } catch (settingsError) {
      setError(settingsError instanceof Error ? settingsError.message : String(settingsError));
    }
    await refresh();
  }, [projectId, refresh]);

  /** Sets the agent that new cards get by default (Claude, Codex…). */
  const setDefaultProvider = useCallback(async (defaultProvider: LLMProvider) => {
    if (!projectId) {
      return;
    }
    setSettings((current) => ({ ...current, defaultProvider }));
    try {
      await readApiJson(await api.kanban.updateSettings(projectId, { defaultProvider }));
    } catch (settingsError) {
      setError(settingsError instanceof Error ? settingsError.message : String(settingsError));
    }
    await refresh();
  }, [projectId, refresh]);

  /** Ends a usage-limit pause now and resumes the blocked cards. */
  const resumeBoard = useCallback(async () => {
    if (!projectId) {
      return;
    }
    try {
      await readApiJson(await api.kanban.resume(projectId));
    } catch (resumeError) {
      setError(resumeError instanceof Error ? resumeError.message : String(resumeError));
    }
    await refresh();
  }, [projectId, refresh]);

  /** Closes the done cards into a delivery; resolves to how many cards it holds. */
  const closeRelease = useCallback(async (name: string | null): Promise<number> => {
    if (!projectId) {
      return 0;
    }
    const body = await readApiJson<{ data: { cardCount: number } }>(await api.kanban.closeRelease(projectId, { name }));
    await refresh();
    return body.data.cardCount;
  }, [projectId, refresh]);

  return {
    cards,
    settings,
    releaseCount,
    mergeStates,
    isLoading,
    error,
    refresh,
    moveCard,
    moveCards,
    scheduleCard,
    queueColumn,
    setAutopilot,
    setDefaultProvider,
    resumeBoard,
    closeRelease,
  };
}

/** The board as `useKanbanBoard` returns it; the workspace loads it once and hands it to the board view and the mascot. */
export type KanbanBoardState = ReturnType<typeof useKanbanBoard>;
