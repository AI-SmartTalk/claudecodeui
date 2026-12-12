import { kanbanDb } from '@/modules/database/index.js';
import type { KanbanCardRow, KanbanMergeStatus } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

/** A git invocation's outcome; a non-zero exit is data here (merge-tree reports conflicts with exit 1). */
type GitRun = { code: number; stdout: string; stderr: string };

/**
 * What the merge service needs from the rest of the app, injected so the git
 * plumbing can be tested on throwaway repositories without an agent.
 */
export type KanbanMergeDependencies = {
  /** Runs `git <args>` in `cwd`; resolves with the exit code instead of rejecting. */
  runGit(args: string[], cwd: string): Promise<GitRun>;
  getProjectPath(projectId: string): string | null;
  /** Launches the card's agent with the given instructions (the runner's `startRun`). */
  startRun(cardId: string, options: { userId: number | null; prompt: string }): Promise<unknown>;
};

/**
 * Where a card's work stands against its merge target, as the board shows it:
 * - `merged`: every commit of the work branch is in the target;
 * - `pending`: the work branch has commits the target lacks;
 * - `resolving`: an agent is merging it and fixing the conflicts;
 * - `conflict`: the last merge hit conflicts the agent did not resolve;
 * - `unknown`: no work branch, or a branch that no longer exists.
 */
type KanbanMergeState = 'merged' | 'pending' | 'resolving' | 'conflict' | 'unknown';

/** A card's merge state on the board. */
type KanbanCardMergeSummary = {
  source: string | null;
  target: string;
  state: KanbanMergeState;
  /** Commits on the work branch not yet in the target. */
  ahead: number;
  /**
   * Whether the work reached the target's remote branch (the "deployed in git"
   * signal): `pushed` = every commit is on it, `local` = only on the local
   * target (or not merged), `none` = the target has no remote branch.
   * Based on the last fetched remote ref; no network access is made.
   */
  remote: { state: 'pushed' | 'local' | 'none'; ref: string | null };
};

/** Everything the card's merge panel shows. */
type KanbanCardMergeInfo = KanbanCardMergeSummary & {
  /** False when the branch was not recorded by a run (older cards): the panel defaults to the checked-out one. */
  sourceRecorded: boolean;
  branches: string[];
  currentBranch: string | null;
  /** The target's remote branch (`origin/main`), if it tracks one. */
  upstream: string | null;
  /** Target commits not pushed to that remote branch. */
  unpushed: number;
  /** Subjects of the commits a merge would bring, newest first (a few). */
  commits: string[];
  mergeStatus: KanbanMergeStatus | null;
  mergeError: string | null;
};

/** The outcome of a merge request. */
type KanbanMergeResult = {
  outcome: 'merged' | 'already-merged' | 'resolving';
  source: string;
  target: string;
  commit: string | null;
  pushed: boolean;
  pushError: string | null;
  conflicts: string[];
};

/** Board summaries are computed for these columns only: work that is finished, or being tested. */
const MERGEABLE_COLUMNS = new Set(['review', 'done']);

/** Most commits listed in the panel. */
const MAX_LISTED_COMMITS = 8;

/** Branches tried, in order, when the repository names no default. */
const CONVENTIONAL_DEFAULT_BRANCHES = ['main', 'master', 'develop'];

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : '';
}

function invalidBranch(branch: string): AppError {
  return new AppError(`La branche « ${branch} » n'existe pas.`, { code: 'KANBAN_MERGE_BRANCH_NOT_FOUND', statusCode: 400 });
}

/** The conflict-resolution brief: the agent merges by hand, without touching anyone's uncommitted work. */
function buildConflictPrompt(card: KanbanCardRow, input: { source: string; target: string; conflicts: string[]; push: boolean }): string {
  return [
    `Fusion demandée depuis le tableau Kanban pour la carte « ${card.title} » : fusionne la branche \`${input.source}\` dans \`${input.target}\`.`,
    '',
    'Git a détecté des conflits sur :',
    ...input.conflicts.map((file) => `- \`${file}\``),
    '',
    '## Comment procéder',
    '',
    '1. Regarde l\'état du dépôt (`git status`, `git worktree list`). Ne perds aucune modification non commitée et ne stashe pas le travail de quelqu\'un d\'autre : si la copie de travail n\'est pas propre, travaille dans un worktree temporaire.',
    `2. Si \`${input.target}\` est déjà extraite dans un worktree propre, fusionne là ; sinon crée un worktree temporaire sur \`${input.target}\` (\`git worktree add\`).`,
    `3. Lance \`git merge --no-ff ${input.source}\` puis résous chaque conflit en conservant l'intention des deux côtés : lis l'historique des deux branches (\`git log\`, \`git diff\`) pour comprendre ce que chacune voulait faire. Ne jette jamais un côté par facilité.`,
    '4. Lance les vérifications de qualité du projet (tests, typecheck, lint, build) définies par ses instructions (CLAUDE.md, AGENTS.md) et corrige ce que la fusion aurait cassé.',
    `5. Termine le commit de fusion sur \`${input.target}\`.${input.push ? ` Pousse \`${input.target}\` si elle suit une branche distante.` : ' Ne pousse pas.'}`,
    '6. Supprime le worktree temporaire si tu en as créé un.',
    '',
    'Si un conflit ne peut pas être tranché sans moi, annule la fusion (`git merge --abort`), laisse les branches intactes et explique pourquoi.',
    '',
    '## Preuves',
    '',
    `Joins à la carte avec l'outil \`kanban_comment\` (\`card\` = « ${card.id} ») la sortie des vérifications qui prouvent que la fusion tient.`,
    'Termine ta réponse par un court résumé : comment chaque conflit a été résolu, puis ce que je dois retester.',
  ].join('\n');
}

/**
 * Creates the service that tells whether a card's work reached a branch and
 * merges it there from the board.
 *
 * Consumed by the Kanban service (routes). A clean merge is done in git
 * directly: in the worktree where the target is checked out (git refuses if
 * it would overwrite local changes there), or as a pure ref update when the
 * target is checked out nowhere. A merge with conflicts is handed to the
 * card's agent, which resolves them in a worktree; the card shows `resolving`
 * until the work branch is in the target.
 */
export function createKanbanMergeService(dependencies: KanbanMergeDependencies) {
  const { runGit } = dependencies;

  async function git(args: string[], cwd: string): Promise<string> {
    const result = await runGit(args, cwd);
    if (result.code !== 0) {
      throw new AppError((result.stderr || result.stdout).trim() || `git ${args[0]} a échoué.`, {
        code: 'KANBAN_MERGE_GIT_FAILED',
        statusCode: 409,
      });
    }
    return result.stdout.trim();
  }

  async function revParse(ref: string, cwd: string): Promise<string | null> {
    const result = await runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
    return result.code === 0 ? result.stdout.trim() : null;
  }

  async function branchExists(branch: string, cwd: string): Promise<boolean> {
    return (await revParse(`refs/heads/${branch}`, cwd)) !== null;
  }

  async function listBranches(cwd: string): Promise<string[]> {
    const result = await runGit(['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads'], cwd);
    return result.code === 0 ? result.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [];
  }

  async function currentBranch(cwd: string): Promise<string | null> {
    const result = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd);
    return result.code === 0 ? result.stdout.trim() || null : null;
  }

  /** The repository's default branch: origin's HEAD, then the conventional names, then whatever is checked out. */
  async function repositoryDefaultBranch(cwd: string): Promise<string | null> {
    const remoteHead = await runGit(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], cwd);
    if (remoteHead.code === 0) {
      const name = remoteHead.stdout.trim().replace(/^origin\//, '');
      if (name && await branchExists(name, cwd)) {
        return name;
      }
    }
    for (const name of CONVENTIONAL_DEFAULT_BRANCHES) {
      if (await branchExists(name, cwd)) {
        return name;
      }
    }
    return currentBranch(cwd);
  }

  /** The board's remembered target when it still exists, else the repository's default branch. */
  async function boardTarget(projectId: string, cwd: string): Promise<string | null> {
    const remembered = kanbanDb.getBoard(projectId).merge_target;
    if (remembered && await branchExists(remembered, cwd)) {
      return remembered;
    }
    return repositoryDefaultBranch(cwd);
  }

  async function countCommits(range: string, cwd: string): Promise<number> {
    const result = await runGit(['rev-list', '--count', range], cwd);
    return result.code === 0 ? Number.parseInt(result.stdout.trim(), 10) || 0 : 0;
  }

  /** The remote branch of `target`: its upstream, else `origin/<target>` when that ref exists. */
  async function remoteRefOf(target: string, cwd: string): Promise<string | null> {
    const upstream = await upstreamOf(target, cwd);
    if (upstream && await revParse(`refs/remotes/${upstream.short}`, cwd)) {
      return upstream.short;
    }
    return (await revParse(`refs/remotes/origin/${target}`, cwd)) ? `origin/${target}` : null;
  }

  /** Whether `source`'s commits are all on the target's remote branch. */
  async function remoteStatus(source: string, target: string, cwd: string): Promise<KanbanCardMergeSummary['remote']> {
    const ref = await remoteRefOf(target, cwd);
    if (!ref) {
      return { state: 'none', ref: null };
    }
    const missing = await countCommits(`refs/remotes/${ref}..${source}`, cwd);
    return { state: missing === 0 ? 'pushed' : 'local', ref };
  }

  /**
   * The card's state against `target`. A `resolving` card whose branch landed
   * is recorded as merged; one whose agent stopped without landing it, as failed.
   */
  async function summarize(card: KanbanCardRow, source: string | null, target: string, cwd: string): Promise<KanbanCardMergeSummary> {
    if (!source || !(await branchExists(source, cwd)) || !(await branchExists(target, cwd))) {
      return { source, target, state: card.merge_status === 'resolving' ? 'resolving' : 'unknown', ahead: 0, remote: { state: 'none', ref: null } };
    }
    const remote = await remoteStatus(source, target, cwd);
    const ahead = source === target ? 0 : await countCommits(`${target}..${source}`, cwd);
    if (ahead === 0) {
      if (card.merge_status !== 'merged' && card.merge_target === target) {
        kanbanDb.updateCard(card.id, { mergeStatus: 'merged', mergeError: null });
      }
      return { source, target, state: 'merged', ahead, remote };
    }
    if (card.merge_status === 'resolving' && card.merge_target === target) {
      if (card.agent_status === 'running' || card.agent_status === 'queued') {
        return { source, target, state: 'resolving', ahead, remote };
      }
      kanbanDb.updateCard(card.id, { mergeStatus: 'failed', mergeError: 'L\'agent a terminé sans fusionner la branche.' });
      return { source, target, state: 'conflict', ahead, remote };
    }
    if (card.merge_status === 'failed' && card.merge_target === target) {
      return { source, target, state: 'conflict', ahead, remote };
    }
    return { source, target, state: 'pending', ahead, remote };
  }

  function requireProjectPath(projectId: string): string {
    const projectPath = dependencies.getProjectPath(projectId);
    if (!projectPath) {
      throw new AppError('Projet introuvable.', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
    }
    return projectPath;
  }

  function requireCard(cardId: string): KanbanCardRow {
    const card = kanbanDb.getCard(cardId);
    if (!card) {
      throw new AppError('Carte introuvable.', { code: 'KANBAN_CARD_NOT_FOUND', statusCode: 404 });
    }
    return card;
  }

  /** The worktree where `branch` is checked out, if any (a branch is checked out at most once). */
  async function worktreeOf(branch: string, cwd: string): Promise<string | null> {
    const listing = await runGit(['worktree', 'list', '--porcelain'], cwd);
    if (listing.code !== 0) {
      return null;
    }
    let currentPath: string | null = null;
    for (const line of listing.stdout.split('\n')) {
      if (line.startsWith('worktree ')) {
        currentPath = line.slice('worktree '.length);
      } else if (line === `branch refs/heads/${branch}` && currentPath) {
        return currentPath;
      }
    }
    return null;
  }

  /** The remote branch `branch` tracks, as `{ remote, ref, short }`; null when it tracks none. */
  async function upstreamOf(branch: string, cwd: string): Promise<{ remote: string; ref: string; short: string } | null> {
    const remote = await runGit(['config', '--get', `branch.${branch}.remote`], cwd);
    const merge = await runGit(['config', '--get', `branch.${branch}.merge`], cwd);
    const short = await runGit(['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], cwd);
    if (remote.code !== 0 || merge.code !== 0 || short.code !== 0) {
      return null;
    }
    return { remote: remote.stdout.trim(), ref: merge.stdout.trim(), short: short.stdout.trim() };
  }

  /** Merges a conflict-free `source` into `target` without checking anything out; returns the merge commit. */
  async function mergeClean(source: string, target: string, tree: string, message: string, cwd: string): Promise<string> {
    const checkedOutIn = await worktreeOf(target, cwd);
    if (checkedOutIn) {
      // The target's files are on disk: let git merge there, which refuses
      // (and changes nothing) if the merge would overwrite local changes.
      const result = await runGit(['merge', '--no-ff', '--no-edit', '-m', message, source], checkedOutIn);
      if (result.code !== 0) {
        await runGit(['merge', '--abort'], checkedOutIn);
        throw new AppError(
          `Fusion impossible dans ${checkedOutIn}, où « ${target} » est extraite : ${(result.stderr || result.stdout).trim()}`,
          { code: 'KANBAN_MERGE_WORKTREE_BLOCKED', statusCode: 409 },
        );
      }
      return git(['rev-parse', 'HEAD'], checkedOutIn);
    }
    const targetSha = await git(['rev-parse', `refs/heads/${target}`], cwd);
    const sourceSha = await git(['rev-parse', `refs/heads/${source}`], cwd);
    const commit = await git(['commit-tree', tree, '-p', targetSha, '-p', sourceSha, '-m', message], cwd);
    // Compare-and-swap: fails if someone moved the target meanwhile.
    await git(['update-ref', '-m', `kanban: ${message}`, `refs/heads/${target}`, commit, targetSha], cwd);
    return commit;
  }

  return {
    /** Each finished card's state against its target, for the board's badges. */
    async getBoardStates(projectId: string): Promise<{ target: string | null; states: Record<string, KanbanCardMergeSummary> }> {
      const cwd = requireProjectPath(projectId);
      const target = await boardTarget(projectId, cwd);
      const states: Record<string, KanbanCardMergeSummary> = {};
      if (!target) {
        return { target, states };
      }
      for (const card of kanbanDb.listCards(projectId)) {
        // A card whose agent resolves conflicts sits in "in progress": it keeps its badge there.
        const tracked = MERGEABLE_COLUMNS.has(card.column_key) || card.merge_status === 'resolving' || card.merge_status === 'failed';
        if (!tracked || !card.work_branch) {
          continue;
        }
        states[card.id] = await summarize(card, card.work_branch, card.merge_target ?? target, cwd);
      }
      return { target, states };
    },

    /** The card's merge panel: its branch, the candidate targets, and where it stands. */
    async getCardInfo(cardId: string, input: { target?: string | null; source?: string | null } = {}): Promise<KanbanCardMergeInfo> {
      const card = requireCard(cardId);
      const cwd = requireProjectPath(card.project_id);
      const branches = await listBranches(cwd);
      if (branches.length === 0) {
        throw new AppError('Ce projet n\'est pas un dépôt git (ou n\'a aucune branche).', { code: 'KANBAN_MERGE_NO_REPOSITORY', statusCode: 409 });
      }
      const checkedOut = await currentBranch(cwd);
      const source = input.source || card.work_branch || checkedOut;
      const target = input.target || card.merge_target || await boardTarget(card.project_id, cwd) || branches[0];
      const summary = await summarize(requireCard(cardId), source, target, cwd);
      const upstream = await upstreamOf(target, cwd);
      const commits = summary.ahead > 0 && source
        ? (await runGit(['log', '--format=%s', `-${MAX_LISTED_COMMITS}`, `${target}..${source}`], cwd)).stdout.split('\n').filter(Boolean)
        : [];
      const fresh = requireCard(cardId);
      return {
        ...summary,
        sourceRecorded: Boolean(card.work_branch),
        branches,
        currentBranch: checkedOut,
        upstream: upstream?.short ?? null,
        unpushed: upstream ? await countCommits(`${upstream.short}..${target}`, cwd) : 0,
        commits,
        mergeStatus: fresh.merge_status,
        mergeError: fresh.merge_error,
      };
    },

    /**
     * Merges the card's work branch into `target`. Clean: done now, and pushed
     * when asked and the target tracks a remote branch. Conflicts: the card's
     * agent is launched to resolve them, and the result says so.
     */
    async mergeCard(
      cardId: string,
      input: { source: string | null; target: string; push: boolean; userId: number | null },
    ): Promise<KanbanMergeResult> {
      const card = requireCard(cardId);
      if (card.agent_status === 'running' || card.agent_status === 'queued') {
        throw new AppError('L\'agent travaille encore sur cette carte : fusionne quand il aura fini.', { code: 'KANBAN_CARD_BUSY', statusCode: 409 });
      }
      const cwd = requireProjectPath(card.project_id);
      const source = input.source || card.work_branch || await currentBranch(cwd);
      if (!source) {
        throw new AppError('Choisis la branche à fusionner.', { code: 'KANBAN_MERGE_SOURCE_REQUIRED', statusCode: 400 });
      }
      const { target } = input;
      if (!(await branchExists(source, cwd))) throw invalidBranch(source);
      if (!(await branchExists(target, cwd))) throw invalidBranch(target);
      if (source === target) {
        throw new AppError('La branche source et la branche cible sont la même.', { code: 'KANBAN_MERGE_SAME_BRANCH', statusCode: 400 });
      }

      // Remembered for the next merges of this board and for the card's badge.
      kanbanDb.saveBoard(card.project_id, { mergeTarget: target });
      kanbanDb.updateCard(cardId, { workBranch: source, mergeTarget: target });

      const base = { source, target, pushed: false, pushError: null, conflicts: [] as string[] };
      if ((await countCommits(`${target}..${source}`, cwd)) === 0) {
        kanbanDb.updateCard(cardId, { mergeStatus: 'merged', mergeError: null });
        return { ...base, outcome: 'already-merged', commit: null };
      }

      // Dry run in memory: the resulting tree, or the conflicting paths.
      const dryRun = await runGit(['merge-tree', '--write-tree', '--name-only', '--no-messages', target, source], cwd);
      const [tree, ...conflicts] = dryRun.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
      if (dryRun.code > 1 || !tree) {
        throw new AppError(`git merge-tree a échoué : ${(dryRun.stderr || dryRun.stdout).trim()}`, { code: 'KANBAN_MERGE_GIT_FAILED', statusCode: 500 });
      }

      if (dryRun.code === 1) {
        await dependencies.startRun(cardId, {
          userId: input.userId,
          prompt: buildConflictPrompt(card, { source, target, conflicts, push: input.push }),
        });
        kanbanDb.updateCard(cardId, { mergeStatus: 'resolving', mergeError: null });
        kanbanDb.addComment({
          cardId,
          author: 'system',
          body: `Fusion de ${source} dans ${target} : conflits sur ${conflicts.length} fichier${conflicts.length > 1 ? 's' : ''} (${conflicts.join(', ')}). L'agent les résout.`,
          delivered: true,
        });
        return { ...base, outcome: 'resolving', commit: null, conflicts };
      }

      const message = `Merge branch '${source}' into ${target} (kanban: ${card.title})`;
      let commit: string;
      try {
        commit = await mergeClean(source, target, tree, message, cwd);
      } catch (error) {
        kanbanDb.updateCard(cardId, { mergeStatus: 'failed', mergeError: error instanceof Error ? error.message : String(error) });
        throw error;
      }

      let pushed = false;
      let pushError: string | null = null;
      const upstream = input.push ? await upstreamOf(target, cwd) : null;
      if (upstream) {
        const result = await runGit(['push', upstream.remote, `refs/heads/${target}:${upstream.ref}`], cwd);
        pushed = result.code === 0;
        pushError = pushed ? null : (result.stderr || result.stdout).trim() || 'git push a échoué.';
      }

      kanbanDb.updateCard(cardId, { mergeStatus: 'merged', mergeError: pushError ? `Fusionnée, mais non poussée : ${pushError}` : null });
      kanbanDb.addComment({
        cardId,
        author: 'system',
        body: `Fusionnée : ${source} → ${target} (${shortSha(commit)})${pushed ? `, poussée sur ${upstream?.short}` : ''}${pushError ? ` — push échoué : ${pushError}` : ''}.`,
        delivered: true,
      });
      return { ...base, outcome: 'merged', commit, pushed, pushError };
    },
  };
}

/** The merge service's surface, as the Kanban service holds it. */
export type KanbanMergeService = ReturnType<typeof createKanbanMergeService>;
