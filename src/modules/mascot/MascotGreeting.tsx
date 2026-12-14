import { useTranslation } from 'react-i18next';

import type { KanbanCard, MascotDigest } from '@/shared/types';
import { formatRelativeTime } from '@/shared/utils';
import { isDigestEmpty } from '@/modules/mascot/utils/mascotDigest';

type MascotGreetingProps = {
  digest: MascotDigest;
  /** Opens one of the cards the summary names. */
  onOpenCard: (cardId: string) => void;
  /** "Tell me more": opens the conversation with the mascot. */
  onTellMore: () => void;
  /** "OK": closes the bubble and records the visit. */
  onDismiss: () => void;
};

/** How many cards of one kind the bubble names before collapsing the rest into "+N". */
const MAX_LINKED_CARDS = 3;

type Section = { key: string; cards: KanbanCard[]; label: (count: number) => string };

/**
 * Used by the kanban module's board when a project opens: the mascot's speech
 * bubble summing up what changed since the last visit, with links to the cards.
 */
export function MascotGreeting({ digest, onOpenCard, onTellMore, onDismiss }: MascotGreetingProps) {
  const { t, i18n } = useTranslation();

  const allSections: Section[] = [
    { key: 'finished', cards: digest.finished, label: (count) => t('mascot.greeting.finished', { count, defaultValue: '{{count}} finished by the agent' }) },
    { key: 'attention', cards: digest.needsAttention, label: (count) => t('mascot.greeting.attention', { count, defaultValue: '{{count}} need you to step in' }) },
    { key: 'running', cards: digest.running, label: (count) => t('mascot.greeting.running', { count, defaultValue: '{{count}} in progress' }) },
    { key: 'toTest', cards: digest.toTest, label: (count) => t('mascot.greeting.toTest', { count, defaultValue: '{{count}} waiting for you to test' }) },
    { key: 'created', cards: digest.created, label: (count) => t('mascot.greeting.created', { count, defaultValue: '{{count}} new' }) },
  ];
  const sections = allSections.filter((section) => section.cards.length > 0);

  return (
    <div
      role="dialog"
      aria-label={t('mascot.greeting.title', { defaultValue: 'Summary from the mascot' })}
      className="absolute bottom-28 right-4 z-30 w-[min(24rem,calc(100%-2rem))] rounded-2xl border border-primary/30 bg-card p-4 text-sm leading-relaxed text-card-foreground shadow-xl"
    >
      <p className="font-medium">
        {digest.since
          ? t('mascot.greeting.since', { time: formatRelativeTime(digest.since, i18n.language), defaultValue: 'Welcome back! Last visit {{time}}.' })
          : t('mascot.greeting.first', { defaultValue: 'Hi! Here is where the board stands.' })}
      </p>

      {isDigestEmpty(digest) ? (
        <p className="mt-2 text-muted-foreground">{t('mascot.greeting.quiet', { defaultValue: 'Nothing new: the board is quiet.' })}</p>
      ) : (
        <ul className="mt-3 max-h-[min(24rem,50vh)] space-y-3 overflow-y-auto pr-1">
          {sections.map((section) => (
            <li key={section.key}>
              <div className="text-sm font-semibold text-foreground">{section.label(section.cards.length)}</div>
              <div className="mt-1 flex flex-col items-start gap-0.5 border-l-2 border-primary/30 pl-2">
                {section.cards.slice(0, MAX_LINKED_CARDS).map((card) => (
                  <button
                    key={card.id}
                    type="button"
                    onClick={() => onOpenCard(card.id)}
                    className="line-clamp-2 max-w-full break-words text-left text-primary hover:underline"
                  >
                    {card.title}
                  </button>
                ))}
                {section.cards.length > MAX_LINKED_CARDS && (
                  <span className="text-sm text-muted-foreground">+{section.cards.length - MAX_LINKED_CARDS}</span>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-3 flex justify-end gap-2">
        <button type="button" onClick={onDismiss} className="rounded-md border border-input px-3 py-1.5 text-sm hover:bg-accent">
          {t('mascot.greeting.ok', { defaultValue: 'OK' })}
        </button>
        <button type="button" onClick={onTellMore} className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:bg-primary/90">
          {t('mascot.greeting.tellMore', { defaultValue: 'Tell me more' })}
        </button>
      </div>
      {/* The bubble's tail, pointing down toward the dock. */}
      <span className="absolute -bottom-1.5 right-10 h-3 w-3 rotate-45 border-b border-r border-primary/30 bg-card" />
    </div>
  );
}
