'use client';
import {useEffect, useState} from 'react';
import {updateProfile} from '../lib/api';
import {ROLE_LABEL} from '../lib/workflow';
import {useAccount} from './account-context';
import {useAuth} from './auth';

/** Display name and job title, plus the read-only identity facts for the account. */
export function ProfileSection({email, emailVerified, memberSince}: {
  email?: string | null; emailVerified?: boolean; memberSince?: string | null;
}) {
  const auth = useAuth();
  const {profile, profileFailed, reloadProfile, setProfile} = useAccount();
  const [name, setName] = useState(profile?.display_name ?? '');
  const [title, setTitle] = useState(profile?.title ?? '');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');

  useEffect(() => {
    if (!profile) return;
    setName(profile.display_name);
    setTitle(profile.title);
  }, [profile]);

  const saving = saveState === 'saving';
  const dirty = profile && (name.trim() !== profile.display_name || title.trim() !== profile.title);

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!auth.token || !dirty || saving) return;
    setSaveState('saving');
    try {
      const item = await updateProfile({display_name: name.trim(), title: title.trim()}, auth.token);
      setProfile(item);
      setSaveState('saved');
    } catch (error) {
      if (error instanceof Error && error.message === 'SESSION_EXPIRED') auth.expire();
      setSaveState('failed');
    }
  }

  if (!profile && profileFailed) return <div className="profile-form-actions">
    <span role="alert">Couldn’t load your profile.</span>
    <button type="button" className="secondary-button" onClick={reloadProfile}>Try again</button>
  </div>;
  if (!profile) return <p className="profile-loading" role="status">Loading profile…</p>;
  return <>
    <form className="profile-form" onSubmit={event => void save(event)} aria-busy={saving}>
      <label>Display name
        <input value={name} onChange={event => { setName(event.target.value); setSaveState('idle'); }}
          required maxLength={80} autoComplete="name" disabled={saving}/>
      </label>
      <label>Job title
        <input value={title} onChange={event => { setTitle(event.target.value); setSaveState('idle'); }}
          required maxLength={80} autoComplete="organization-title" disabled={saving}/>
      </label>
      <div className="profile-form-actions">
        <button className="primary-button" disabled={!dirty || !name.trim() || !title.trim() || saving}>
          {saving ? 'Saving…' : 'Save changes'}
        </button>
        <span role="status">{saveState === 'saved' ? 'Changes saved' : ''}</span>
        {saveState === 'failed' && <span className="profile-save-error" role="alert">Couldn’t save changes. Try again.</span>}
      </div>
    </form>
    <dl className="profile-facts settings-divider">
      <div><dt>Username</dt><dd>{profile.username}</dd></div>
      <div><dt>Role</dt><dd>{ROLE_LABEL[profile.role] ?? profile.role}</dd></div>
      {email !== undefined && <div><dt>Email</dt><dd>
        {email ?? 'Not set'}
        {email && <span className={`settings-pill${emailVerified ? ' ok' : ''}`}>{emailVerified ? 'Verified' : 'Unverified'}</span>}
      </dd></div>}
      <div><dt>Member since</dt><dd>{memberSince ? new Date(memberSince).toLocaleDateString(undefined, {dateStyle: 'medium'}) : 'First upload pending'}</dd></div>
    </dl>
  </>;
}
