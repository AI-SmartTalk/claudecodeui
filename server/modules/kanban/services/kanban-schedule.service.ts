import { kanbanDb } from '@/modules/database/index.js';
import { kanbanService } from '@/modules/kanban/services/kanban.service.js';

/**
 * How often due cards are looked for. The pickers offer minutes, and the
 * query is one indexed read, so a card fires at most this late.
 */
const POLL_INTERVAL_MS = 15_000;

let pollTimer: ReturnType<typeof setInterval> | null = null;
let passInFlight = false;

/**
 * Fires every scheduled card whose time has come (one that came due while the
 * server was down included), oldest first. Each card is claimed before it is
 * moved, so a card rescheduled, moved by hand or deleted in the meantime is
 * skipped. Returns how many cards were fired.
 *
 * Exported for the Kanban module's initializer and for tests, which drive one
 * pass with a chosen clock instead of waiting on the timer.
 */
export async function fireDueScheduledCards(now: Date = new Date()): Promise<number> {
  let fired = 0;
  for (const card of kanbanDb.listDueScheduledCards(now.toISOString())) {
    try {
      if (await kanbanService.fireScheduledCard(card)) {
        fired += 1;
      }
    } catch (error) {
      // One card that cannot start (missing project…) must not hold back the others.
      const message = error instanceof Error ? error.message : String(error);
      console.error('[Kanban] Scheduled card could not start', { cardId: card.id, error: message });
    }
  }
  return fired;
}

/**
 * Starts the schedule poll (once) and runs a first pass right away, so cards
 * that came due while the server was not running go now. The schedule lives
 * in the database: a future card stays scheduled across a restart.
 * Called by the Kanban module's initializer at boot, after the agent runner
 * is installed (firing a card queues its agent).
 */
export function startKanbanScheduler(): void {
  if (pollTimer) {
    return;
  }
  const poll = () => {
    if (passInFlight) {
      return;
    }
    passInFlight = true;
    void fireDueScheduledCards()
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[Kanban] Schedule pass failed', { error: message });
      })
      .finally(() => {
        passInFlight = false;
      });
  };
  pollTimer = setInterval(poll, POLL_INTERVAL_MS);
  // Never keep the process alive just for the schedule.
  pollTimer.unref?.();
  poll();
}
