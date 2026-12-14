import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import React from 'react';
import { beforeEach, test } from 'vitest';

import { ThemeProvider, useTheme } from '@/shared/context/ThemeContext';
import {
  readUserPreference,
  resetUserPreferences,
  writeUserPreference,
} from '@/shared/userSettings';

/**
 * The theme is stored server-side, so the provider has to distinguish a theme
 * the user picked from one this device merely started on. Persisting the
 * latter — which an effect keyed on the state does, on mount, before the stored
 * theme has been fetched — writes a device's system default over the user's
 * real choice on every other device.
 */

const wrapper = ({ children }: { children: React.ReactNode }) =>
  React.createElement(ThemeProvider, null, children);

beforeEach(() => {
  localStorage.clear();
  // The preference store is a module-level singleton, so its in-memory copy
  // outlives localStorage.clear() and would leak one test's writes into the next.
  resetUserPreferences();
  document.documentElement.classList.remove('dark');
  document.documentElement.removeAttribute('data-accent');
});

test('mounting stores no theme for a user who has never chosen one', () => {
  renderHook(() => useTheme(), { wrapper });

  assert.equal(
    readUserPreference<unknown>('theme', null),
    null,
    'a device must not record the theme it happened to start on',
  );
});

test('mounting does not overwrite the stored theme', () => {
  writeUserPreference('theme', 'dark');

  renderHook(() => useTheme(), { wrapper });

  assert.equal(readUserPreference('theme', null), 'dark');
});

test('a stored theme is applied on the first render', () => {
  writeUserPreference('theme', 'dark');

  const { result } = renderHook(() => useTheme(), { wrapper });

  assert.equal(result.current.isDarkMode, true);
  assert.ok(document.documentElement.classList.contains('dark'));
});

test('toggling stores the theme the user picked', () => {
  const { result } = renderHook(() => useTheme(), { wrapper });
  assert.equal(result.current.isDarkMode, false);

  act(() => {
    result.current.toggleDarkMode();
  });

  assert.equal(result.current.isDarkMode, true);
  assert.equal(readUserPreference('theme', null), 'dark');
  assert.ok(document.documentElement.classList.contains('dark'));
});

test('a theme arriving from the store is applied without being written back', () => {
  const { result } = renderHook(() => useTheme(), { wrapper });

  act(() => {
    // Stands in for a hydrate delivering the theme chosen on another device.
    writeUserPreference('theme', 'dark');
  });

  assert.equal(result.current.isDarkMode, true);
  assert.equal(readUserPreference('theme', null), 'dark');
});

test('an unset accent leaves the default palette and stores nothing', () => {
  const { result } = renderHook(() => useTheme(), { wrapper });

  assert.equal(result.current.accentTheme, null);
  assert.equal(document.documentElement.hasAttribute('data-accent'), false);
  assert.equal(readUserPreference<unknown>('accentTheme', null), null);
});

test('choosing an accent applies data-accent immediately and persists accentTheme', () => {
  const { result } = renderHook(() => useTheme(), { wrapper });

  act(() => result.current.setAccentTheme('ocean'));

  assert.equal(result.current.accentTheme, 'ocean');
  assert.equal(document.documentElement.getAttribute('data-accent'), 'ocean');
  assert.equal(readUserPreference('accentTheme', null), 'ocean');
  assert.equal(JSON.parse(localStorage.getItem('user-preferences') ?? '{}').accentTheme, 'ocean');
});

test('a stored accent is applied on the first render, and null restores the default', () => {
  writeUserPreference('accentTheme', 'rose');

  const { result } = renderHook(() => useTheme(), { wrapper });
  assert.equal(document.documentElement.getAttribute('data-accent'), 'rose');

  act(() => result.current.setAccentTheme(null));
  assert.equal(document.documentElement.hasAttribute('data-accent'), false);
  assert.equal(readUserPreference('accentTheme', null), null);
});

test('an unknown stored accent is ignored rather than written to the DOM', () => {
  writeUserPreference('accentTheme', 'neon');

  renderHook(() => useTheme(), { wrapper });

  assert.equal(document.documentElement.hasAttribute('data-accent'), false);
});
