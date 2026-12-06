'use client';
import Link from 'next/link';
import {useState} from 'react';
import {ACTION_LABEL} from '../../lib/account';
import {downloadAuditCsv, getAdminAudit, type AdminAuditEvent, type AdminAuditPage, type AuditFilters} from '../../lib/admin';
import {formatDateTime} from '../account/format';
import {LoadState} from './parts';
import {useAdminAction, useAdminLoad} from './use-admin-load';

const PAGE = 50;
const EXTRA_LABELS: Record<string, string> = {
  CASE_REASSIGNED: 'Reassigned case', USER_ROLE_CHANGED: 'Changed role', USER_ENABLED: 'Enabled person',
  USER_DISABLED: 'Disabled person', USER_SIGNED_OUT: 'Signed person out', USER_INVITED: 'Invited person',
};
const label = (action: string) => ACTION_LABEL[action] ?? EXTRA_LABELS[action] ?? action.toLowerCase().replace(/_/g, ' ');

/** Turns a yyyy-mm-dd day from a date input into the UTC instant bounds the API filters on. */
function bounds(from: string, to: string): Pick<AuditFilters, 'since' | 'until'> {
  const out: Pick<AuditFilters, 'since' | 'until'> = {};
  if (from) out.since = new Date(`${from}T00:00:00`).toISOString();
  if (to) { const end = new Date(`${to}T00:00:00`); end.setDate(end.getDate() + 1); out.until = end.toISOString(); }
  return out;
}

export function AuditTab() {
  const [draft, setDraft] = useState({q: '', actor: '', action: '', from: '', to: ''});
  const [filters, setFilters] = useState<AuditFilters>({});
  const [offset, setOffset] = useState(0);
  const [exportError, setExportError] = useState('');
  const [exporting, setExporting] = useState(false);
  const run = useAdminAction();
  const key = JSON.stringify([filters, offset]);
  const {data, error, reload} = useAdminLoad<AdminAuditPage>(token => getAdminAudit(token, filters, offset, PAGE), key);

  function apply(next = draft) {
    setFilters({q: next.q.trim() || undefined, actor: next.actor || undefined, action: next.action || undefined, ...bounds(next.from, next.to)});
    setOffset(0);
  }
  function change(field: keyof typeof draft, value: string) {
    const next = {...draft, [field]: value};
    setDraft(next);
    if (field !== 'q') apply(next);
  }
  async function exportCsv() {
    setExporting(true);
    setExportError(await run(token => downloadAuditCsv(token, filters)));
    setExporting(false);
  }
  const active = Object.values(filters).some(Boolean);

  return <div className="admin-stack">
    <form className="work-toolbar admin-toolbar admin-audit-filters" onSubmit={event => { event.preventDefault(); apply(); }}>
      <input className="work-search" value={draft.q} onChange={event => setDraft({...draft, q: event.target.value})} placeholder="Search record ID or person, then press Enter" aria-label="Search audit log"/>
      <select className="admin-select" value={draft.actor} onChange={event => change('actor', event.target.value)} aria-label="Person">
        <option value="">Everyone</option>
        {data?.actors.map(actor => <option key={actor} value={actor}>{actor}</option>)}
      </select>
      <select className="admin-select" value={draft.action} onChange={event => change('action', event.target.value)} aria-label="Action">
        <option value="">All actions</option>
        {data?.actions.map(action => <option key={action} value={action}>{label(action)}</option>)}
      </select>
      <label className="admin-date">From<input type="date" value={draft.from} max={draft.to || undefined} onChange={event => change('from', event.target.value)}/></label>
      <label className="admin-date">To<input type="date" value={draft.to} min={draft.from || undefined} onChange={event => change('to', event.target.value)}/></label>
      {active && <button type="button" className="text-button" onClick={() => { const empty = {q: '', actor: '', action: '', from: '', to: ''}; setDraft(empty); apply(empty); }}>Clear</button>}
      <button type="button" className="secondary-button admin-inline-button" onClick={() => void exportCsv()} disabled={exporting}>{exporting ? 'Exporting…' : 'Export CSV'}</button>
    </form>
    {exportError && <p className="form-error" role="alert">{exportError}</p>}
    <LoadState data={data} error={error} reload={reload} label="the audit log">{page => page.events.length === 0
      ? <section className="empty-panel work-empty"><h2>No audit events</h2><p>{active ? 'No events match these filters.' : 'Uploads, reviews and report actions will appear here.'}</p></section>
      : <>
        <div className="work-table admin-table admin-audit">
          <div className="work-head"><span>When</span><span>Person</span><span>Action</span><span>Record</span><span>Details</span></div>
          {page.events.map(event => <AuditRow key={event.id} event={event}/>)}
        </div>
        <div className="admin-pager">
          <span className="settings-muted">{page.offset + 1}–{page.offset + page.events.length} of {page.total.toLocaleString()} events</span>
          <span className="settings-actions">
            <button type="button" className="secondary-button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Newer</button>
            <button type="button" className="secondary-button" disabled={offset + PAGE >= page.total} onClick={() => setOffset(offset + PAGE)}>Older</button>
          </span>
        </div>
        <p className="settings-muted admin-footnote">Times are in your local time zone; the CSV export uses UTC. Exports include up to 10,000 events matching the filters.</p>
      </>}
    </LoadState>
  </div>;
}

function AuditRow({event}: {event: AdminAuditEvent}) {
  const details = Object.entries(event.metadata).filter(([key]) => key !== 'analysis_id')
    .map(([key, value]) => `${key.replace(/_/g, ' ')}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`);
  return <div className="work-row">
    <span><time dateTime={event.timestamp}>{formatDateTime(event.timestamp)}</time></span>
    <span>{event.actor_id}</span>
    <span>{label(event.action)}</span>
    <span>{event.analysis_id && event.analysis_title
      ? <Link href={`/analyses/${encodeURIComponent(event.analysis_id)}/`}>{event.analysis_title}</Link>
      : <small title={event.entity_id}>{event.entity_type} · {event.entity_id.slice(0, 8)}</small>}</span>
    <span><small>{details.join(' · ') || '—'}</small></span>
  </div>;
}
