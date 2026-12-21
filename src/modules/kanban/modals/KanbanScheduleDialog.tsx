import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CalendarClock, Loader2, Moon, X } from 'lucide-react';

import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import type { KanbanCard } from '@/shared/types';
import { formatKanbanSchedule } from '@/shared/utils';

export type KanbanScheduleColumn = 'todo' | 'in_progress';

type KanbanScheduleDialogProps = {
  card: KanbanCard;
  /** Saves the schedule (ISO instant) or clears it (null); rejects with the server's message. */
  onSchedule: (scheduledAt: string | null, column: KanbanScheduleColumn) => Promise<void>;
  onClose: () => void;
};

/** The next time the local clock shows `hour`:00 (tonight at midnight, tonight at 2…). */
function nextLocalTime(hour: number, now = new Date()): Date {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next;
}

/** A date as `<input type="datetime-local">` expects it: local time, no zone, minute precision. */
function toLocalInputValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Rendered by KanbanPanel (card menu « Planifier… ») and KanbanCardDialog:
 * picks when the card goes to « À faire » on its own — a date and time, or the
 * « Ce soir minuit » / « Cette nuit 2 h » shortcuts for when the quota is free —
 * and cancels an existing schedule.
 */
export default function KanbanScheduleDialog({ card, onSchedule, onClose }: KanbanScheduleDialogProps) {
  const { t, i18n } = useTranslation();
  // The picked local date-time; starts on the current schedule, else tonight at 2.
  const [value, setValue] = useState(() => toLocalInputValue(card.scheduledAt ? new Date(card.scheduledAt) : nextLocalTime(2)));
  const [target, setTarget] = useState<KanbanScheduleColumn>(card.scheduledColumn ?? 'todo');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const picked = value ? new Date(value) : null;
  const pickedIsValid = Boolean(picked && !Number.isNaN(picked.getTime()) && picked.getTime() > Date.now() - 60_000);

  const save = async (scheduledAt: string | null) => {
    setIsSaving(true);
    setError(null);
    try {
      await onSchedule(scheduledAt, target);
      onClose();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setIsSaving(false);
    }
  };

  const shortcuts = [
    { key: 'midnight', label: t('kanban.schedule.midnight', { defaultValue: 'Tonight, midnight' }), date: nextLocalTime(0) },
    { key: 'night', label: t('kanban.schedule.night', { defaultValue: 'Tonight, 2 AM' }), date: nextLocalTime(2) },
  ];

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="w-[calc(100vw-1rem)] max-w-md p-0" data-testid="kanban-schedule-dialog">
        <DialogTitle>{t('kanban.schedule.title', { defaultValue: 'Schedule' })}</DialogTitle>
        <div className="flex items-center gap-3 border-b border-border/60 px-5 py-4">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-sky-500/10 text-sky-600 dark:text-sky-400">
            <CalendarClock className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="font-semibold">{t('kanban.schedule.title', { defaultValue: 'Schedule' })}</div>
            <div className="truncate text-xs text-muted-foreground">{card.title}</div>
          </div>
          <button type="button" onClick={onClose} className="rounded p-1 text-muted-foreground hover:bg-accent" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4">
          <div role="radiogroup" aria-label={t('kanban.schedule.targetLabel', { defaultValue: 'Destination' })} className="grid grid-cols-2 gap-2" data-testid="kanban-schedule-target">
            {(['todo', 'in_progress'] as const).map((column) => (
              <button
                key={column}
                type="button"
                role="radio"
                aria-checked={target === column}
                onClick={() => setTarget(column)}
                className={`rounded-lg border px-3 py-2 text-left text-sm transition-colors ${target === column ? 'border-primary bg-primary/10 font-medium' : 'border-border/70 hover:border-primary/50'}`}
              >
                {column === 'todo'
                  ? t('kanban.schedule.targetTodo', { defaultValue: 'To do (queue)' })
                  : t('kanban.schedule.targetInProgress', { defaultValue: 'In progress (starts at once)' })}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {target === 'todo'
              ? t('kanban.schedule.hint', { defaultValue: 'At that time the card goes to "To do" and its agent starts — handy when the quota is free at night.' })
              : t('kanban.schedule.hintInProgress', { defaultValue: 'At that time the card goes to "In progress" and its agent starts right away, in parallel with the others.' })}
          </p>

          <div className="grid grid-cols-2 gap-2">
            {shortcuts.map((shortcut) => (
              <button
                key={shortcut.key}
                type="button"
                disabled={isSaving}
                onClick={() => void save(shortcut.date.toISOString())}
                className="flex flex-col items-start gap-0.5 rounded-lg border border-border/70 px-3 py-2 text-left text-sm transition-colors hover:border-primary/50 hover:bg-primary/5"
              >
                <span className="inline-flex items-center gap-1.5 font-medium"><Moon className="h-3.5 w-3.5" /> {shortcut.label}</span>
                <span className="text-[11px] text-muted-foreground">🕑 {formatKanbanSchedule(shortcut.date.toISOString(), i18n.language)}</span>
              </button>
            ))}
          </div>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">{t('kanban.schedule.custom', { defaultValue: 'Date and time' })}</span>
            <input
              type="datetime-local"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
            />
          </label>

          {error && <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}

          <div className="flex flex-wrap items-center gap-2">
            {card.scheduledAt && (
              <Button type="button" variant="outline" size="sm" disabled={isSaving} onClick={() => void save(null)}>
                {t('kanban.schedule.cancel', { defaultValue: 'Cancel the schedule' })}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              className="ml-auto"
              disabled={!pickedIsValid || isSaving}
              onClick={() => picked && void save(picked.toISOString())}
            >
              {isSaving ? <Loader2 className="animate-spin" /> : <CalendarClock />}
              {t('kanban.schedule.save', { defaultValue: 'Schedule' })}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
