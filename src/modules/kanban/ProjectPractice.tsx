import { useRef, useState } from 'react';
import { FlaskConical, Layers, MessagesSquare, SlidersHorizontal } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import type { KanbanCard, KanbanColumnKey } from '@/shared/types';
import { Button } from '@/shared/ui';

type Practice = {
  raw: string;
  error?: string;
  config?: { aiTest: boolean; mode: 'guided' | 'batch'; lessons: { context: string; sources: string[] }[] };
};
type Result = { id: string; status: 'pass' | 'fail' | 'waiting'; proof: string; next: string };

// The form and the JSON editor share one draft. Never replace a broken file with defaults.
function readDraft(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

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
  const dirty = saved && saved.raw !== draft;
  const settings = readDraft(draft);
  const aiTest = settings?.aiTest ?? true;
  const mode = settings?.mode ?? 'guided';
  const batch = saved?.config?.mode === 'batch';
  const review = cards.filter((card) => card.column === 'review');
  const selected = ids.filter((id) => review.some((card) => card.id === id));

  function patchDraft(change: { aiTest: boolean } | { mode: 'guided' | 'batch' }) {
    if (settings) setDraft(JSON.stringify({ ...settings, ...change }, null, 2) + '\n');
  }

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
          if (!busy && !dirty) load();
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
          {settings && (
            <section className="space-y-4">
              <label className="flex cursor-pointer items-center gap-3 rounded-xl bg-muted/60 p-4">
                <FlaskConical className="h-5 w-5 shrink-0 text-primary" />
                <span className="flex-1">
                  <span className="block font-semibold">Test IA</span>
                  <span className="text-muted-foreground">
                    L’agent vérifie son travail avant le passage dans « À tester ».
                  </span>
                </span>
                <input
                  aria-label="Test IA"
                  type="checkbox"
                  role="switch"
                  checked={aiTest === true}
                  onChange={(event) => patchDraft({ aiTest: event.target.checked })}
                  className="h-6 w-11 shrink-0 cursor-pointer appearance-none rounded-full bg-muted-foreground/50 p-1 transition-colors before:block before:h-4 before:w-4 before:rounded-full before:bg-white before:transition-transform checked:bg-primary checked:before:translate-x-5"
                />
              </label>
              <fieldset className="grid gap-3 sm:grid-cols-2">
                <legend className="mb-2 font-semibold">Comment tester avec l’agent ?</legend>
                {(
                  [
                    ['guided', 'Accompagné', 'Avancez étape par étape sur une carte.', MessagesSquare],
                    ['batch', 'Par lot', 'Partagez les vérifications entre plusieurs cartes.', Layers],
                  ] as const
                ).map(([key, title, description, Icon]) => (
                  <label
                    key={key}
                    className={`flex cursor-pointer items-start gap-3 rounded-xl border p-4 ${mode === key ? 'border-primary bg-primary/5' : 'hover:bg-muted/50'}`}
                  >
                    <Icon className="h-5 w-5 shrink-0 text-primary" />
                    <span className="flex-1">
                      <span className="block font-medium">{title}</span>
                      <span className="text-muted-foreground">{description}</span>
                    </span>
                    <input
                      type="radio"
                      name="practice-mode"
                      aria-label={title}
                      checked={mode === key}
                      onChange={() => patchDraft({ mode: key })}
                    />
                  </label>
                ))}
              </fieldset>
            </section>
          )}
          {saved && (
            <details open={!saved.config}>
              <summary className="cursor-pointer font-medium">Règles et leçons · .maestro.json</summary>
              <p className="my-2 text-muted-foreground">
                Les règles et leçons de ce dépôt seront relues au prochain échange.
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
              {!dirty && (
                <Button size="sm" variant="ghost" onClick={() => load()}>
                  Recharger
                </Button>
              )}
            </details>
          )}
          {dirty && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-muted p-3">
              <span className="flex-1">Modifications non enregistrées</span>
              <Button size="sm" variant="ghost" onClick={() => load()}>
                Annuler
              </Button>
              <Button size="sm" onClick={() => load(true)}>
                Enregistrer
              </Button>
            </div>
          )}
          {saved?.config && !dirty && (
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
                  <Button disabled={!selected.length} onClick={run}>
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
