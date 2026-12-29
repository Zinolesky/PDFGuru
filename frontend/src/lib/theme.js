import { useCallback, useEffect, useState } from 'react';

export const THEME_STORAGE_KEY = 'pdfguru_theme_v1';

export function getStoredThemePreference() {
  try {
    const val = localStorage.getItem(THEME_STORAGE_KEY);
    if (val === 'light' || val === 'dark' || val === 'system') return val;
  } catch {
    // ignore storage errors
  }
  return 'system';
}

export function resolveIsDark(pref) {
  if (pref === 'dark') return true;
  if (pref === 'light') return false;
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return false;
}

export function applyTheme(pref) {
  const normalized =
    pref === 'light' || pref === 'dark' || pref === 'system' ? pref : 'system';
  const isDark = resolveIsDark(normalized);

  try {
    localStorage.setItem(THEME_STORAGE_KEY, normalized);
  } catch {
    // ignore storage errors
  }

  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle('dark', isDark);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', isDark ? '#020617' : '#0f172a');
    }
  }

  return isDark;
}

export function useTheme() {
  const [themePref, setThemePrefState] = useState(() => getStoredThemePreference());
  const [isDark, setIsDark] = useState(() => resolveIsDark(getStoredThemePreference()));

  useEffect(() => {
    setIsDark(applyTheme(themePref));
  }, [themePref]);

  useEffect(() => {
    if (themePref !== 'system' || typeof window === 'undefined' || !window.matchMedia) {
      return undefined;
    }
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = () => {
      setIsDark(applyTheme('system'));
    };
    if (mq.addEventListener) {
      mq.addEventListener('change', handleChange);
      return () => mq.removeEventListener('change', handleChange);
    }
    mq.addListener(handleChange);
    return () => mq.removeListener(handleChange);
  }, [themePref]);

  const setThemePref = useCallback((nextPref) => {
    const normalized =
      nextPref === 'light' || nextPref === 'dark' || nextPref === 'system'
        ? nextPref
        : 'system';
    setThemePrefState(normalized);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemePrefState((prev) => (resolveIsDark(prev) ? 'light' : 'dark'));
  }, []);

  return { themePref, isDark, toggleTheme, setThemePref };
}
