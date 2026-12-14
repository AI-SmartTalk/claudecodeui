import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { MascotMood } from '@/shared/types';
import { Mascot } from '@/modules/mascot/Mascot';

type MascotDockProps = {
  mood: MascotMood;
  /** Opens the conversation with the mascot. */
  onOpen: () => void;
};

const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"]';

/** Tracks whether a modal dialog is open anywhere in the app (they are portalled to the body). */
function useIsModalOpen(): boolean {
  const [isModalOpen, setIsModalOpen] = useState(false);
  useEffect(() => {
    const update = () => setIsModalOpen(document.querySelector(MODAL_SELECTOR) !== null);
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.body, { childList: true });
    return () => observer.disconnect();
  }, []);
  return isModalOpen;
}

/**
 * Used by the project-workspace module: the mascot floating at the bottom right of the screen, whose mood follows the Kanban board; a click opens the chat.
 * It stays above modal dialogs (card creation, card details…) so it keeps reacting while the user types there; it is then smaller and inert so it never blocks the dialog.
 */
export function MascotDock({ mood, onOpen }: MascotDockProps) {
  const { t } = useTranslation();
  const isModalOpen = useIsModalOpen();
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={t('mascot.dock.open', { defaultValue: 'Talk to the mascot' })}
      title={t('mascot.dock.open', { defaultValue: 'Talk to the mascot' })}
      data-mascot-mood={mood}
      data-mascot-over-modal={isModalOpen || undefined}
      tabIndex={isModalOpen ? -1 : undefined}
      aria-hidden={isModalOpen || undefined}
      className={`fixed bottom-4 right-4 z-[60] rounded-full transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary pb-[env(safe-area-inset-bottom)] ${isModalOpen ? 'pointer-events-none' : 'hover:scale-105'}`}
    >
      <Mascot mood={mood} size={isModalOpen ? 56 : 84} className="drop-shadow-lg" />
    </button>
  );
}
