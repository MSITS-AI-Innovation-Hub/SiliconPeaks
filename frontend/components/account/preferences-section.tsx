'use client';
import {useState} from 'react';
import {useAccount} from '../account-context';
import {useAuth} from '../auth';
import {clearTourSeen, TOURS, userKeyFromToken, type TourId} from '../guide/tour-copy';
import type {MediaTabChoice, Preferences, ThemeChoice} from '../../lib/account';

const THEMES: [ThemeChoice, string][] = [['light', 'Light'], ['dark', 'Dark'], ['system', 'Match system']];
const TABS: [MediaTabChoice, string][] = [['audio', 'Audio'], ['video', 'Video'], ['image', 'Image']];

export function PreferencesSection() {
  const auth = useAuth();
  const {preferences, updatePreferences} = useAccount();
  const [status, setStatus] = useState<'' | 'saved' | 'failed'>('');
  const [toursReset, setToursReset] = useState(false);

  function set(update: Partial<Preferences>) {
    setStatus('');
    updatePreferences(update).then(() => setStatus('saved'), error => {
      if (error instanceof Error && error.message === 'SESSION_EXPIRED') auth.expire();
      setStatus('failed');
    });
  }

  function resetTours() {
    const key = userKeyFromToken(auth.token);
    try { (Object.keys(TOURS) as TourId[]).forEach(id => clearTourSeen(key, id)); } catch { /* storage blocked */ }
    setToursReset(true);
  }

  return <>
    <fieldset className="settings-field">
      <legend>Appearance</legend>
      <div className="settings-segmented" role="radiogroup" aria-label="Theme">
        {THEMES.map(([value, label]) => <label key={value} className={preferences.theme === value ? 'active' : undefined}>
          <input type="radio" name="theme" value={value} checked={preferences.theme === value} onChange={() => set({theme: value})}/>
          {label}
        </label>)}
      </div>
    </fieldset>

    <fieldset className="settings-field">
      <legend>Workspace</legend>
      <label className="settings-select">
        <span>New analysis opens on<small>The media tab selected when you start an analysis</small></span>
        <select value={preferences.default_media_tab} onChange={event => set({default_media_tab: event.target.value as MediaTabChoice})}>
          {TABS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
    </fieldset>

    <fieldset className="settings-field">
      <legend>Guided tours</legend>
      <div className="settings-row">
        <p className="settings-muted">Show the walkthroughs again on the analysis, case and report pages.</p>
        <button type="button" className="secondary-button" onClick={resetTours} disabled={toursReset}>{toursReset ? 'Tours reset' : 'Reset tours'}</button>
      </div>
    </fieldset>

    <p className="settings-save-status" role="status">
      {status === 'saved' ? 'Preferences saved to your account' : ''}
      {status === 'failed' && <span className="profile-save-error">Saved on this browser only. Couldn’t reach the server.</span>}
    </p>
  </>;
}
