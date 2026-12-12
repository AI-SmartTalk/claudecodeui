import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Loader2, PackageCheck, X } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import type { KanbanRelease } from '@/shared/types';

type KanbanReleasesDialogProps = {
  projectId: string;
  /** Cards currently in "done", the ones a new delivery would close. */
  doneCount: number;
  /** Closes the done cards into a delivery named `name` (null = dated default); resolves to its card count. */
  closeRelease: (name: string | null) => Promise<number>;
  onOpenCard: (cardId: string) => void;
  onClose: () => void;
};

/**
 * Rendered by KanbanPanel: closes the "done" column into a delivery, and lists
 * past deliveries with the cards each one shipped, so a delivery can be
 * reviewed (and announced) as one batch.
 */
export default function KanbanReleasesDialog({ projectId, doneCount, closeRelease, onOpenCard, onClose }: KanbanReleasesDialogProps) {
  const { t, i18n } = useTranslation();
  // Past deliveries, newest first; null until the first load lands.
  const [releases, setReleases] = useState<KanbanRelease[] | null>(null);
  // The name typed for the next delivery; empty = dated default chosen by the server.
  const [name, setName] = useState('');
  // Which past delivery is unfolded to show its cards (the newest by default).
  const [openReleaseId, setOpenReleaseId] = useState<string | null>(null);
  // Closing in flight, and the last failure (load or close).
  const [isClosing, setIsClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const body = await readApiJson<{ data: KanbanRelease[] }>(await api.kanban.releases(projectId));
      setReleases(body.data);
      setOpenReleaseId((current) => current ?? body.data[0]?.id ?? null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
      setReleases([]);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleClose = async () => {
    setIsClosing(true);
    setError(null);
    try {
      await closeRelease(name.trim() || null);
      setName('');
      setOpenReleaseId(null);
      await load();
    } catch (closeError) {
      setError(closeError instanceof Error ? closeError.message : String(closeError));
    } finally {
      setIsClosing(false);
    }
  };

  const formatDate = (iso: string) => new Date(iso).toLocaleDateString(i18n.language, { day: 'numeric', month: 'long', year: 'numeric' });

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="flex max-h-[92dvh] w-[calc(100vw-1rem)] max-w-2xl flex-col overflow-hidden p-0">
        <DialogTitle>{t('kanban.releases.title', { defaultValue: 'Deliveries' })}</DialogTitle>
        <div className="flex items-center gap-3 border-b border-border/60 px-5 py-4">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
            <PackageCheck className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="font-semibold">{t('kanban.releases.title', { defaultValue: 'Deliveries' })}</div>
            <div className="text-xs text-muted-foreground">
              {t('kanban.releases.subtitle', { defaultValue: 'Close the "Done" column into a delivery: its cards leave the board and stay listed here.' })}
            </div>
          </div>
          <button type="button" onClick={onClose} className="rounded p-1 text-muted-foreground hover:bg-accent" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="space-y-2 rounded-lg border border-border/60 bg-muted/30 p-3">
            <div className="text-sm font-medium">
              {t('kanban.releases.closeTitle', { count: doneCount, defaultValue: 'New delivery — {{count}} card(s) in "Done"' })}
            </div>
            <div className="flex flex-wrap gap-2">
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('kanban.releases.namePlaceholder', { defaultValue: 'Name (defaults to today\'s date)' })}
                className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-sm"
                disabled={doneCount === 0}
              />
              <Button type="button" size="sm" onClick={() => void handleClose()} disabled={doneCount === 0 || isClosing}>
                {isClosing ? <Loader2 className="animate-spin" /> : <PackageCheck />}
                {t('kanban.releases.close', { defaultValue: 'Close the delivery' })}
              </Button>
            </div>
          </div>

          {error && <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}

          {releases === null ? (
            <div className="flex justify-center py-6 text-muted-foreground"><Loader2 className="animate-spin" /></div>
          ) : releases.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              {t('kanban.releases.empty', { defaultValue: 'No delivery closed yet.' })}
            </p>
          ) : (
            <ul className="space-y-2">
              {releases.map((release) => {
                const isOpen = openReleaseId === release.id;
                return (
                  <li key={release.id} className="rounded-lg border border-border/60">
                    <button
                      type="button"
                      onClick={() => setOpenReleaseId(isOpen ? null : release.id)}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent/50"
                    >
                      <ChevronRight className={`h-4 w-4 shrink-0 transition-transform ${isOpen ? 'rotate-90' : ''}`} />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">{release.name}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {t('kanban.releases.cardCount', { count: release.cardCount, defaultValue: '{{count}} card(s)' })} · {formatDate(release.createdAt)}
                      </span>
                    </button>
                    {isOpen && (
                      <ul className="divide-y divide-border/40 border-t border-border/60">
                        {release.cards.map((card) => (
                          <li key={card.id}>
                            <button
                              type="button"
                              onClick={() => onOpenCard(card.id)}
                              className="block w-full px-4 py-2 text-left hover:bg-accent/40"
                            >
                              <div className="flex items-center gap-2 text-sm">
                                {card.external?.key && <span className="shrink-0 font-mono text-xs text-muted-foreground">{card.external.key}</span>}
                                <span className="min-w-0 truncate">{card.title}</span>
                              </div>
                              {card.latestAgentReply && (
                                <div className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{card.latestAgentReply}</div>
                              )}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
