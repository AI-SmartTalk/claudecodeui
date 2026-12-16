import type { DragEvent, KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  Check,
  Clock,
  FlaskConical,
  GitBranch,
  GitMerge,
  Loader2,
  MessageSquare,
  MessagesSquare,
  MoreHorizontal,
  Paperclip,
  PauseCircle,
} from 'lucide-react';

import { Mascot } from '@/modules/mascot';
import { ActionMenu } from '@/shared/ui';
import { KANBAN_COLUMN_LABELS, KANBAN_COLUMN_ORDER } from '@/shared/constants';
import type { KanbanCard, KanbanCardMergeSummary, KanbanColumnKey, KanbanMergeState } from '@/shared/types';
import { formatKanbanSchedule, formatRelativeTime } from '@/shared/utils';

/** Drag payload type, so dropping unrelated content (files, text) on a column is ignored. */
export const KANBAN_CARD_DRAG_TYPE = 'application/x-cloudcli-kanban-card';

/** Accent of the left edge, which is how a card's agent state reads at a glance. */
const STATUS_ACCENTS: Record<KanbanCard['agentStatus'], string> = {
  idle: 'bg-transparent',
  queued: 'bg-slate-400',
  running: 'bg-primary animate-pulse',
  failed: 'bg-amber-500',
  blocked: 'bg-orange-500',
};

const PRIORITY_COLORS: Record<string, string> = {
  highest: 'bg-red-500',
  high: 'bg-orange-500',
  medium: 'bg-yellow-500',
  low: 'bg-sky-500',
  lowest: 'bg-slate-400',
};

/** Look of the merge badge per state; `unknown` shows no badge. */
const MERGE_BADGE_STYLES: Record<Exclude<KanbanMergeState, 'unknown'>, string> = {
  merged: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
  pending: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400',
  resolving: 'border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-400',
  conflict: 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-400',
};

/** One line that says whether the card's work reached its target branch. */
function MergeBadge({ merge }: { merge: KanbanCardMergeSummary }) {
  const { t } = useTranslation();
  if (merge.state === 'unknown') {
    return null;
  }
  const sameBranch = merge.source === merge.target;
  const label = {
    merged: sameBranch
      ? t('kanban.merge.badge.onTarget', { defaultValue: 'On {{target}}', target: merge.target })
      : t('kanban.merge.badge.merged', { defaultValue: 'Merged into {{target}}', target: merge.target }),
    pending: t('kanban.merge.badge.pending', { defaultValue: '{{count}} commit(s) to merge', count: merge.ahead }),
    resolving: t('kanban.merge.badge.resolving', { defaultValue: 'Agent resolving conflicts' }),
    conflict: t('kanban.merge.badge.conflict', { defaultValue: 'Unresolved conflicts' }),
  }[merge.state];
  const Icon = merge.state === 'resolving' ? Loader2 : merge.state === 'merged' ? GitMerge : merge.state === 'conflict' ? AlertTriangle : GitBranch;
  return (
    <div
      className={`mt-2 rounded-md border px-2 py-1 text-[11px] font-medium ${MERGE_BADGE_STYLES[merge.state]}`}
      title={merge.source ? `${merge.source} → ${merge.target}` : merge.target}
    >
      <div className="flex items-center gap-1.5">
        <Icon className={`h-3 w-3 shrink-0 ${merge.state === 'resolving' ? 'animate-spin' : ''}`} />
        <span className="truncate">{label}</span>
      </div>
      {merge.state === 'merged' && merge.remote && merge.remote.state !== 'none' && (
        <div className="truncate pl-[18px] text-[10px] font-normal" data-testid="kanban-remote-state">
          {merge.remote.state === 'pushed'
            ? t('kanban.merge.badge.pushed', { defaultValue: 'Pushed to {{ref}}', ref: merge.remote.ref })
            : t('kanban.merge.badge.notPushed', { defaultValue: 'Not pushed to {{ref}}', ref: merge.remote.ref })}
        </div>
      )}
      {merge.source && !sameBranch && (
        <div className="truncate pl-[18px] font-mono text-[10px] font-normal opacity-75">{merge.source} → {merge.target}</div>
      )}
    </div>
  );
}

/** Markdown noise removed from the one-line previews. */
function plainPreview(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/[#*_`>[\]]/g, '').replace(/\(https?:[^)]+\)/g, '').replace(/\s+/g, ' ').trim();
}

type KanbanCardTileProps = {
  card: KanbanCard;
  /** Where the card's branch stands against its merge target; null when unknown or not finished. */
  mergeState: KanbanCardMergeSummary | null;
  onOpen: () => void;
  onMove: (column: KanbanColumnKey) => void;
  /** Opens the « Planifier… » dialog for this card. */
  onSchedule: () => void;
  /** True while the board is in multi-select mode: a click toggles the card instead of opening it. */
  selectionMode: boolean;
  selected: boolean;
  onToggleSelect: () => void;
};

/** Rendered by KanbanPanel for each card of a column. */
export default function KanbanCardTile({ card, mergeState, onOpen, onMove, onSchedule, selectionMode, selected, onToggleSelect }: KanbanCardTileProps) {
  const { t, i18n } = useTranslation();
  const columnLabel = (key: KanbanColumnKey) => t(`kanban.columns.${key}`, { defaultValue: KANBAN_COLUMN_LABELS[key] });
  const priorityColor = card.external?.priority ? PRIORITY_COLORS[card.external.priority.toLowerCase()] : undefined;

  const handleActivate = selectionMode ? onToggleSelect : onOpen;

  const handleDragStart = (event: DragEvent<HTMLDivElement>) => {
    event.dataTransfer.setData(KANBAN_CARD_DRAG_TYPE, card.id);
    event.dataTransfer.effectAllowed = 'move';
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      handleActivate();
    }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selectionMode ? selected : undefined}
      draggable={!selectionMode}
      onDragStart={handleDragStart}
      onClick={handleActivate}
      onKeyDown={handleKeyDown}
      className={`group relative min-w-0 max-w-full cursor-pointer overflow-hidden break-words rounded-lg [overflow-wrap:anywhere] border border-border/70 bg-card p-3 text-left shadow-sm transition-all hover:-translate-y-px hover:border-primary/40 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 ${
        selected ? 'border-primary bg-primary/5 ring-2 ring-primary/60' : ''
      }`}
    >
      <span aria-hidden className={`absolute inset-y-0 left-0 w-1 ${STATUS_ACCENTS[card.agentStatus]}`} />

      {selectionMode ? (
        <span
          aria-hidden
          data-testid="kanban-select-box"
          className={`absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full border-2 ${
            selected ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/50 bg-background'
          }`}
        >
          {selected && <Check className="h-3 w-3" strokeWidth={3} />}
        </span>
      ) : (
      <div
        className="absolute right-1.5 top-1.5 opacity-100 transition-opacity sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100"
        onClick={(event) => event.stopPropagation()}
      >
        <ActionMenu
          label={t('kanban.moveTo', { defaultValue: 'Move to' })}
          ariaLabel={t('kanban.moveTo', { defaultValue: 'Move to' })}
          icon={MoreHorizontal}
          iconOnly
          variant="ghost"
          portal
          triggerClassName="h-6 w-6 p-0"
          header={<div className="px-3 py-1.5 text-xs text-muted-foreground">{t('kanban.moveTo', { defaultValue: 'Move to' })}</div>}
          items={[
            ...KANBAN_COLUMN_ORDER.filter((key) => key !== card.column).map((key) => ({
              key,
              label: columnLabel(key),
              icon: ArrowRight,
              onSelect: () => onMove(key),
            })),
            // A card whose agent is working cannot be scheduled (the server refuses it).
            ...(card.agentStatus === 'running' ? [] : [{
              key: 'schedule',
              label: t('kanban.schedule.action', { defaultValue: 'Schedule…' }),
              icon: CalendarClock,
              onSelect: onSchedule,
              showDividerBefore: true,
            }]),
          ]}
        />
      </div>
      )}

      {(card.external?.key || card.external?.type || priorityColor) && (
        <div className="mb-1.5 flex items-center gap-1.5 pr-7">
          {card.external?.key && (
            <span className="rounded bg-blue-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-blue-600 dark:text-blue-400">
              {card.external.key}
            </span>
          )}
          {card.external?.type && <span className="truncate text-[10px] text-muted-foreground">{card.external.type}</span>}
          {priorityColor && (
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${priorityColor}`} title={card.external?.priority ?? undefined} />
          )}
        </div>
      )}

      <div className={`line-clamp-3 text-sm font-medium leading-snug ${card.external?.key ? '' : 'pr-7'}`}>{card.title}</div>
      {card.description && card.column !== 'review' && (
        <div className="mt-1 line-clamp-2 text-xs text-muted-foreground">{plainPreview(card.description)}</div>
      )}

      {card.column === 'review' && card.latestAgentReply && (
        <div className="mt-2 rounded-md border border-violet-500/20 bg-violet-500/5 p-2">
          <div className="mb-0.5 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-violet-600 dark:text-violet-400">
            <FlaskConical className="h-3 w-3" /> {t('kanban.toTestSummary', { defaultValue: 'To test' })}
          </div>
          <div className="line-clamp-4 text-xs text-foreground/80">{plainPreview(card.latestAgentReply)}</div>
        </div>
      )}

      {card.scheduledAt && (
        <button
          type="button"
          data-testid="kanban-schedule-badge"
          onClick={(event) => { event.stopPropagation(); onSchedule(); }}
          title={t('kanban.schedule.badgeTitle', { defaultValue: 'Goes to "To do" on its own at this time. Click to change or cancel.' })}
          className="mt-2 inline-flex max-w-full items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
        >
          <span aria-hidden>🕑</span>
          <span className="truncate">{formatKanbanSchedule(card.scheduledAt, i18n.language)}</span>
        </button>
      )}

      {mergeState && <MergeBadge merge={mergeState} />}

      {card.external && card.external.labels.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {card.external.labels.slice(0, 3).map((label) => (
            <span key={label} className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{label}</span>
          ))}
        </div>
      )}

      <div className="mt-2.5 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground">
        {card.agentStatus === 'running' && (
          <span className="inline-flex items-center gap-1 font-medium text-primary">
            <Mascot mood="working" size={22} className="-my-1" /> {t('kanban.status.running', { defaultValue: 'Agent working' })}
          </span>
        )}
        {card.agentStatus === 'queued' && (
          <span className="inline-flex items-center gap-1"><Clock className="h-3 w-3" /> {t('kanban.status.queued', { defaultValue: 'Queued' })}</span>
        )}
        {card.agentStatus === 'failed' && (
          <span className="inline-flex items-center gap-1 font-medium text-amber-600 dark:text-amber-400" title={card.agentError ?? undefined}>
            <AlertTriangle className="h-3 w-3" /> {t('kanban.status.failed', { defaultValue: 'Failed' })}
          </span>
        )}
        {card.agentStatus === 'blocked' && (
          <span className="inline-flex items-center gap-1 font-medium text-orange-600 dark:text-orange-400" title={card.agentError ?? undefined}>
            <PauseCircle className="h-3 w-3" /> {t('kanban.status.blocked', { defaultValue: 'To resume' })}
          </span>
        )}
        {card.sessions.length > 0 && (
          <span className="inline-flex items-center gap-0.5" title={t('kanban.conversations', { defaultValue: 'Conversations' })}>
            <MessagesSquare className="h-3 w-3" />{card.sessions.length}
          </span>
        )}
        {card.commentCount > 0 && (
          <span className="inline-flex items-center gap-0.5" title={t('kanban.comments', { defaultValue: 'Comments' })}>
            <MessageSquare className="h-3 w-3" />{card.commentCount}
          </span>
        )}
        {card.attachments.length > 0 && (
          <span className="inline-flex items-center gap-0.5"><Paperclip className="h-3 w-3" />{card.attachments.length}</span>
        )}
        {card.model && <span className="truncate rounded bg-muted px-1 font-mono text-[10px]">{card.model}</span>}
        <span className="ml-auto shrink-0">{formatRelativeTime(card.updatedAt, i18n.language)}</span>
      </div>
    </div>
  );
}
