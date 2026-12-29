// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ProjectPractice } from '@/modules/kanban/ProjectPractice';
import type { KanbanCard } from '@/shared/types';
import { api } from '@/shared/api';

it('submits one batch and leaves each decision to its reviewer', async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  const cards = ['alpha', 'beta'].map((id) => ({ id, title: id, column: 'review' }) as KanbanCard);
  vi.spyOn(api.kanban, 'practice').mockResolvedValue(Response.json({ data: { config: { mode: 'batch' }, raw: '{}' } }));
  const review = vi.spyOn(api.kanban, 'review').mockResolvedValue(
    Response.json({
      data: [
        { id: 'alpha', status: 'pass', proof: 'ok', next: 'done' },
        { id: 'beta', status: 'fail', proof: 'broken', next: 'retry' },
      ],
    }),
  );
  const move = vi.fn();
  render(<ProjectPractice projectId="p" cards={cards} move={move} openCard={vi.fn()} />);
  fireEvent.click(screen.getByTitle('Tests et mémoire'));
  fireEvent.click(await screen.findByText('alpha'));
  fireEvent.click(screen.getByText('beta'));
  fireEvent.click(screen.getByText('Lancer le lot · 2'));
  await screen.findByText('broken');
  expect(review).toHaveBeenCalledWith('p', ['alpha', 'beta'], '');
  expect(move).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Reprendre avec l’agent'));
  expect(move).toHaveBeenCalledWith('beta', 'in_progress');
});

it('saves independent test settings without dropping rules, lessons or the previous revision', async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  const config = {
    aiTest: true,
    mode: 'guided',
    rules: ['Conserver'],
    lessons: [{ context: 'Recherche', sources: ['a'] }],
  };
  const raw = JSON.stringify(config);
  const updated = { ...config, aiTest: false, mode: 'batch' };
  vi.spyOn(api.kanban, 'practice').mockResolvedValue(Response.json({ data: { config, raw } }));
  const save = vi
    .spyOn(api.kanban, 'savePractice')
    .mockResolvedValue(Response.json({ data: { config: updated, raw: JSON.stringify(updated) } }));
  render(<ProjectPractice projectId="p" cards={[]} move={vi.fn()} openCard={vi.fn()} />);
  fireEvent.click(screen.getByTitle('Tests et mémoire'));
  fireEvent.click(await screen.findByRole('switch'));
  fireEvent.click(screen.getByLabelText('Par lot'));
  expect(screen.queryByText('À tester · 0')).toBeNull();
  fireEvent.click(screen.getByText('Enregistrer'));
  await screen.findByText('À tester · 0');
  expect(save).toHaveBeenCalledWith('p', expect.any(String), raw);
  expect(JSON.parse(save.mock.calls[0][1])).toEqual(updated);
});

it('keeps an invalid project file editable until repaired', async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  vi.spyOn(api.kanban, 'practice').mockResolvedValue(Response.json({ data: { raw: '{', error: 'JSON invalide' } }));
  render(<ProjectPractice projectId="p" cards={[]} move={vi.fn()} openCard={vi.fn()} />);
  fireEvent.click(screen.getByTitle('Tests et mémoire'));
  await screen.findByText('JSON invalide');
  expect(screen.queryByRole('switch')).toBeNull();
  const editor = screen.getByLabelText('Configuration du projet');
  expect((editor as HTMLTextAreaElement).value).toBe('{');
  fireEvent.change(editor, { target: { value: '{}' } });
  expect(screen.getByRole('switch')).toBeTruthy();
});
