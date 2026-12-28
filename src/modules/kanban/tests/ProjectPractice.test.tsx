// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ProjectPractice } from '@/modules/kanban/ProjectPractice';
import type { KanbanCard } from '@/shared/types';
import { api } from '@/shared/api';

it('submits one batch and leaves each decision to its reviewer', async () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  const cards = ['alpha', 'beta'].map(id => ({ id, title: id, column: 'review' } as KanbanCard));
  vi.spyOn(api.kanban, 'practice').mockResolvedValue(Response.json({ data: { config: { mode: 'batch' }, raw: '{}' } }));
  const review = vi.spyOn(api.kanban, 'review').mockResolvedValue(Response.json({ data: [
    { id: 'alpha', status: 'pass', proof: 'ok', next: 'done' },
    { id: 'beta', status: 'fail', proof: 'broken', next: 'retry' },
  ] }));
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
