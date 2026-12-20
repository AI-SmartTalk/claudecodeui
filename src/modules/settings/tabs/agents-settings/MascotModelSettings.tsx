import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { MASCOT_MODEL_CHANGED_EVENT } from '@/shared/constants';
import type { LLMProvider, ProviderModelsDefinition } from '@/shared/types';

type Selection = { provider: LLMProvider; model: string };
type Props = { modelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>; loading: boolean };
const PROVIDERS: { id: LLMProvider; label: string }[] = [
  { id: 'claude', label: 'Claude (Anthropic)' },
  { id: 'codex', label: 'ChatGPT / Codex (OpenAI)' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'opencode', label: 'OpenCode' },
];

/** Used by Settings → Agents to choose the mascot independently from conversation defaults. */
export function MascotModelSettings({ modelCatalog, loading }: Props) {
  const { t } = useTranslation('settings');
  // Hold the persisted selection; failed saves leave the previous choice visible.
  const [selection, setSelection] = useState<Selection | null>(null);
  // Prevent conflicting writes while a provider/model selection is being persisted.
  const [saving, setSaving] = useState(false);
  // Display loading or saving failures next to the relevant controls.
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api.mascot.model().then(readApiJson<{ data: Selection }>).then((body) => {
      if (!cancelled) setSelection(body.data);
    }).catch((caught: unknown) => {
      if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
    });
    return () => { cancelled = true; };
  }, []);

  const save = async (provider: LLMProvider, model: string) => {
    setSaving(true);
    setError(null);
    try {
      const body = await readApiJson<{ data: Selection }>(await api.mascot.setModel(provider, model));
      setSelection(body.data);
      window.dispatchEvent(new Event(MASCOT_MODEL_CHANGED_EVENT));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };
  const options = selection ? modelCatalog[selection.provider]?.OPTIONS ?? [] : [];
  return (
    <section className="space-y-3 border-b border-border bg-muted/20 p-4 md:px-6" aria-label={t('mascotModel.title')}>
      <div>
        <h3 className="text-sm font-semibold">{t('mascotModel.title')}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{t('mascotModel.description')}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs font-medium">
          <span>{t('mascotModel.provider')}</span>
          <select className="h-10 w-full rounded-md border border-border bg-background px-2 text-sm" value={selection?.provider ?? ''} disabled={loading || saving || !selection} onChange={(event) => {
            const provider = event.target.value as LLMProvider;
            const model = modelCatalog[provider]?.DEFAULT;
            if (model) void save(provider, model);
          }}>
            {!selection && <option value="">…</option>}
            {PROVIDERS.map(({ id, label }) => <option key={id} value={id} disabled={!modelCatalog[id]?.OPTIONS.length}>{label}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-xs font-medium">
          <span>{t('mascotModel.model')}</span>
          <select className="h-10 w-full rounded-md border border-border bg-background px-2 text-sm" value={selection?.model ?? ''} disabled={loading || saving || !selection || !options.length} onChange={(event) => {
            if (selection) void save(selection.provider, event.target.value);
          }}>
            {!selection && <option value="">…</option>}
            {selection && !options.some((option) => option.value === selection.model) && <option value={selection.model}>{selection.model}</option>}
            {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
      </div>
      <p className="text-xs text-muted-foreground" role="status">{saving ? t('mascotModel.saving') : t('mascotModel.hint')}</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </section>
  );
}
