import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, X } from 'lucide-react';

import { ChatInterface } from '@/modules/chat';
import { usePaletteOps } from '@/modules/command-palette';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { useProcessingSessions } from '@/shared/context/SessionProtectionContext';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import type { MascotQuickAction, Project } from '@/shared/types';
import { Mascot } from '@/modules/mascot/Mascot';
import { useMascotSession } from '@/modules/mascot/hooks/useMascotSession';

type MascotChatPanelProps = {
  project: Project;
  /** Opens the conversation of this card instead of the project's; null for the project's. */
  cardId?: string | null;
  /** Shown under the title instead of the project name (the card's title). */
  subtitle?: string;
  /** Replaces the default board questions with these chips. */
  quickActions?: MascotQuickAction[];
  /** `inline` fills its parent (a card dialog) instead of floating over the workspace. */
  layout?: 'drawer' | 'inline';
  /** Text to drop in the composer when the panel opens (the greeting's "Tell me more"); null for none. */
  initialPrompt: string | null;
  onClose: () => void;
  onFileOpen: (filePath: string) => void;
};

/** Quick questions offered above the conversation; each fills the composer so it can be tweaked before sending. */
const SUGGESTIONS = [
  { key: 'toTest', defaultValue: 'What is left to test?' },
  { key: 'progress', defaultValue: 'Where does the board stand?' },
  { key: 'next', defaultValue: 'What should the agent do next?' },
] as const;

/**
 * Used by the project-workspace module (drawer) and the mascot's card block (inline in the card dialog): the drawer laid over the workspace where
 * the user talks to the mascot. It reuses the chat module's conversation view on
 * the project's mascot session, and the mascot talks while the reply streams.
 */
export function MascotChatPanel({ project, cardId = null, subtitle, quickActions, layout = 'drawer', initialPrompt, onClose, onFileOpen }: MascotChatPanelProps) {
  const { t } = useTranslation();
  const { ws, sendMessage } = useWebSocket();
  const { showRawParameters, showThinking, sendByCtrlEnter } = useUiPreferences();
  const processingSessions = useProcessingSessions();
  const { insertComposerText } = usePaletteOps();
  const { session, error } = useMascotSession(project.projectId, cardId);
  const promptedSessionRef = useRef<string | null>(null);

  // The chat registers its composer with the palette ops when it mounts, which happens in the
  // same commit as `session` being set: child effects run first, so the composer is ready here.
  useEffect(() => {
    if (!session || !initialPrompt || promptedSessionRef.current === session.id) return;
    promptedSessionRef.current = session.id;
    insertComposerText(initialPrompt);
  }, [session, initialPrompt, insertComposerText]);

  const actions: MascotQuickAction[] = quickActions ?? SUGGESTIONS.map((suggestion) => ({
    key: suggestion.key,
    label: t(`mascot.chat.suggestions.${suggestion.key}`, { defaultValue: suggestion.defaultValue }),
    prompt: t(`mascot.chat.suggestions.${suggestion.key}`, { defaultValue: suggestion.defaultValue }),
  }));
  const isTalking = Boolean(session && processingSessions.has(session.id));

  return (
    <aside
      role="dialog"
      aria-label={t('mascot.chat.title', { defaultValue: 'Chat with the mascot' })}
      className={layout === 'inline'
        ? 'flex h-[30rem] flex-col overflow-hidden rounded-xl border border-border bg-background'
        : 'absolute inset-0 z-40 flex flex-col overflow-hidden border border-border bg-background shadow-2xl sm:inset-auto sm:bottom-4 sm:right-4 sm:h-[min(40rem,calc(100%-2rem))] sm:w-[27rem] sm:rounded-2xl'}
    >
      <header className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
        <Mascot mood={isTalking ? 'talking' : 'idle'} size={44} />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold">{t('mascot.chat.title', { defaultValue: 'Chat with the mascot' })}</div>
          <div className="truncate text-xs text-muted-foreground">{subtitle ?? project.displayName}</div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('mascot.chat.close', { defaultValue: 'Close' })}
          className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </header>

      <div className="flex gap-1.5 overflow-x-auto border-b border-border/40 px-3 py-2">
        {actions.map((action) => (
          <button
            key={action.key}
            type="button"
            disabled={!session || action.disabled}
            onClick={() => {
              if (action.prompt) insertComposerText(action.prompt);
              else action.onRun?.();
            }}
            className="shrink-0 rounded-full border border-primary/30 px-3 py-1 text-xs text-primary hover:bg-primary/10 disabled:opacity-50"
          >
            {action.label}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1">
        {error ? (
          <p className="p-4 text-sm text-destructive">{error}</p>
        ) : !session ? (
          <div className="flex h-full items-center justify-center text-muted-foreground"><Loader2 className="animate-spin" /></div>
        ) : (
          <ChatInterface
            isActive
            selectedProject={project}
            selectedSession={session}
            ws={ws}
            sendMessage={sendMessage}
            onFileOpen={onFileOpen}
            showRawParameters={showRawParameters}
            showThinking={showThinking}
            sendByCtrlEnter={sendByCtrlEnter}
          />
        )}
      </div>
    </aside>
  );
}
