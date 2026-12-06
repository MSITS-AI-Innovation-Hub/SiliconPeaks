'use client';
import {useState} from 'react';
import {useAuth} from '../auth';
import {CognitoError, changePassword, globalSignOut, hasAccountScope, tokenTimes, type CognitoUser} from '../../lib/cognito';
import {formatDateTime} from './format';

const MIN_PASSWORD = 8;

export function SecuritySection({cognitoUser, cognitoError}: {cognitoUser: CognitoUser | null; cognitoError: string}) {
  const auth = useAuth();
  const cognito = auth.config.mode === 'cognito';
  const scoped = cognito && !!auth.token && hasAccountScope(auth.token);
  const times = tokenTimes(auth.token);

  return <>
    <dl className="profile-facts">
      <div><dt>Sign-in method</dt><dd>{cognito ? 'Single sign-on (Amazon Cognito)' : auth.config.enabled ? 'DeepTrace account' : 'Authentication disabled'}</dd></div>
      {cognito && <div><dt>Two-step verification</dt><dd>{
        !cognitoUser ? '—'
          : cognitoUser.mfaMethods.length
            ? <>On <span className="settings-pill ok">{cognitoUser.preferredMfa === 'SMS_MFA' ? 'Text message' : 'Authenticator app'}</span></>
            : 'Off'
      }</dd></div>}
      <div><dt>Signed in</dt><dd>{formatDateTime(times.issuedAt)}</dd></div>
      <div><dt>Session expires</dt><dd>{formatDateTime(times.expiresAt)}{cognito && <small className="settings-hint">Renews automatically while you work</small>}</dd></div>
      {times.groups.length > 0 && <div><dt>Groups</dt><dd>{times.groups.join(', ')}</dd></div>}
    </dl>

    <div className="settings-divider">
      <h3 className="settings-subhead">Password</h3>
      {!cognito
        ? <p className="settings-muted">This account’s password is set in the deployment configuration. Ask an administrator to change it.</p>
        : !scoped
          ? <div className="settings-notice" role="note">
              <p>Sign out and sign in again to change your password here. Your current session started before account management was turned on.</p>
              <button type="button" className="secondary-button" onClick={auth.signOut}>Sign out</button>
            </div>
          : <PasswordForm/>}
      {cognitoError && scoped && <p className="profile-save-error" role="alert">{cognitoError}</p>}
    </div>

    <div className="settings-divider settings-row">
      <div>
        <h3 className="settings-subhead">Sessions</h3>
        <p className="settings-muted">{cognito
          ? 'Sign out here, or end every session on all your devices.'
          : 'End this session on this browser.'}</p>
      </div>
      <div className="settings-actions">
        <button type="button" className="secondary-button" onClick={auth.signOut}>Sign out</button>
        {scoped && <SignOutEverywhere/>}
      </div>
    </div>
  </>;
}

function PasswordForm() {
  const auth = useAuth();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [error, setError] = useState('');

  const mismatch = confirm.length > 0 && next !== confirm;
  const reused = next.length > 0 && next === current;
  const ready = current && next.length >= MIN_PASSWORD && next === confirm && !reused && state !== 'saving';

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || !auth.token) return;
    setState('saving');
    setError('');
    try {
      await changePassword(auth.token, current, next);
      setCurrent(''); setNext(''); setConfirm('');
      setState('saved');
    } catch (reason) {
      setState('idle');
      if (reason instanceof CognitoError && reason.code === 'SessionEnded') { auth.expire(); return; }
      setError(reason instanceof Error ? reason.message : 'Could not change your password.');
    }
  }

  const reset = () => { setState('idle'); setError(''); };
  return <form className="profile-form settings-password" onSubmit={event => void submit(event)} aria-busy={state === 'saving'}>
    <label className="settings-span">Current password
      <input type="password" value={current} onChange={event => { setCurrent(event.target.value); reset(); }}
        autoComplete="current-password" required disabled={state === 'saving'}/>
    </label>
    <label>New password
      <input type="password" value={next} onChange={event => { setNext(event.target.value); reset(); }}
        autoComplete="new-password" required minLength={MIN_PASSWORD} disabled={state === 'saving'} aria-describedby="password-rules"/>
    </label>
    <label>Confirm new password
      <input type="password" value={confirm} onChange={event => { setConfirm(event.target.value); reset(); }}
        autoComplete="new-password" required disabled={state === 'saving'} aria-invalid={mismatch}/>
    </label>
    <p id="password-rules" className="settings-hint settings-span">
      At least {MIN_PASSWORD} characters. Your organization’s password policy may also require numbers, symbols, or mixed case.
    </p>
    <div className="profile-form-actions">
      <button className="primary-button" disabled={!ready}>{state === 'saving' ? 'Changing…' : 'Change password'}</button>
      <span role="status">{state === 'saved' ? 'Password changed' : ''}</span>
      {mismatch && <span className="profile-save-error">Passwords don’t match.</span>}
      {reused && <span className="profile-save-error">Choose a password different from your current one.</span>}
      {error && <span className="profile-save-error" role="alert">{error}</span>}
    </div>
  </form>;
}

function SignOutEverywhere() {
  const auth = useAuth();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function run() {
    if (!auth.token) return;
    setBusy(true);
    setError('');
    try {
      await globalSignOut(auth.token);
      auth.signOut();
    } catch (reason) {
      setBusy(false);
      setError(reason instanceof Error ? reason.message : 'Could not sign out of other devices.');
    }
  }

  if (!confirming) return <button type="button" className="secondary-button danger" onClick={() => setConfirming(true)}>Sign out everywhere</button>;
  return <span className="settings-confirm" role="group" aria-label="Confirm sign out everywhere">
    <button type="button" className="primary-button danger" onClick={() => void run()} disabled={busy}>{busy ? 'Signing out…' : 'Confirm'}</button>
    <button type="button" className="secondary-button" onClick={() => setConfirming(false)} disabled={busy}>Cancel</button>
    {error && <span className="profile-save-error" role="alert">{error}</span>}
  </span>;
}
