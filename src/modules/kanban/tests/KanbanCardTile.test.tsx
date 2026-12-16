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
    render(<KanbanCardTile card={card} mergeState={null} onOpen={onOpen} onMove={vi.fn()} onSchedule={vi.fn()} selectionMode={false} selected={false} onToggleSelect={onToggleSelect} />);
    fireEvent.click(screen.getByText('Une carte'));
    expect(onOpen).toHaveBeenCalledOnce();
    expect(onToggleSelect).not.toHaveBeenCalled();
  });

  it('toggles the card instead of opening it in selection mode', () => {
    const onOpen = vi.fn();
    const onToggleSelect = vi.fn();
    render(<KanbanCardTile card={card} mergeState={null} onOpen={onOpen} onMove={vi.fn()} onSchedule={vi.fn()} selectionMode selected onToggleSelect={onToggleSelect} />);
    fireEvent.click(screen.getByText('Une carte'));
    expect(onToggleSelect).toHaveBeenCalledOnce();
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { pressed: true })).toBeTruthy();
  });
});

describe('KanbanCardTile schedule badge', () => {
  it('shows when the card is scheduled and opens the schedule dialog without opening the card', () => {
    const onOpen = vi.fn();
    const onSchedule = vi.fn();
    const scheduled = { ...card, column: 'backlog', scheduledAt: new Date(2026, 11, 18, 2, 0).toISOString() } as KanbanCard;
    render(<KanbanCardTile card={scheduled} mergeState={null} onOpen={onOpen} onMove={vi.fn()} onSchedule={onSchedule} selectionMode={false} selected={false} onToggleSelect={vi.fn()} />);
    const badge = screen.getByTestId('kanban-schedule-badge');
    expect(badge.textContent).toContain('🕑');
    expect(badge.textContent).toContain('2:00');
    fireEvent.click(badge);
    expect(onSchedule).toHaveBeenCalledOnce();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('is absent when the card is not scheduled', () => {
    render(<KanbanCardTile card={card} mergeState={null} onOpen={vi.fn()} onMove={vi.fn()} onSchedule={vi.fn()} selectionMode={false} selected={false} onToggleSelect={vi.fn()} />);
    expect(screen.queryByTestId('kanban-schedule-badge')).toBeNull();
  });
});
