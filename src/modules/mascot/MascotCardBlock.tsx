import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { KanbanCardDetails, MascotQuickAction, Project } from '@/shared/types';
import { Mascot } from '@/modules/mascot/Mascot';
import { MascotChatPanel } from '@/modules/mascot/MascotChatPanel';
import { deriveCardMascot } from '@/modules/mascot/utils/mascotDigest';

type MascotCardBlockProps = {
  project: Project;
  card: KanbanCardDetails;
  /** Relaunches the card's agent with this instruction (posted as a comment); the card refreshes afterwards. */
  onRelaunch: (instruction: string) => Promise<void>;
  /** Stops (or unqueues) the card's agent; the card refreshes afterwards. */
  onStop: () => Promise<void>;
  onFileOpen: (filePath: string) => void;
};

/**
 * Used by the kanban module's card dialog: the mascot above the card's linked
 * conversations, its mood and one-line bubble following the card's state. A
 * click opens its own conversation about the card, with quick actions that
 * relaunch or stop the agent (relaunching asks for confirmation first).
 */
export function MascotCardBlock({ project, card, onRelaunch, onStop, onFileOpen }: MascotCardBlockProps) {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const { mood, state } = deriveCardMascot(card);
  const isActive = card.agentStatus === 'running' || card.agentStatus === 'queued';

  const bubble = t(`mascot.card.bubble.${state}`, {
    defaultValue: 'Nothing started on this card yet.',
    error: card.agentError ?? '',
  });

  // Relaunching spends agent time, so each relaunch is confirmed before it is sent.
  const relaunch = (key: 'resume' | 'tests') => {
    const instruction = t(`mascot.card.instructions.${key}`, {
      defaultValue: key === 'resume' ? 'Resume the development of this card.' : 'Run the tests again for this card.',
    });
    if (!window.confirm(t('mascot.card.confirmRelaunch', { defaultValue: 'Relaunch the agent on this card?\n\n“{{instruction}}”', instruction }))) {
      return;
    }
    void onRelaunch(instruction);
  };

  const quickActions: MascotQuickAction[] = [
    { key: 'status', label: t('mascot.card.actions.status', { defaultValue: 'Where are we?' }), prompt: t('mascot.card.actions.statusPrompt', { defaultValue: 'Where does this card stand?' }) },
    { key: 'resume', label: t('mascot.card.actions.resume', { defaultValue: 'Resume the dev' }), disabled: isActive, onRun: () => relaunch('resume') },
    { key: 'tests', label: t('mascot.card.actions.tests', { defaultValue: 'Run the tests again' }), disabled: isActive, onRun: () => relaunch('tests') },
    { key: 'stop', label: t('mascot.card.actions.stop', { defaultValue: 'Stop the agent' }), disabled: !isActive, onRun: () => void onStop() },
  ];

  return (
    <div className="space-y-2">
      {!isOpen && (
        <button
          type="button"
          onClick={() => setIsOpen(true)}
          data-mascot-mood={mood}
          aria-label={t('mascot.card.open', { defaultValue: 'Talk to the mascot about this card' })}
          className="flex w-full items-center gap-3 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <Mascot mood={mood} size={56} className="shrink-0" />
          <span className="relative min-w-0 flex-1 rounded-xl bg-background px-3 py-2 text-sm shadow-sm">
            {bubble}
          </span>
        </button>
      )}
      {isOpen && (
        <MascotChatPanel
          project={project}
          cardId={card.id}
          subtitle={card.title}
          layout="inline"
          quickActions={quickActions}
          initialPrompt={null}
          onClose={() => setIsOpen(false)}
          onFileOpen={onFileOpen}
        />
      )}
    </div>
  );
}
