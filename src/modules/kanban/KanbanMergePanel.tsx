import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ArrowRight, CheckCircle2, CloudUpload, GitBranch, GitMerge, Loader2 } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import { Button } from '@/shared/ui';
import type { KanbanAgentStatus, KanbanCard, KanbanCardMergeSummary } from '@/shared/types';

/** Everything the panel shows: the card's merge state plus the branches to pick from and the push status. */
type KanbanCardMergeInfo = KanbanCardMergeSummary & {
  /** False when no run recorded the branch (older cards): the source defaults to the checked-out branch. */
  sourceRecorded: boolean;
  branches: string[];
  currentBranch: string | null;
  /** The remote branch the target tracks (`origin/main`), or null. */
  upstream: string | null;
  /** Target commits not pushed to `upstream`. */
  unpushed: number;
  /** Subjects of the commits a merge would bring, newest first. */
  commits: string[];
  mergeStatus: KanbanCard['mergeStatus'];
  mergeError: string | null;
};

/** What the server answers to a merge request. */
type KanbanMergeResult = {
  outcome: 'merged' | 'already-merged' | 'resolving';
  source: string;
  target: string;
  commit: string | null;
  pushed: boolean;
  pushError: string | null;
  conflicts: string[];
};

/** How often the panel re-reads the branches while an agent resolves conflicts. */
const RESOLVING_POLL_INTERVAL_MS = 5000;

const selectClass = 'h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground disabled:opacity-60';

type KanbanMergePanelProps = {
  cardId: string;
  agentStatus: KanbanAgentStatus;
  /** Called after a merge request, so the dialog and the board re-read the card. */
  onMerged: () => void;
};

/**
 * Rendered by KanbanCardDialog for finished cards: says whether the agent's
 * branch reached the target branch, and merges it there in one tap. A merge
 * with conflicts launches the card's agent, whose progress the dialog shows.
 */
export default function KanbanMergePanel({ cardId, agentStatus, onMerged }: KanbanMergePanelProps) {
  const { t } = useTranslation();
  // The panel's data as last read; null until the first read lands.
  const [info, setInfo] = useState<KanbanCardMergeInfo | null>(null);
  // Branches the user picked; null = the server's choice (recorded branch, remembered target).
  const [source, setSource] = useState<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  // Push the target after merging (only offered when it tracks a remote branch).
  const [push, setPush] = useState(true);
  const [isMerging, setIsMerging] = useState(false);
  // The last merge's outcome, shown until the next action.
  const [result, setResult] = useState<KanbanMergeResult | null>(null);
  // A load failure (not a git repository…) or a merge failure.
  const [error, setError] = useState<string | null>(null);
  // Ignores a response for a pair of branches the user has since changed.
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = requestRef.current + 1;
    requestRef.current = request;
    try {
      const body = await readApiJson<{ data: KanbanCardMergeInfo }>(await api.kanban.mergeInfo(cardId, { source, target }));
      if (requestRef.current === request) {
        setInfo(body.data);
        setError(null);
      }
    } catch (loadError) {
      if (requestRef.current === request) {
        setError(loadError instanceof Error ? loadError.message : String(loadError));
      }
    }
  }, [cardId, source, target]);

  // Re-read on a branch change and whenever the agent's state moves (a resolution just ended…).
  useEffect(() => {
    void load();
  }, [load, agentStatus]);

  const isResolving = info?.state === 'resolving';
  useEffect(() => {
    if (!isResolving) {
      return undefined;
    }
    const timer = window.setInterval(() => void load(), RESOLVING_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [isResolving, load]);

  const handleMerge = async () => {
    if (!info) return;
    setIsMerging(true);
    setError(null);
    setResult(null);
    try {
      const body = await readApiJson<{ data: KanbanMergeResult }>(await api.kanban.merge(cardId, {
        source: info.source,
        target: info.target,
        push: Boolean(info.upstream) && push,
      }));
      setResult(body.data);
      onMerged();
      await load();
    } catch (mergeError) {
      setError(mergeError instanceof Error ? mergeError.message : String(mergeError));
    } finally {
      setIsMerging(false);
    }
  };

  if (!info) {
    return (
      <section className="rounded-lg border border-border/60 bg-background/60 p-3 text-xs text-muted-foreground">
        <div className="flex items-center gap-1.5 font-semibold uppercase tracking-wide">
          <GitMerge className="h-3.5 w-3.5" /> {t('kanban.merge.title', { defaultValue: 'Merge' })}
        </div>
        <div className="mt-2">
          {error ?? <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        </div>
      </section>
    );
  }

  const agentBusy = agentStatus === 'running' || agentStatus === 'queued';
  const sameBranch = info.source === info.target;
  const canMerge = !agentBusy && !isMerging && Boolean(info.source) && !sameBranch
    && (info.state === 'pending' || info.state === 'conflict' || info.state === 'unknown');

  const headline = {
    merged: sameBranch
      ? t('kanban.merge.state.onTarget', { defaultValue: 'Work done directly on {{target}}', target: info.target })
      : t('kanban.merge.state.merged', { defaultValue: 'Merged into {{target}}', target: info.target }),
    pending: t('kanban.merge.state.pending', { defaultValue: '{{count}} commit(s) not yet in {{target}}', count: info.ahead, target: info.target }),
    resolving: t('kanban.merge.state.resolving', { defaultValue: 'Conflicts — the agent is merging into {{target}}', target: info.target }),
    conflict: t('kanban.merge.state.conflict', { defaultValue: 'Conflicts not resolved yet' }),
    unknown: t('kanban.merge.state.unknown', { defaultValue: 'Pick the branch to merge' }),
  }[info.state];

  const tone = {
    merged: 'border-emerald-500/30 bg-emerald-500/5',
    pending: 'border-amber-500/30 bg-amber-500/5',
    resolving: 'border-violet-500/30 bg-violet-500/5',
    conflict: 'border-red-500/30 bg-red-500/5',
    unknown: 'border-border/60 bg-background/60',
  }[info.state];

  const headlineColor = {
    merged: 'text-emerald-700 dark:text-emerald-400',
    pending: 'text-amber-700 dark:text-amber-400',
    resolving: 'text-violet-700 dark:text-violet-400',
    conflict: 'text-red-700 dark:text-red-400',
    unknown: 'text-foreground',
  }[info.state];

  const HeadlineIcon = info.state === 'merged' ? CheckCircle2
    : info.state === 'resolving' ? Loader2
      : info.state === 'conflict' ? AlertTriangle
        : GitBranch;

  return (
    <section className={`rounded-lg border p-3 ${tone}`} data-testid="kanban-merge-panel">
      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        <GitMerge className="h-3.5 w-3.5" /> {t('kanban.merge.title', { defaultValue: 'Merge' })}
      </div>

      <div className={`flex items-start gap-2 text-sm font-medium ${headlineColor}`}>
        <HeadlineIcon className={`mt-0.5 h-4 w-4 shrink-0 ${info.state === 'resolving' ? 'animate-spin' : ''}`} />
        <span>{headline}</span>
      </div>
      {info.state === 'conflict' && info.mergeError && (
        <p className="mt-1 pl-6 text-xs text-muted-foreground">{info.mergeError}</p>
      )}
      {info.state === 'resolving' && (
        <p className="mt-1 pl-6 text-xs text-muted-foreground">
          {t('kanban.merge.resolvingHint', { defaultValue: 'Follow its progress above; the card comes back to "To test" when it is done.' })}
        </p>
      )}

      <div className="mt-3 flex items-center gap-1.5">
        <select
          value={info.source ?? ''}
          onChange={(event) => { setSource(event.target.value || null); setResult(null); }}
          disabled={agentBusy || isMerging}
          className={selectClass}
          aria-label={t('kanban.merge.source', { defaultValue: 'Branch to merge' })}
        >
          {!info.source && <option value="">{t('kanban.merge.pickBranch', { defaultValue: 'Branch…' })}</option>}
          {info.branches.map((branch) => <option key={branch} value={branch}>{branch}</option>)}
        </select>
        <ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground" />
        <select
          value={info.target}
          onChange={(event) => { setTarget(event.target.value); setResult(null); }}
          disabled={agentBusy || isMerging}
          className={selectClass}
          aria-label={t('kanban.merge.target', { defaultValue: 'Into' })}
        >
          {info.branches.map((branch) => <option key={branch} value={branch}>{branch}</option>)}
        </select>
      </div>
      {!info.sourceRecorded && info.source && (
        <p className="mt-1 text-[11px] text-muted-foreground">
          {t('kanban.merge.sourceGuessed', { defaultValue: 'The agent\'s branch was not recorded for this card: this is the branch currently checked out.' })}
        </p>
      )}

      {info.commits.length > 0 && (
        <ul className="mt-2 space-y-0.5 rounded-md bg-background/70 px-2 py-1.5 text-xs text-foreground/80">
          {info.commits.map((subject, index) => (
            <li key={`${index}-${subject}`} className="truncate">
              <span className="mr-1.5 text-muted-foreground">•</span>{subject}
            </li>
          ))}
          {info.ahead > info.commits.length && (
            <li className="text-muted-foreground">
              {t('kanban.merge.moreCommits', { defaultValue: '+{{count}} more', count: info.ahead - info.commits.length })}
            </li>
          )}
        </ul>
      )}

      {info.upstream && (
        <div className="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <CloudUpload className="h-3 w-3 shrink-0" />
          {info.unpushed > 0
            ? <span className="text-amber-700 dark:text-amber-400">{t('kanban.merge.unpushed', { defaultValue: '{{target}}: {{count}} commit(s) not pushed to {{upstream}}', target: info.target, count: info.unpushed, upstream: info.upstream })}</span>
            : <span>{t('kanban.merge.upToDate', { defaultValue: '{{target}} is up to date with {{upstream}}', target: info.target, upstream: info.upstream })}</span>}
        </div>
      )}

      {canMerge && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button type="button" size="sm" onClick={() => void handleMerge()} disabled={!canMerge}>
            {isMerging ? <Loader2 className="animate-spin" /> : <GitMerge />}
            {info.state === 'conflict'
              ? t('kanban.merge.retry', { defaultValue: 'Retry the merge' })
              : t('kanban.merge.action', { defaultValue: 'Merge into {{target}}', target: info.target })}
          </Button>
          {info.upstream && (
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <input type="checkbox" checked={push} onChange={(event) => setPush(event.target.checked)} />
              {t('kanban.merge.push', { defaultValue: 'Push to {{upstream}}', upstream: info.upstream })}
            </label>
          )}
        </div>
      )}
      {canMerge && (
        <p className="mt-1.5 text-[11px] text-muted-foreground">
          {t('kanban.merge.conflictHint', { defaultValue: 'If there are conflicts, the card\'s agent is launched to resolve them.' })}
        </p>
      )}
      {agentBusy && info.state !== 'resolving' && info.state !== 'merged' && (
        <p className="mt-2 text-[11px] text-muted-foreground">
          {t('kanban.merge.agentBusy', { defaultValue: 'The agent is still working: merge once it is done.' })}
        </p>
      )}

      {result && (
        <div className="mt-2 rounded-md bg-background/70 px-2 py-1.5 text-xs">
          {result.outcome === 'merged' && (
            <span className="text-emerald-700 dark:text-emerald-400">
              {t('kanban.merge.done', { defaultValue: 'Merged into {{target}} ({{commit}}).', target: result.target, commit: result.commit?.slice(0, 7) ?? '' })}
              {result.pushed && ` ${t('kanban.merge.pushed', { defaultValue: 'Pushed.' })}`}
            </span>
          )}
          {result.outcome === 'already-merged' && (
            <span className="text-emerald-700 dark:text-emerald-400">{t('kanban.merge.already', { defaultValue: 'Already in {{target}}: nothing to do.', target: result.target })}</span>
          )}
          {result.outcome === 'resolving' && (
            <span className="text-violet-700 dark:text-violet-400">
              {t('kanban.merge.conflicts', { defaultValue: 'Conflicts on {{files}}: the agent is on it.', files: result.conflicts.join(', ') })}
            </span>
          )}
          {result.pushError && <span className="mt-1 block text-amber-700 dark:text-amber-400">{t('kanban.merge.pushFailed', { defaultValue: 'Push failed:' })} {result.pushError}</span>}
        </div>
      )}
      {error && <div className="mt-2 rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive">{error}</div>}
    </section>
  );
}
