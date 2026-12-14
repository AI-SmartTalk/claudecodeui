// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import KanbanCardTile from '@/modules/kanban/KanbanCardTile';
import type { KanbanCard } from '@/shared/types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key, i18n: { language: 'en' } }),
}));
vi.mock('@/modules/mascot', () => ({ Mascot: () => null }));

const card = {
  id: 'c1', projectId: 'p', title: 'Une carte', description: '', column: 'todo', position: 1, provider: 'claude', model: null,
  attachments: [], agentStatus: 'idle', agentError: null, sessions: [], activeSessionId: null, commentCount: 0,
  external: null, latestAgentReply: null, workBranch: null, mergeTarget: null, mergeStatus: null,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
} as unknown as KanbanCard;

describe('KanbanCardTile selection mode', () => {
  it('opens the card on click outside selection mode', () => {
    const onOpen = vi.fn();
    const onToggleSelect = vi.fn();
    render(<KanbanCardTile card={card} mergeState={null} onOpen={onOpen} onMove={vi.fn()} selectionMode={false} selected={false} onToggleSelect={onToggleSelect} />);
    fireEvent.click(screen.getByText('Une carte'));
    expect(onOpen).toHaveBeenCalledOnce();
    expect(onToggleSelect).not.toHaveBeenCalled();
  });

  it('toggles the card instead of opening it in selection mode', () => {
    const onOpen = vi.fn();
    const onToggleSelect = vi.fn();
    render(<KanbanCardTile card={card} mergeState={null} onOpen={onOpen} onMove={vi.fn()} selectionMode selected onToggleSelect={onToggleSelect} />);
    fireEvent.click(screen.getByText('Une carte'));
    expect(onToggleSelect).toHaveBeenCalledOnce();
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { pressed: true })).toBeTruthy();
  });
});
