import { useTranslation } from 'react-i18next';

import type { MascotMood } from '@/shared/types';
import { Mascot } from '@/modules/mascot/Mascot';

type MascotDockProps = {
  mood: MascotMood;
  /** Opens the conversation with the mascot. */
  onOpen: () => void;
};

/** Used by the project-workspace module: the mascot floating at the bottom right of the workspace, whose mood follows the Kanban board; a click opens the chat. */
export function MascotDock({ mood, onOpen }: MascotDockProps) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={t('mascot.dock.open', { defaultValue: 'Talk to the mascot' })}
      title={t('mascot.dock.open', { defaultValue: 'Talk to the mascot' })}
      data-mascot-mood={mood}
      className="absolute bottom-4 right-4 z-30 rounded-full transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      <Mascot mood={mood} size={84} className="drop-shadow-lg" />
    </button>
  );
}
