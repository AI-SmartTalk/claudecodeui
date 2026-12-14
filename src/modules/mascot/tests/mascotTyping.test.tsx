// @vitest-environment jsdom
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Mascot } from '@/modules/mascot/Mascot';

describe('Mascot typing reaction', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('hops and glances at the text when a character is typed in a field', () => {
    const { container } = render(<><input data-testid="field" /><Mascot mood="idle" /></>);
    const face = container.querySelector('g') as SVGGElement;
    act(() => { vi.advanceTimersByTime(2000); });
    const before = face.getAttribute('transform');
    const field = container.querySelector('input') as HTMLInputElement;
    act(() => {
      field.dispatchEvent(new Event('input', { bubbles: true }));
      vi.advanceTimersByTime(100);
    });
    expect(face.getAttribute('transform')).not.toBe(before);
  });
});
