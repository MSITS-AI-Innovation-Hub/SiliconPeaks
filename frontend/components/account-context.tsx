'use client';
import {createContext, useCallback, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {useAuth} from './auth';
import {getProfile, type Profile} from '../lib/api';
import {DEFAULT_PREFERENCES, getPreferences, savePreferences, type Preferences, type ThemeChoice} from '../lib/account';

/**
 * The signed-in user's preferences and profile. Preferences live on the server so they follow the user
 * across browsers; localStorage keeps a copy so the next page load applies them before the API answers.
 * The older per-feature keys (theme, sidebar, assistant) are still written, because the theme script runs
 * before React and reads only its own key.
 */

export const THEME_KEY = 'deeptrace-theme';
export const SIDEBAR_KEY = 'deeptrace.dashboard.sidebar';
export const ASSISTANT_LAYOUT_KEY = 'deeptrace-assistant';
const CACHE_KEY = 'deeptrace-preferences';

function systemTheme(): 'light' | 'dark' {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyTheme(choice: ThemeChoice) {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = choice === 'system' ? systemTheme() : choice;
  try {
    if (choice === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, choice);
  } catch { /* not persisted */ }
}

function mirror(preferences: Preferences) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(preferences));
    localStorage.setItem(SIDEBAR_KEY, preferences.sidebar_collapsed ? 'collapsed' : 'expanded');
    const layout = JSON.parse(localStorage.getItem(ASSISTANT_LAYOUT_KEY) ?? '{}');
    localStorage.setItem(ASSISTANT_LAYOUT_KEY, JSON.stringify({...layout, open: preferences.assistant_open}));
  } catch { /* not persisted */ }
}

function cached(): Preferences | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? {...DEFAULT_PREFERENCES, ...JSON.parse(raw)} : null;
  } catch { return null; }
}

/** Settings this browser had before preferences moved to the server, so the first sync does not reset them. */
function legacy(): Partial<Preferences> {
  const found: Partial<Preferences> = {};
  try {
    const theme = localStorage.getItem(THEME_KEY);
    if (theme === 'light' || theme === 'dark') found.theme = theme;
    if (localStorage.getItem(SIDEBAR_KEY) === 'collapsed') found.sidebar_collapsed = true;
    if (JSON.parse(localStorage.getItem(ASSISTANT_LAYOUT_KEY) ?? '{}').open === true) found.assistant_open = true;
  } catch { /* nothing to carry over */ }
  return found;
}

const isDefault = (preferences: Preferences) =>
  (Object.keys(DEFAULT_PREFERENCES) as (keyof Preferences)[]).every(key => preferences[key] === DEFAULT_PREFERENCES[key]);

export interface AccountContextValue {
  preferences: Preferences;
  /** False until the server copy has loaded (the cached or default values are shown meanwhile). */
  synced: boolean;
  updatePreferences(update: Partial<Preferences>): Promise<void>;
  profile: Profile | null;
  profileFailed: boolean;
  reloadProfile(): void;
  setProfile(profile: Profile): void;
}

const noop = async () => {};
const FALLBACK: AccountContextValue = {
  preferences: DEFAULT_PREFERENCES, synced: false, updatePreferences: noop, profile: null, profileFailed: false, reloadProfile: () => {}, setProfile: () => {},
};
const Context = createContext<AccountContextValue>(FALLBACK);

/** Works without a provider (inert defaults), so components using it still render in isolation and in tests. */
export const useAccount = () => useContext(Context);

export function AccountProvider({children}: {children: React.ReactNode}) {
  const auth = useAuth();
  const [preferences, setPreferences] = useState<Preferences>(DEFAULT_PREFERENCES);
  const [synced, setSynced] = useState(false);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [profileFailed, setProfileFailed] = useState(false);
  const [profileAttempt, setProfileAttempt] = useState(0);
  const token = useRef(auth.token);
  token.current = auth.token;
  const current = useRef(preferences);
  current.current = preferences;

  useEffect(() => {
    const saved = cached();
    if (saved) setPreferences(saved);
  }, []);

  useEffect(() => {
    setSynced(false);
    if (!auth.token) return;
    let active = true;
    const hadCache = cached() !== null;
    getPreferences(auth.token).then(async server => {
      let next = server;
      const carried = legacy();
      if (!hadCache && isDefault(server) && Object.keys(carried).length) {
        next = await savePreferences(carried, auth.token).catch(() => ({...server, ...carried}));
      }
      if (!active) return;
      setPreferences(next);
      mirror(next);
      applyTheme(next.theme);
      setSynced(true);
    }).catch(() => { /* keep cached values; the page still works */ });
    return () => { active = false; };
  }, [auth.token]);

  useEffect(() => {
    setProfile(null);
    setProfileFailed(false);
    if (!auth.token) return;
    let active = true;
    getProfile(auth.token).then(item => { if (active) setProfile(item); }, () => { if (active) setProfileFailed(true); });
    return () => { active = false; };
  }, [auth.token, profileAttempt]);
  const reloadProfile = useCallback(() => setProfileAttempt(n => n + 1), []);

  // "System" follows the operating system while the page is open.
  useEffect(() => {
    if (preferences.theme !== 'system' || !window.matchMedia) return;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const follow = () => applyTheme('system');
    query.addEventListener?.('change', follow);
    return () => query.removeEventListener?.('change', follow);
  }, [preferences.theme]);

  const updatePreferences = useCallback(async (update: Partial<Preferences>) => {
    const next = {...current.current, ...update};
    current.current = next;
    setPreferences(next);
    mirror(next);
    if (update.theme) applyTheme(update.theme);
    if (!token.current) return;
    await savePreferences(update, token.current);
  }, []);

  const value = useMemo(() => ({preferences, synced, updatePreferences, profile, profileFailed, reloadProfile, setProfile}),
    [preferences, synced, updatePreferences, profile, profileFailed, reloadProfile]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
