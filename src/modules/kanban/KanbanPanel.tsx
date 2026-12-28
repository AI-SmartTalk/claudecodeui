import { useCallback, useMemo, useState } from 'react';
import type { DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, Bot, CheckCircle2, CheckSquare, Loader2, PackageCheck, PauseCircle, Play, PlugZap, Plus, RefreshCw, Sparkles, X } from 'lucide-react';

import { ActionMenu, Button } from '@/shared/ui';
import { KANBAN_COLUMN_LABELS, KANBAN_COLUMN_ORDER, KANBAN_PROVIDER_LABELS } from '@/shared/constants';
import type { KanbanCard, KanbanColumnKey, LLMProvider, Project } from '@/shared/types';
import { formatRelativeTime } from '@/shared/utils';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import { MascotGreeting, useMascotGreeting } from '@/modules/mascot';
import { ProjectPractice } from '@/modules/kanban/ProjectPractice';
import KanbanAgentActivity from '@/modules/kanban/KanbanAgentActivity';
import KanbanCardTile, { KANBAN_CARD_DRAG_TYPE } from '@/modules/kanban/KanbanCardTile';
import KanbanCardDialog from '@/modules/kanban/modals/KanbanCardDialog';
import KanbanScheduleDialog from '@/modules/kanban/modals/KanbanScheduleDialog';
import KanbanConnectorDialog from '@/modules/kanban/modals/KanbanConnectorDialog';
import KanbanPlanDialog from '@/modules/kanban/modals/KanbanPlanDialog';
import KanbanReleasesDialog from '@/modules/kanban/modals/KanbanReleasesDialog';
import type { KanbanBoardState } from '@/modules/kanban/hooks/useKanbanBoard';
import { useKanbanConnector } from '@/modules/kanban/hooks/useKanbanConnector';
import { useKanbanPlans } from '@/modules/kanban/hooks/useKanbanPlans';

type KanbanPanelProps = {
  selectedProject: Project;
  isVisible: boolean;
  /** The project's board, loaded by the workspace so the mascot's mood follows the same data. */
  board: KanbanBoardState;
  /** Opens the mascot's conversation, optionally with a question already typed. */
  onAskMascot: (prompt?: string) => void;
  /** Opens a linked conversation in the chat tab. */
  onOpenSession: (sessionId: string) => void;
};

/** Which card the dialog shows: an existing one, or a new one to create in a column. */
type DialogTarget = { cardId: string } | { newInColumn: KanbanColumnKey } | null;

/** Colour of each column's dot and drop highlight, so columns read apart at a glance. */
const COLUMN_DOTS: Record<KanbanColumnKey, string> = {
  backlog: 'bg-slate-400',
  todo: 'bg-sky-500',
  in_progress: 'bg-amber-500',
  ai_test: 'bg-cyan-500',
  review: 'bg-violet-500',
  done: 'bg-emerald-500',
};

/** One-line explanation under each empty column. */
const EMPTY_HINTS: Record<KanbanColumnKey, string> = {
  backlog: 'Ideas and tickets not planned yet.',
  todo: 'What the agent should pick up next.',
  in_progress: 'Cards the agent is working on.',
  ai_test: 'The agent is checking its own work — not ready for you yet.',
  review: 'Your turn to test.',
  done: 'Tested and validated.',
};

/**
 * Used by the project-workspace module as the Kanban tab: the project's board,
 * where cards are created, moved between columns and handed to an agent, and
 * where the project's external tracker is linked. The board polls while
 * visible because agents (and the tracker sync) move cards on their own.
 */
export function KanbanPanel({ selectedProject, isVisible, board, onAskMascot, onOpenSession }: KanbanPanelProps) {
  const { t, i18n } = useTranslation();
  const projectId = selectedProject.projectId;
  const {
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
  } = board;
  const { showMascot } = useUiPreferences();
  const { digest, dismiss: dismissGreeting } = useMascotGreeting(projectId, cards, isLoading, showMascot && isVisible);
  const { connector, isSyncing, syncMessage, setSyncMessage, refresh: refreshConnector, sync } = useKanbanConnector(projectId, () => void refresh());
  // The card dialog's target; null when no dialog is open.
  const [dialogTarget, setDialogTarget] = useState<DialogTarget>(null);
  // Whether the external-source settings are open.
  const [isConnectorOpen, setIsConnectorOpen] = useState(false);
  // Whether the deliveries dialog (close "done", past deliveries) is open.
  const [isReleasesOpen, setIsReleasesOpen] = useState(false);
  // Whether the "prepare with the agent" request is open.
  const [isPlanOpen, setIsPlanOpen] = useState(false);
  const { plans, refresh: refreshPlans, dismiss: dismissPlan } = useKanbanPlans(projectId, isVisible);
  // The column a card is being dragged over, to highlight the drop target.
  const [dragOverColumn, setDragOverColumn] = useState<KanbanColumnKey | null>(null);
  // Multi-select mode: cards are ticked instead of opened, then moved together.
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // Feedback after queueing a column or syncing (counts, or why it failed).
  const [notice, setNotice] = useState<string | null>(null);
  // The card whose « Planifier… » dialog is open; read from `cards` so a poll keeps it fresh.
  const [scheduleCardId, setScheduleCardId] = useState<string | null>(null);
  const scheduleTarget = scheduleCardId ? cards.find((card) => card.id === scheduleCardId) ?? null : null;

  const cardsByColumn = useMemo(() => {
    const grouped = new Map<KanbanColumnKey, KanbanCard[]>(KANBAN_COLUMN_ORDER.map((key) => [key, []]));
    for (const card of cards) {
      grouped.get(card.column)?.push(card);
    }
    for (const list of grouped.values()) {
      list.sort((left, right) => left.position - right.position);
    }
    return grouped;
  }, [cards]);

  const columnLabel = (key: KanbanColumnKey) => t(`kanban.columns.${key}`, { defaultValue: KANBAN_COLUMN_LABELS[key] });
  const runningCount = cards.filter((card) => card.agentStatus === 'running').length;
  const queuedCount = cards.filter((card) => card.agentStatus === 'queued').length;
  const blockedCount = cards.filter((card) => card.agentStatus === 'blocked').length;
  const doneCount = cardsByColumn.get('done')?.length ?? 0;
  const reviewCount = cardsByColumn.get('review')?.length ?? 0;
  const todoCount = cardsByColumn.get('todo')?.length ?? 0;

  const handleDrop = (event: DragEvent<HTMLElement>, column: KanbanColumnKey) => {
    event.preventDefault();
    setDragOverColumn(null);
    const cardId = event.dataTransfer.getData(KANBAN_CARD_DRAG_TYPE);
    const card = cards.find((candidate) => candidate.id === cardId);
    if (card && card.column !== column) {
      void moveCard(cardId, column);
    }
  };

  const exitSelection = () => {
    setSelectionMode(false);
    setSelectedIds(new Set());
  };

  const toggleSelected = (cardId: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (!next.delete(cardId)) {
        next.add(cardId);
      }
      return next;
    });
  };

  /** Ticks every card of a column, or clears them when they are all ticked already. */
  const toggleColumnSelected = (column: KanbanColumnKey) => {
    const ids = (cardsByColumn.get(column) ?? []).map((card) => card.id);
    setSelectedIds((current) => {
      const next = new Set(current);
      const allSelected = ids.length > 0 && ids.every((id) => next.has(id));
      ids.forEach((id) => (allSelected ? next.delete(id) : next.add(id)));
      return next;
    });
  };

  const handleMoveSelected = async (column: KanbanColumnKey) => {
    // Keep board order, so the cards keep their relative order in the target column.
    const ids = cards
      .filter((card) => selectedIds.has(card.id) && card.column !== column)
      .sort((left, right) => left.position - right.position)
      .map((card) => card.id);
    exitSelection();
    await moveCards(ids, column);
  };

  const handleQueueTodo = async () => {
    try {
      const queued = await queueColumn('todo');
      setNotice(queued > 0
        ? t('kanban.queuedCount', { count: queued, defaultValue: '{{count}} card(s) queued: the agent works through them one at a time.' })
        : t('kanban.nothingToQueue', { defaultValue: 'No card waiting in "To do".' }));
    } catch (queueError) {
      setNotice(queueError instanceof Error ? queueError.message : String(queueError));
    }
  };

  const handleSync = async () => {
    setNotice(null);
    const result = await sync();
    if (result) {
      setNotice(t('kanban.connector.syncResult', {
        defaultValue: '{{total}} tickets · {{created}} new · {{updated}} updated',
        total: result.total,
        created: result.created,
        updated: result.updated,
      }));
    }
  };

  const handleOpenSession = useCallback((sessionId: string) => {
    setDialogTarget(null);
    onOpenSession(sessionId);
  }, [onOpenSession]);

  const sourceLabel = connector
    ? `Jira${typeof connector.config.projectKey === 'string' && connector.config.projectKey ? ` · ${connector.config.projectKey}` : ''}`
    : t('kanban.connector.link', { defaultValue: 'Link a source' });

  return (
    <div className="relative flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2">
        <div className="mr-auto min-w-0">
          <div className="text-sm font-semibold">{t('kanban.title', { defaultValue: 'Board' })}</div>
          <div className="truncate text-xs text-muted-foreground">
            {[
              runningCount > 0 && t('kanban.summary.running', { count: runningCount, defaultValue: '{{count}} in progress' }),
              queuedCount > 0 && t('kanban.summary.queued', { count: queuedCount, defaultValue: '{{count}} queued' }),
              blockedCount > 0 && t('kanban.summary.blocked', { count: blockedCount, defaultValue: '{{count}} to resume' }),
              reviewCount > 0 && t('kanban.summary.review', { count: reviewCount, defaultValue: '{{count}} to test' }),
            ].filter(Boolean).join(' · ') || t('kanban.summary.idle', { defaultValue: '{{count}} cards', count: cards.length })}
          </div>
        </div>

        <button
          type="button"
          onClick={() => setIsConnectorOpen(true)}
          className="inline-flex h-9 items-center gap-2 rounded-md border border-input px-3 text-sm hover:bg-accent"
          title={connector?.lastSyncError ?? undefined}
        >
          <PlugZap className="h-4 w-4 text-blue-600 dark:text-blue-400" />
          <span>{sourceLabel}</span>
          {connector && (
            <span className={`h-2 w-2 rounded-full ${connector.lastSyncError ? 'bg-destructive' : connector.enabled ? 'bg-emerald-500' : 'bg-slate-400'}`} />
          )}
          {connector?.lastSyncAt && !connector.lastSyncError && (
            <span className="hidden text-xs text-muted-foreground md:inline">{formatRelativeTime(connector.lastSyncAt, i18n.language)}</span>
          )}
        </button>
        {connector && (
          <Button type="button" variant="outline" size="sm" onClick={() => void handleSync()} disabled={isSyncing} aria-label={t('kanban.connector.syncNow', { defaultValue: 'Sync now' })}>
            <RefreshCw className={isSyncing ? 'animate-spin' : ''} />
            <span className="hidden sm:inline">{t('kanban.connector.syncNow', { defaultValue: 'Sync now' })}</span>
          </Button>
        )}
        <Button type="button" variant="outline" size="sm" onClick={() => setIsPlanOpen(true)}>
          <Sparkles className="text-violet-500" /> <span className="hidden sm:inline">{t('kanban.plan.button', { defaultValue: 'Prepare with the agent' })}</span>
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => setIsReleasesOpen(true)}>
          <PackageCheck className="text-emerald-600 dark:text-emerald-400" />
          <span className="hidden sm:inline">{t('kanban.releases.button', { defaultValue: 'Deliveries' })}</span>
          {releaseCount > 0 && <span className="rounded-full bg-muted px-1.5 text-[11px] text-muted-foreground">{releaseCount}</span>}
        </Button>
        {!settings.autopilot && (
          <Button type="button" variant="outline" size="sm" onClick={() => void handleQueueTodo()} disabled={todoCount === 0}>
            <Play /> <span className="hidden sm:inline">{t('kanban.runTodo', { defaultValue: 'Run "To do"' })}</span>
          </Button>
        )}
        <button
          type="button"
          role="switch"
          aria-checked={settings.autopilot}
          onClick={() => void setAutopilot(!settings.autopilot)}
          title={t('kanban.autopilot.hint', { defaultValue: 'The agent works through "To do" on its own, one card per conversation, and moves each finished card to "Done".' })}
          className={`inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm transition-colors ${
            settings.autopilot ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'border-input hover:bg-accent'
          }`}
        >
          <Bot className="h-4 w-4" />
          <span className="hidden sm:inline">{t('kanban.autopilot.label', { defaultValue: 'Autopilot' })}</span>
          <span className={`relative h-4 w-7 rounded-full transition-colors ${settings.autopilot ? 'bg-emerald-500' : 'bg-muted-foreground/30'}`}>
            <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all ${settings.autopilot ? 'left-3.5' : 'left-0.5'}`} />
          </span>
        </button>
        <select
          value={settings.defaultProvider ?? 'claude'}
          onChange={(event) => void setDefaultProvider(event.target.value as LLMProvider)}
          aria-label={t('kanban.defaultAgent.label', { defaultValue: 'Default agent for new cards' })}
          title={t('kanban.defaultAgent.hint', { defaultValue: 'Agent given to new cards (you can still change it per card).' })}
          className="h-9 rounded-md border border-input bg-background px-2 text-sm"
        >
          {(Object.keys(KANBAN_PROVIDER_LABELS) as LLMProvider[]).map((key) => (
            <option key={key} value={key}>{KANBAN_PROVIDER_LABELS[key]}</option>
          ))}
        </select>
        <ProjectPractice key={projectId} projectId={projectId} cards={cards} openCard={cardId => setDialogTarget({ cardId })} move={moveCard} />
        <Button type="button" variant={selectionMode ? 'default' : 'outline'} size="sm" onClick={() => (selectionMode ? exitSelection() : setSelectionMode(true))} aria-pressed={selectionMode}>
          <CheckSquare /> <span className="hidden sm:inline">{selectionMode ? t('kanban.select.finish', { defaultValue: 'Done' }) : t('kanban.select.start', { defaultValue: 'Select' })}</span>
        </Button>
        <Button type="button" size="sm" onClick={() => setDialogTarget({ newInColumn: 'todo' })}>
          <Plus /> <span className="hidden sm:inline">{t('kanban.newCard', { defaultValue: 'New card' })}</span>
        </Button>
      </div>

      {(notice || syncMessage || error) && (
        <div className="flex items-center gap-2 border-b border-border/40 bg-muted/40 px-3 py-1.5 text-xs">
          <span className={`min-w-0 flex-1 ${error || syncMessage ? 'text-destructive' : 'text-muted-foreground'}`}>
            {error ?? syncMessage ?? notice}
          </span>
          <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => { setNotice(null); setSyncMessage(null); }}>
            ✕
          </button>
        </div>
      )}

      {settings.pausedUntil && (
        <div className="flex flex-wrap items-center gap-2 border-b border-orange-500/30 bg-orange-500/10 px-3 py-2 text-sm">
          <PauseCircle className="h-4 w-4 shrink-0 text-orange-500" />
          <span className="min-w-0 flex-1">
            {t('kanban.paused.message', {
              defaultValue: 'Paused: the provider\'s usage limit is reached. The agent resumes on its own at {{time}}.',
              time: new Date(settings.pausedUntil).toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' }),
            })}
            {settings.pauseReason && <span className="ml-1 text-xs text-muted-foreground">({settings.pauseReason})</span>}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={() => void resumeBoard()}>
            <Play /> {t('kanban.paused.resume', { defaultValue: 'Resume now' })}
          </Button>
        </div>
      )}

      {plans.length > 0 && (
        <div className="space-y-2 border-b border-border/40 px-3 py-2">
          {plans.map((plan) => (plan.running ? (
            <KanbanAgentActivity
              key={plan.sessionId}
              source={{ sessionId: plan.sessionId }}
              onOpenSession={onOpenSession}
              title={t('kanban.plan.running', { defaultValue: 'Preparing cards: {{prompt}}', prompt: plan.prompt.length > 80 ? `${plan.prompt.slice(0, 80)}…` : plan.prompt })}
            />
          ) : (
            <div key={plan.sessionId} className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-3 py-2 text-sm">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
              <span className="min-w-0 flex-1 truncate">
                {t('kanban.plan.finished', { defaultValue: 'Preparation finished — new cards are in the backlog.' })}
                <span className="ml-1 text-muted-foreground">{plan.prompt}</span>
              </span>
              <button type="button" className="shrink-0 text-xs text-primary hover:underline" onClick={() => onOpenSession(plan.sessionId)}>
                {t('kanban.plan.openConversation', { defaultValue: 'Open the conversation' })}
              </button>
              <button type="button" className="shrink-0 text-muted-foreground hover:text-foreground" onClick={() => dismissPlan(plan.sessionId)} aria-label="Dismiss">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )))}
        </div>
      )}

      {isLoading ? (
        <div className="flex flex-1 items-center justify-center text-muted-foreground"><Loader2 className="animate-spin" /></div>
      ) : (
        <div className="flex min-h-0 flex-1 snap-x snap-mandatory gap-3 overflow-x-auto p-3 sm:snap-none">
          {KANBAN_COLUMN_ORDER.map((column) => {
            const columnCards = cardsByColumn.get(column) ?? [];
            const isDropTarget = dragOverColumn === column;
            return (
              <section
                key={column}
                aria-label={columnLabel(column)}
                onDragOver={(event) => {
                  if (event.dataTransfer.types.includes(KANBAN_CARD_DRAG_TYPE)) {
                    event.preventDefault();
                    setDragOverColumn(column);
                  }
                }}
                onDragLeave={() => setDragOverColumn((current) => (current === column ? null : current))}
                onDrop={(event) => handleDrop(event, column)}
                className={`flex w-[85vw] max-w-80 shrink-0 snap-center flex-col overflow-hidden rounded-xl border transition-colors sm:w-72 ${
                  isDropTarget ? 'border-primary/60 bg-primary/5' : 'border-border/50 bg-muted/30'
                }`}
              >
                <header className="flex items-center gap-2 px-3 pb-2 pt-3">
                  <span className={`h-2 w-2 rounded-full ${COLUMN_DOTS[column]}`} />
                  <span className="text-xs font-semibold uppercase tracking-wide">{columnLabel(column)}</span>
                  <span className="rounded-full bg-background px-1.5 text-[11px] font-medium text-muted-foreground">{columnCards.length}</span>
                  {selectionMode && columnCards.length > 0 && (
                    <button
                      type="button"
                      onClick={() => toggleColumnSelected(column)}
                      className="rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10"
                    >
                      {columnCards.every((card) => selectedIds.has(card.id))
                        ? t('kanban.select.clearColumn', { defaultValue: 'Clear' })
                        : t('kanban.select.column', { defaultValue: 'Select all' })}
                    </button>
                  )}
                  {column === 'todo' && settings.autopilot && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400" title={t('kanban.autopilot.hint', { defaultValue: 'The agent works through "To do" on its own, one card per conversation, and moves each finished card to "Done".' })}>
                      <Bot className="h-3 w-3" />
                    </span>
                  )}
                  {column === 'done' && columnCards.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setIsReleasesOpen(true)}
                      className="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                    >
                      <PackageCheck className="h-3 w-3" /> {t('kanban.releases.closeShort', { defaultValue: 'Deliver' })}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setDialogTarget({ newInColumn: column })}
                    className={`${column === 'done' && columnCards.length > 0 ? '' : 'ml-auto '}rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground`}
                    aria-label={t('kanban.newCard', { defaultValue: 'New card' })}
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </header>
                <div className="flex min-h-24 min-w-0 flex-1 flex-col gap-2 overflow-y-auto overflow-x-hidden px-2 pb-2">
                  {columnCards.map((card) => (
                    <KanbanCardTile
                      key={card.id}
                      card={card}
                      mergeState={mergeStates[card.id] ?? null}
                      onOpen={() => setDialogTarget({ cardId: card.id })}
                      onMove={(target) => void moveCard(card.id, target)}
                      onSchedule={() => setScheduleCardId(card.id)}
                      selectionMode={selectionMode}
                      selected={selectedIds.has(card.id)}
                      onToggleSelect={() => toggleSelected(card.id)}
                    />
                  ))}
                  {columnCards.length === 0 && (
                    <button
                      type="button"
                      onClick={() => setDialogTarget({ newInColumn: column })}
                      className={`flex flex-1 flex-col items-center justify-center gap-1 rounded-lg border border-dashed px-3 py-6 text-center text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground ${
                        isDropTarget ? 'border-primary/60' : 'border-border'
                      }`}
                    >
                      <span>{t(`kanban.empty.${column}`, { defaultValue: EMPTY_HINTS[column] })}</span>
                      <span className="inline-flex items-center gap-1 font-medium"><Plus className="h-3 w-3" />{t('kanban.add', { defaultValue: 'Add' })}</span>
                    </button>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {selectionMode && (
        <div className="flex items-center gap-2 border-t border-border/60 bg-background px-3 py-2" data-testid="kanban-selection-bar">
          <span className="mr-auto text-sm font-medium">
            {t('kanban.select.count', { count: selectedIds.size, defaultValue: '{{count}} selected' })}
          </span>
          <ActionMenu
            label={t('kanban.moveTo', { defaultValue: 'Move to' })}
            icon={ArrowRight}
            variant="default"
            portal
            disabled={selectedIds.size === 0}
            items={KANBAN_COLUMN_ORDER.map((key) => ({
              key,
              label: columnLabel(key),
              icon: ArrowRight,
              onSelect: () => void handleMoveSelected(key),
            }))}
          />
          <Button type="button" variant="outline" size="sm" onClick={exitSelection}>
            {t('kanban.select.done', { defaultValue: 'Cancel' })}
          </Button>
        </div>
      )}

      {digest && (
        <MascotGreeting
          digest={digest}
          onOpenCard={(cardId) => { dismissGreeting(); setDialogTarget({ cardId }); }}
          onTellMore={() => { dismissGreeting(); onAskMascot(t('mascot.greeting.tellMorePrompt', { defaultValue: 'Tell me what changed on the board since my last visit.' })); }}
          onDismiss={dismissGreeting}
        />
      )}

      {dialogTarget && (
        <KanbanCardDialog
          projectId={projectId}
          project={selectedProject}
          cardId={'cardId' in dialogTarget ? dialogTarget.cardId : null}
          defaultProvider={settings.defaultProvider ?? 'claude'}
          initialColumn={'newInColumn' in dialogTarget ? dialogTarget.newInColumn : 'todo'}
          onClose={() => { setDialogTarget(null); void refresh(); }}
          onChanged={() => void refresh()}
          onOpenSession={handleOpenSession}
        />
      )}

      {scheduleTarget && (
        <KanbanScheduleDialog
          card={scheduleTarget}
          onSchedule={(scheduledAt, column) => scheduleCard(scheduleTarget.id, scheduledAt, column)}
          onClose={() => setScheduleCardId(null)}
        />
      )}

      {isReleasesOpen && (
        <KanbanReleasesDialog
          projectId={projectId}
          doneCount={doneCount}
          closeRelease={closeRelease}
          onOpenCard={(cardId) => { setIsReleasesOpen(false); setDialogTarget({ cardId }); }}
          onClose={() => setIsReleasesOpen(false)}
        />
      )}

      {isPlanOpen && (
        <KanbanPlanDialog
          projectId={projectId}
          onClose={() => setIsPlanOpen(false)}
          onStarted={() => {
            setIsPlanOpen(false);
            void refreshPlans();
          }}
        />
      )}

      {isConnectorOpen && (
        <KanbanConnectorDialog
          projectId={projectId}
          connector={connector}
          onClose={() => setIsConnectorOpen(false)}
          onSaved={(syncNow) => {
            setIsConnectorOpen(false);
            void refreshConnector();
            if (syncNow) void handleSync();
          }}
        />
      )}
    </div>
  );
}
