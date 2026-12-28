import { useRef, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import type { KanbanCard, KanbanColumnKey } from '@/shared/types';
import { Button } from '@/shared/ui';

type Practice = {
  raw: string;
  error?: string;
  config?: { aiTest: boolean; mode: 'guided' | 'batch'; lessons: { context: string; sources: string[] }[] };
};
type Result = { id: string; status: 'pass' | 'fail' | 'waiting'; proof: string; next: string };

/** KanbanPanel opens this project's versioned rules and interactive review. */
export function ProjectPractice({
  projectId,
  cards,
  openCard,
  move,
}: {
  projectId: string;
  cards: KanbanCard[];
  openCard: (id: string) => void;
  move: (id: string, column: KanbanColumnKey) => unknown;
}) {
  // Native modal keeps focus and Escape handling within the editor.
  const dialog = useRef<HTMLDialogElement>(null);
  // Last saved revision determines which review actions are available.
  const [saved, setSaved] = useState<Practice>();
  // Keep failed edits available for correction.
  const [draft, setDraft] = useState('');
  // Only cards explicitly included by the reviewer may be tested together.
  const [ids, setIds] = useState<string[]>([]);
  // Preserve user input if a test fails to launch.
  const [feedback, setFeedback] = useState('');
  // Show per-card evidence and next steps after each turn.
  const [results, setResults] = useState<Result[]>([]);
  // Prevent competing writes and duplicate test submissions.
  const [busy, setBusy] = useState(false);
  // Keep transport and configuration failures visible until retry.
  const [error, setError] = useState('');
  const batch = saved?.config?.mode === 'batch';
  const review = cards.filter((card) => card.column === 'review');
  const selected = ids.filter((id) => review.some((card) => card.id === id));

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function load(write = false) {
    void perform(async () => {
      const { data } = await readApiJson<{ data: Practice }>(
        await (write && saved ? api.kanban.savePractice(projectId, draft, saved.raw) : api.kanban.practice(projectId)),
      );
      setSaved(data);
      setDraft(data.raw);
      setError(data.error ?? '');
      setIds([]);
      setFeedback('');
      setResults([]);
    });
  }

  function run() {
    void perform(async () => {
      setResults([]);
      const { data } = await readApiJson<{ data: Result[] }>(await api.kanban.review(projectId, selected, feedback));
      setResults(data);
      setFeedback('');
    });
  }

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        title="Tests et mémoire"
        onClick={() => {
          dialog.current?.showModal();
          if (!busy) load();
        }}
      >
        <SlidersHorizontal />
        <span className="hidden sm:inline">Tests et mémoire</span>
      </Button>
      <dialog
        ref={dialog}
        className="m-auto w-[min(94vw,800px)] rounded-2xl border bg-background p-6 text-foreground shadow-xl backdrop:bg-black/50"
      >
        <header className="flex items-center justify-between">
          <h2 className="text-xl font-semibold">Tests et mémoire</h2>
          <Button variant="ghost" size="sm" onClick={() => dialog.current?.close()}>
            Fermer
          </Button>
        </header>
        {error && (
          <p role="alert" className="my-3 rounded-lg bg-destructive/10 p-3 text-destructive">
            {error}
          </p>
        )}
        <fieldset disabled={busy} className="mt-4 space-y-4 text-sm">
          {saved?.config && (
            <p className="rounded-lg bg-muted p-3">
              Test IA {saved.config.aiTest ? 'activé' : 'désactivé'} ·{' '}
              {batch ? 'Par lot' : 'Accompagné, carte par carte'}
            </p>
          )}
          {saved && (
            <details open={!saved.config}>
              <summary className="cursor-pointer font-medium">Règles et leçons · .maestro.json</summary>
              <p className="my-2 text-muted-foreground">
                aiTest accepte true ou false. Utilisez guided pour avancer ensemble ou batch pour mutualiser les tests.
              </p>
              {saved.config?.lessons?.map((lesson, index) => (
                <div key={index} className="mb-2">
                  {lesson.context}
                  {lesson.sources.map((id) => (
                    <button
                      key={id}
                      type="button"
                      className="ml-2 underline"
                      onClick={() => {
                        dialog.current?.close();
                        openCard(id);
                      }}
                    >
                      {cards.find((card) => card.id === id)?.title ?? id}
                    </button>
                  ))}
                </div>
              ))}
              <textarea
                aria-label="Configuration du projet"
                spellCheck={false}
                rows={11}
                className="w-full rounded-lg border bg-muted/40 p-3 font-mono text-xs"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
              />
              <Button size="sm" disabled={draft === saved.raw} onClick={() => load(true)}>
                Enregistrer
              </Button>
              <Button size="sm" variant="ghost" onClick={() => load()}>
                Recharger
              </Button>
            </details>
          )}
          {saved?.config && (
            <>
              <h3 className="font-semibold">À tester · {review.length}</h3>
              {review.map((card) => {
                const result = results.find((item) => item.id === card.id);
                return (
                  <div key={card.id} className="rounded-lg border p-3">
                    <label className="flex cursor-pointer items-center gap-3 font-medium">
                      <input
                        type={batch ? 'checkbox' : 'radio'}
                        name="review"
                        checked={selected.includes(card.id)}
                        onChange={(event) => {
                          setFeedback('');
                          setIds(
                            !batch
                              ? [card.id]
                              : event.target.checked
                                ? [...selected, card.id]
                                : selected.filter((id) => id !== card.id),
                          );
                        }}
                      />
                      {card.title}
                    </label>
                    {result && (
                      <div className="mt-2 space-y-2 whitespace-pre-wrap">
                        <strong className={result.status === 'fail' ? 'text-destructive' : 'text-primary'}>
                          {{ pass: 'Réussi', fail: 'Échec', waiting: 'À vérifier' }[result.status]}
                        </strong>
                        <p>{result.proof}</p>
                        <p>{result.next}</p>
                        {result.status !== 'waiting' && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => move(card.id, result.status === 'pass' ? 'done' : 'in_progress')}
                          >
                            {result.status === 'pass' ? 'Valider cette carte' : 'Reprendre avec l’agent'}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
              {!!review.length && (
                <>
                  <textarea
                    className="w-full rounded-lg border bg-transparent p-3"
                    value={feedback}
                    maxLength={4000}
                    placeholder={batch ? 'Consignes communes' : 'Votre retour sur l’étape'}
                    onChange={(event) => setFeedback(event.target.value)}
                  />
                  <Button disabled={!selected.length || draft !== saved.raw} onClick={run}>
                    {batch ? `Lancer le lot · ${selected.length}` : feedback ? 'Envoyer le retour' : 'Guider le test'}
                  </Button>
                </>
              )}
            </>
          )}
          {busy && <p role="status">En cours…</p>}
        </fieldset>
      </dialog>
    </>
  );
}
