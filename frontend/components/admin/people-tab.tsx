'use client';
import {useState} from 'react';
import {formatBytes} from '../../lib/api';
import {createUser} from '../../lib/workflow';
import {
  getAdminPeople, invitePerson, setPersonEnabled, setPersonRole, signOutPerson, type AdminPeople, type AdminPerson,
} from '../../lib/admin';
import {formatDateTime, formatRelative, formatTokens} from '../account/format';
import {AdminSection, ConfirmButton, LoadState} from './parts';
import {useAdminAction, useAdminLoad} from './use-admin-load';

const ROLE_TEXT = {administrator: 'Administrator', investigator: 'Investigator'} as const;
const STATUS_TEXT: Record<string, string> = {
  FORCE_CHANGE_PASSWORD: 'Invited', CONFIRMED: 'Active', UNCONFIRMED: 'Unconfirmed', RESET_REQUIRED: 'Reset required',
  NOT_IN_DIRECTORY: 'Removed from directory', CONFIGURED: 'Configured account', ACTIVE: 'Active', DISABLED: 'Disabled',
};

type Filter = 'all' | 'administrator' | 'investigator' | 'disabled';

export function PeopleTab() {
  const {data, error, reload, setData} = useAdminLoad<AdminPeople>(getAdminPeople);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<{kind: 'ok' | 'error'; text: string} | null>(null);
  const run = useAdminAction();

  async function act(text: string, action: (token: string | null) => Promise<unknown>, update?: (person: AdminPerson) => AdminPerson, username?: string) {
    setNotice(null);
    const failed = await run(action);
    if (failed) { setNotice({kind: 'error', text: failed}); return; }
    setNotice({kind: 'ok', text});
    if (update && username) setData(current => current && {...current, people: current.people.map(person => person.username === username ? update(person) : person)});
  }

  return <div className="admin-stack">
    <LoadState data={data} error={error} reload={reload} label="people">{people => {
      const needle = query.trim().toLowerCase();
      const counts = {
        all: people.people.length,
        administrator: people.people.filter(person => person.role === 'administrator' && person.enabled).length,
        investigator: people.people.filter(person => person.role === 'investigator' && person.enabled).length,
        disabled: people.people.filter(person => !person.enabled).length,
      };
      const visible = people.people.filter(person =>
        (filter === 'all' || (filter === 'disabled' ? !person.enabled : person.enabled && person.role === filter)) &&
        (!needle || `${person.display_name} ${person.username} ${person.email ?? ''}`.toLowerCase().includes(needle)));
      const cognito = people.source === 'cognito';
      return <>
        <div className="work-toolbar admin-toolbar">
          <div className="work-queue-filters" role="group" aria-label="Filter people">
            {(['all', 'administrator', 'investigator', 'disabled'] as Filter[]).map(key => <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {key === 'all' ? 'Everyone' : key === 'disabled' ? 'Disabled' : `${ROLE_TEXT[key]}s`} <span>{counts[key]}</span>
            </button>)}
          </div>
          <input className="work-search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search name, username or email" aria-label="Search people"/>
          <button type="button" className="primary-button admin-inline-button" onClick={() => setAdding(open => !open)} aria-expanded={adding}>
            {cognito ? 'Invite person' : 'Add directory user'}
          </button>
        </div>

        {people.manage_error && <p className="settings-notice" role="alert">
          Showing people from DeepTrace records only. {people.manage_error} Grant the instance role the Cognito permissions listed in the deployment guide to manage access here.
        </p>}
        {notice && <p className={notice.kind === 'error' ? 'form-error' : 'admin-ok'} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</p>}
        {adding && (cognito
          ? <InviteForm onDone={person => { setAdding(false); setNotice({kind: 'ok', text: `Invitation emailed to ${person.email}.`}); reload(); }} onCancel={() => setAdding(false)}/>
          : <DirectoryForm onDone={username => { setAdding(false); setNotice({kind: 'ok', text: `Created ${username}.`}); reload(); }} onCancel={() => setAdding(false)}/>)}

        {visible.length === 0
          ? <section className="empty-panel work-empty"><h2>No matching people</h2><p>Adjust the search or filter.</p></section>
          : <div className="work-table admin-table admin-people">
            <div className="work-head"><span>Person</span><span>Role</span><span>Cases</span><span>Reviews</span><span>Assistant, 30d</span><span>Last active</span><span className="work-actions">Access</span></div>
            {visible.map(person => <PersonRow key={person.username} person={person} cognito={cognito} act={act}/>)}
          </div>}
        <p className="settings-muted admin-footnote">
          {cognito
            ? 'People and groups come from your Cognito user pool. Role changes take effect at each person’s next sign-in or token refresh. “Sign out everywhere” revokes their refresh tokens; an access token already issued stays valid until it expires (up to an hour).'
            : 'Environment accounts are set in deployment configuration and can’t be changed here.'}
        </p>
      </>;
    }}</LoadState>
  </div>;
}

function PersonRow({person, cognito, act}: {
  person: AdminPerson; cognito: boolean;
  act(text: string, action: (token: string | null) => Promise<unknown>, update?: (person: AdminPerson) => AdminPerson, username?: string): Promise<void>;
}) {
  const locked = !person.managed || person.is_self;
  const name = person.display_name;
  const status = person.status ? STATUS_TEXT[person.status] ?? person.status : null;
  return <div className={`work-row${person.enabled ? '' : ' admin-muted-row'}`}>
    <span className="admin-person">
      <span className="dash-avatar" aria-hidden="true">{initials(name)}</span>
      <span>
        <strong>{name}{person.is_self && <span className="settings-pill info">You</span>}</strong>
        <small>{person.username}{person.email && person.email !== person.username ? ` · ${person.email}` : ''}</small>
        {status && status !== 'Active' && <small className={`admin-status${person.enabled ? '' : ' off'}`}>{status}</small>}
      </span>
    </span>
    <span>
      {locked
        ? <span className={`workflow-badge admin-role ${person.role}`}>{ROLE_TEXT[person.role]}</span>
        : <select className="admin-select" aria-label={`Role for ${name}`} value={person.role}
          onChange={event => {
            const role = event.target.value as AdminPerson['role'];
            void act(`${name} is now ${ROLE_TEXT[role].toLowerCase()}.`, token => setPersonRole(token, person.username, role), current => ({...current, role}), person.username);
          }}>
          <option value="investigator">Investigator</option>
          <option value="administrator">Administrator</option>
        </select>}
    </span>
    <span title={`${person.open_cases} open, ${person.reported_cases} reported`}>{person.open_cases} open · {person.reported_cases} reported</span>
    <span>{person.reviews}</span>
    <span title={formatBytes(person.storage_bytes) + ' stored'}>{person.assistant_tokens_30d ? `${formatTokens(person.assistant_tokens_30d)} tokens` : '—'}</span>
    <span title={person.last_active ? formatDateTime(person.last_active) : undefined}>{person.last_active ? formatRelative(person.last_active) : 'Never'}</span>
    <span className="work-actions">
      {!locked && <>
        {cognito && person.enabled && <ConfirmButton label="Sign out" confirm="Confirm sign-out"
          onConfirm={() => void act(`${name} was signed out of every device.`, token => signOutPerson(token, person.username))}/>}
        <ConfirmButton label={person.enabled ? 'Disable' : 'Enable'} confirm={person.enabled ? 'Confirm disable' : 'Confirm enable'} danger={person.enabled}
          onConfirm={() => void act(person.enabled ? `${name} can no longer sign in.` : `${name} can sign in again.`,
            token => setPersonEnabled(token, person.username, !person.enabled), current => ({...current, enabled: !current.enabled}), person.username)}/>
      </>}
      {locked && !person.is_self && <small className="settings-muted">Managed elsewhere</small>}
    </span>
  </div>;
}

function initials(name: string) {
  const parts = name.trim().split(/[\s._@-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase();
}

function InviteForm({onDone, onCancel}: {onDone(person: AdminPerson): void; onCancel(): void}) {
  const run = useAdminAction();
  const [form, setForm] = useState({email: '', name: '', username: '', role: 'investigator' as AdminPerson['role']});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    let created: AdminPerson | null = null;
    const failed = await run(async token => {
      created = await invitePerson(token, {email: form.email.trim(), role: form.role, name: form.name.trim() || undefined, username: form.username.trim() || undefined});
    });
    setBusy(false);
    if (failed || !created) setError(failed || 'The invitation failed.');
    else onDone(created);
  }
  return <AdminSection title="Invite a person" description="Cognito emails them a temporary password. They choose their own at first sign-in.">
    <form className="profile-form admin-form" onSubmit={event => void submit(event)} aria-busy={busy}>
      <label>Work email<input type="email" required value={form.email} onChange={event => setForm({...form, email: event.target.value})} autoComplete="off"/></label>
      <label>Full name<input value={form.name} maxLength={80} onChange={event => setForm({...form, name: event.target.value})} autoComplete="off"/></label>
      <label>Username <small className="settings-hint">Optional. Defaults to the email address</small>
        <input value={form.username} maxLength={128} onChange={event => setForm({...form, username: event.target.value})} autoComplete="off"/></label>
      <label>Role<select className="admin-select" value={form.role} onChange={event => setForm({...form, role: event.target.value as AdminPerson['role']})}>
        <option value="investigator">Investigator</option><option value="administrator">Administrator</option>
      </select></label>
      <div className="profile-form-actions">
        <button className="primary-button" disabled={busy || !form.email.trim()}>{busy ? 'Sending…' : 'Send invitation'}</button>
        <button type="button" className="secondary-button" onClick={onCancel} disabled={busy}>Cancel</button>
        {error && <span className="profile-save-error" role="alert">{error}</span>}
      </div>
    </form>
  </AdminSection>;
}

function DirectoryForm({onDone, onCancel}: {onDone(username: string): void; onCancel(): void}) {
  const run = useAdminAction();
  const [form, setForm] = useState({username: '', password: '', role: 'investigator', display_name: ''});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    const failed = await run(token => createUser(form, token));
    setBusy(false);
    if (failed) setError(failed);
    else onDone(form.username);
  }
  return <AdminSection title="Add a directory user" description="For deployments that don’t use Cognito sign-in.">
    <form className="profile-form admin-form" onSubmit={event => void submit(event)} aria-busy={busy}>
      <label>Username<input value={form.username} onChange={event => setForm({...form, username: event.target.value})} required autoComplete="off"/></label>
      <label>Display name<input value={form.display_name} onChange={event => setForm({...form, display_name: event.target.value})}/></label>
      <label>Temporary password<input type="password" value={form.password} onChange={event => setForm({...form, password: event.target.value})} minLength={8} required autoComplete="new-password"/></label>
      <label>Role<select className="admin-select" value={form.role} onChange={event => setForm({...form, role: event.target.value})}>
        <option value="investigator">Investigator</option><option value="administrator">Administrator</option>
      </select></label>
      <div className="profile-form-actions">
        <button className="primary-button" disabled={busy}>{busy ? 'Creating…' : 'Create user'}</button>
        <button type="button" className="secondary-button" onClick={onCancel} disabled={busy}>Cancel</button>
        {error && <span className="profile-save-error" role="alert">{error}</span>}
      </div>
    </form>
  </AdminSection>;
}
