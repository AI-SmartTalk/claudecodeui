import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MascotModelSettings } from '@/modules/settings/tabs/agents-settings/MascotModelSettings';
import { api } from '@/shared/api';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/api', () => ({
  api: { mascot: { model: vi.fn(), setModel: vi.fn() } },
  readApiJson: async (response: Response) => {
    const body = await response.json();
    if (!response.ok) throw new Error(body.error);
    return body;
  },
}));
const catalog = {
  claude: { DEFAULT: 'opus', OPTIONS: [{ value: 'opus', label: 'Opus' }] },
  codex: { DEFAULT: 'gpt-6.2-sol', OPTIONS: [{ value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }, { value: 'gpt-6-luna', label: 'GPT-6 Luna' }] },
};
const response = (provider: string, model: string) => new Response(JSON.stringify({ data: { provider, model } }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('mascot provider and model settings', () => {
  it('loads the persisted provider then saves both fields when switching provider and model', async () => {
    vi.mocked(api.mascot.model).mockResolvedValue(response('claude', 'opus'));
    vi.mocked(api.mascot.setModel).mockImplementation(async (provider, model) => response(provider, model));
    render(<MascotModelSettings modelCatalog={catalog} loading={false} />);
    await waitFor(() => expect(screen.getByLabelText('mascotModel.provider')).toHaveProperty('value', 'claude'));
    fireEvent.change(screen.getByLabelText('mascotModel.provider'), { target: { value: 'codex' } });
    await waitFor(() => expect(screen.getByLabelText('mascotModel.model')).toHaveProperty('value', 'gpt-6.2-sol'));
    expect(api.mascot.setModel).toHaveBeenLastCalledWith('codex', 'gpt-6.2-sol');
    fireEvent.change(screen.getByLabelText('mascotModel.model'), { target: { value: 'gpt-6-luna' } });
    await waitFor(() => expect(screen.getByLabelText('mascotModel.model')).toHaveProperty('value', 'gpt-6-luna'));
    expect(api.mascot.setModel).toHaveBeenLastCalledWith('codex', 'gpt-6-luna');
  });

  it('retains the saved choice and displays a failed save', async () => {
    vi.mocked(api.mascot.model).mockResolvedValue(response('claude', 'opus'));
    vi.mocked(api.mascot.setModel).mockRejectedValue(new Error('Impossible de sauvegarder'));
    render(<MascotModelSettings modelCatalog={catalog} loading={false} />);
    await waitFor(() => expect(screen.getByLabelText('mascotModel.provider')).toHaveProperty('value', 'claude'));
    fireEvent.change(screen.getByLabelText('mascotModel.provider'), { target: { value: 'codex' } });
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Impossible de sauvegarder');
    expect(screen.getByLabelText('mascotModel.provider')).toHaveProperty('value', 'claude');
  });
});
