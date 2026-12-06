'use client';
import Link from 'next/link';
import {useConfirm} from '../confirm-dialog';
import {useState} from 'react';
import {formatBytes} from '../../lib/api';
import {deleteAnalysis, STATUS_LABEL, SCREENING_STATUS, REPORTED_STATUS} from '../../lib/workflow';
import {getAdminCases, getAdminPeople, reassignCase, type AdminCase, type AdminPeople} from '../../lib/admin';
import {formatDateTime} from '../account/format';
import {LoadState} from './parts';
import {useAdminAction, useAdminLoad} from './use-admin-load';

type Filter = 'all' | 'open' | 'reported' | 'stale' | 'unreviewed';
const STALE_DAYS = 7;
const FILTERS: [Filter, string, (item: AdminCase) => boolean][] = [
  ['all', 'All', () => true],
  ['open', 'Open', item => item.status === SCREENING_STATUS],
  ['reported', 'Reported', item => item.status === REPORTED_STATUS],
  ['stale', `Open ${STALE_DAYS}+ days`, item => item.status === SCREENING_STATUS && item.age_days >= STALE_DAYS],
  ['unreviewed', 'Unreviewed findings', item => item.status === SCREENING_STATUS && item.reviewed_count < item.finding_count],
];

export function CasesTab() {
  const confirm = useConfirm();
  const {data, error, reload, setData} = useAdminLoad<AdminCase[]>(getAdminCases);
  const people = useAdminLoad<AdminPeople>(getAdminPeople);
  const [filter, setFilter] = useState<Filter>('all');
  const [owner, setOwner] = useState('');
  const [query, setQuery] = useState('');
  const [moving, setMoving] = useState<string | null>(null);
  const [notice, setNotice] = useState<{kind: 'ok' | 'error'; text: string} | null>(null);
  const run = useAdminAction();

  async function remove(item: AdminCase) {
    const failed = await run(token => deleteAnalysis(item.id, token));
    if (failed) setNotice({kind: 'error', text: failed});
    else {
      setNotice({kind: 'ok', text: `Deleted ${item.title}.`});
      setData(current => current && current.filter(entry => entry.id !== item.id));
    }
  }

  return <div className="admin-stack">
    <LoadState data={data} error={error} reload={reload} label="cases">{cases => {
      const needle = query.trim().toLowerCase();
      const owners = [...new Set(cases.map(item => item.owner))].sort();
      const test = FILTERS.find(([key]) => key === filter)![2];
      const visible = cases.filter(item => test(item) && (!owner || item.owner === owner) &&
        (!needle || `${item.title} ${item.owner} ${item.id}`.toLowerCase().includes(needle)));
      const directory = [...new Set([...(people.data?.people.filter(person => person.enabled).map(person => person.username) ?? []), ...owners])].sort();
      return <>
        <div className="work-toolbar admin-toolbar">
          <div className="work-queue-filters" role="group" aria-label="Filter cases">
            {FILTERS.map(([key, label, match]) => <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {label} <span>{cases.filter(match).length}</span>
            </button>)}
          </div>
          <div className="admin-toolbar-end">
            <select className="admin-select" value={owner} onChange={event => setOwner(event.target.value)} aria-label="Owner">
              <option value="">All owners</option>
              {owners.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
            <input className="work-search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search cases" aria-label="Search cases"/>
          </div>
        </div>
        {notice && <p className={notice.kind === 'error' ? 'form-error' : 'admin-ok'} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</p>}
        {visible.length === 0
          ? <section className="empty-panel work-empty"><h2>No matching cases</h2><p>Adjust the filters or search.</p></section>
          : <div className="work-table admin-table admin-cases">
            <div className="work-head"><span>Case</span><span>Status</span><span>Owner</span><span>Review progress</span><span>Opened</span><span className="work-actions"><span className="visually-hidden">Actions</span></span></div>
            {visible.map(item => <div key={item.id} className="work-row">
              <span>
                <Link className="work-row-link" href={`/analyses/${encodeURIComponent(item.id)}/`}><strong>{item.title}</strong></Link>
                <small>{item.media_kind} · {formatBytes(item.size_bytes)}</small>
              </span>
              <span className={`workflow-badge ${item.status}`}>{STATUS_LABEL[item.status] ?? item.status}</span>
              <span>{moving === item.id
                ? <ReassignForm item={item} directory={directory} onCancel={() => setMoving(null)} onDone={(username, failed) => {
                  if (failed) { setNotice({kind: 'error', text: failed}); return; }
                  setMoving(null);
                  setNotice({kind: 'ok', text: `${item.title} now belongs to ${username}.`});
                  setData(current => current && current.map(entry => entry.id === item.id ? {...entry, owner: username} : entry));
                }} run={run}/>
                : item.owner}</span>
              <span><Progress done={item.reviewed_count} total={item.finding_count}/></span>
              <span title={formatDateTime(item.created_at)}>
                {new Date(item.created_at).toLocaleDateString()}
                {item.status === SCREENING_STATUS && item.age_days >= STALE_DAYS && <small className="admin-status">{item.age_days} days open</small>}
              </span>
              <span className="work-actions">
                {moving !== item.id && <button type="button" className="text-button" onClick={() => setMoving(item.id)} aria-label={`Reassign ${item.title}`}>Reassign</button>}
                <button type="button" className="text-button admin-danger" aria-label={`Delete ${item.title}`} onClick={() => void confirm({title: `Delete ${item.title}?`, message: `Owned by ${item.owner}. Its media, findings and report are removed. This cannot be undone.`, confirmLabel: 'Delete case'}).then(yes => { if (yes) void remove(item); })}>Delete</button>
              </span>
            </div>)}
          </div>}
        <p className="settings-muted admin-footnote">Showing {visible.length} of {cases.length} cases. Reassigning moves the case and its saved report to the new owner and is recorded in the audit log.</p>
      </>;
    }}</LoadState>
  </div>;
}

function Progress({done, total}: {done: number; total: number}) {
  if (!total) return <span className="settings-muted">No findings</span>;
  const percent = Math.round((done / total) * 100);
  return <span className="admin-progress" title={`${done} of ${total} findings reviewed`}>
    <span className="settings-meter-track"><span style={{width: `${percent}%`}}/></span>
    <small>{done}/{total}</small>
  </span>;
}

function ReassignForm({item, directory, onDone, onCancel, run}: {
  item: AdminCase; directory: string[]; onDone(username: string, failed: string): void; onCancel(): void;
  run: ReturnType<typeof useAdminAction>;
}) {
  const [username, setUsername] = useState('');
  const [busy, setBusy] = useState(false);
  const listId = `reassign-${item.id}`;
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    const target = username.trim();
    const failed = await run(token => reassignCase(token, item.id, target));
    setBusy(false);
    onDone(target, failed);
  }
  return <form className="admin-reassign" onSubmit={event => void submit(event)}>
    <input list={listId} value={username} onChange={event => setUsername(event.target.value)} placeholder="New owner" aria-label={`New owner for ${item.title}`} autoFocus required/>
    <datalist id={listId}>{directory.filter(name => name !== item.owner).map(name => <option key={name} value={name}/>)}</datalist>
    <button className="text-button" disabled={busy || !username.trim()}>{busy ? 'Moving…' : 'Move'}</button>
    <button type="button" className="text-button" onClick={onCancel} disabled={busy}>Cancel</button>
  </form>;
}
