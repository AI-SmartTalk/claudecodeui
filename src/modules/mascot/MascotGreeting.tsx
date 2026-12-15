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
const MAX_LINKED_CARDS = 5;

type Section = { key: string; dot: string; cards: KanbanCard[]; label: (count: number) => string };

/**
 * Used by the kanban module's board when a project opens: the mascot's speech
 * bubble summing up what changed since the last visit, with links to the cards.
 */
export function MascotGreeting({ digest, onOpenCard, onTellMore, onDismiss }: MascotGreetingProps) {
  const { t, i18n } = useTranslation();

  const allSections: Section[] = [
    { key: 'finished', dot: 'bg-green-500', cards: digest.finished, label: (count) => t('mascot.greeting.finished', { count, defaultValue: '{{count}} finished by the agent' }) },
    { key: 'attention', dot: 'bg-red-500', cards: digest.needsAttention, label: (count) => t('mascot.greeting.attention', { count, defaultValue: '{{count}} need you to step in' }) },
    { key: 'running', dot: 'bg-blue-500', cards: digest.running, label: (count) => t('mascot.greeting.running', { count, defaultValue: '{{count}} in progress' }) },
    { key: 'toTest', dot: 'bg-amber-500', cards: digest.toTest, label: (count) => t('mascot.greeting.toTest', { count, defaultValue: '{{count}} waiting for you to test' }) },
    { key: 'created', dot: 'bg-violet-500', cards: digest.created, label: (count) => t('mascot.greeting.created', { count, defaultValue: '{{count}} new' }) },
  ];
  const sections = allSections.filter((section) => section.cards.length > 0);

  return (
    <div
      role="dialog"
      aria-label={t('mascot.greeting.title', { defaultValue: 'Summary from the mascot' })}
      className="fixed bottom-32 right-4 z-[70] w-[min(26rem,calc(100vw-2rem))] rounded-2xl border-2 border-primary/40 bg-card p-5 text-base leading-relaxed text-card-foreground shadow-xl"
    >
      <p className="text-lg font-semibold">
        {digest.since
          ? t('mascot.greeting.since', { time: formatRelativeTime(digest.since, i18n.language), defaultValue: 'Welcome back! Last visit {{time}}.' })
          : t('mascot.greeting.first', { defaultValue: 'Hi! Here is where the board stands.' })}
      </p>

      {isDigestEmpty(digest) ? (
        <p className="mt-2 text-muted-foreground">{t('mascot.greeting.quiet', { defaultValue: 'Nothing new: the board is quiet.' })}</p>
      ) : (
        <ul className="mt-4 max-h-[min(28rem,55vh)] space-y-4 overflow-y-auto pr-1">
          {sections.map((section) => (
            <li key={section.key}>
              <div className="flex items-center gap-2 text-base font-semibold text-foreground">
                <span aria-hidden className={`h-2.5 w-2.5 shrink-0 rounded-full ${section.dot}`} />
                {section.label(section.cards.length)}
              </div>
              <div className="mt-1 flex flex-col items-start gap-0.5 border-l-2 border-primary/30 pl-2">
                {section.cards.slice(0, MAX_LINKED_CARDS).map((card) => (
                  <button
                    key={card.id}
                    type="button"
                    onClick={() => onOpenCard(card.id)}
                    className="line-clamp-3 max-w-full break-words py-0.5 text-left text-base text-foreground underline-offset-2 hover:underline"
                  >
                    {card.title}
                  </button>
                ))}
                {section.cards.length > MAX_LINKED_CARDS && (
                  <span className="text-base text-muted-foreground">+{section.cards.length - MAX_LINKED_CARDS}</span>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-3 flex justify-end gap-2">
        <button type="button" onClick={onDismiss} className="rounded-md border border-input px-4 py-2 text-base hover:bg-accent">
          {t('mascot.greeting.ok', { defaultValue: 'OK' })}
        </button>
        <button type="button" onClick={onTellMore} className="rounded-md bg-primary px-4 py-2 text-base text-primary-foreground hover:bg-primary/90">
          {t('mascot.greeting.tellMore', { defaultValue: 'Tell me more' })}
        </button>
      </div>
      {/* The bubble's tail, pointing down toward the dock. */}
      <span className="absolute -bottom-1.5 right-10 h-3 w-3 rotate-45 border-b-2 border-r-2 border-primary/40 bg-card" />
    </div>
  );
}
