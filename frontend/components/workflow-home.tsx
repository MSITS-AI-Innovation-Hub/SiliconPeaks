'use client';
import Link from 'next/link';
import {useConfirm} from './confirm-dialog';
import {useEffect, useState} from 'react';
import type {Role} from '../lib/api';
import {useAuth} from './auth';
import {usePageControls} from './dashboard-shell';
import {EMPTY_QUEUE} from './guide/tour-copy';
import {PageFrame} from './page-frame';
import {ModelInformation} from './model-information';
import {TraceLoadingMark} from './trace/trace-mark';
import {DeleteAction, EditAction} from './row-actions';
import {
  deleteAnalysis, getModelInfo, getQueue, STATUS_LABEL,
  type AnalysisSummary,
} from '../lib/workflow';

function useLoad<T>(loader: (token: string) => Promise<T>, token: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (!token) return;
    let active = true;
    loader(token).then(value => { if (active) setData(value); }).catch(reason => {
      if (active) setError(reason instanceof Error ? reason.message : 'Could not load this page.');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [loader, token]);
  return {data, error, loading};
}

export function QueueView() {
  const auth = useAuth();
  const controls = usePageControls();
  const {data, error, loading} = useLoad(getQueue, auth.token);
  if (loading) return <>{controls}<section className="empty-panel"><TraceLoadingMark/><h2>Loading workspace</h2></section></>;
  if (error || !data) return <>{controls}<section className="empty-panel"><h2>Workspace unavailable</h2><p>{error}</p></section></>;
  return <QueueContent data={data} role={auth.role} controls={controls}/>;
}

export function QueueContent({data: initial, role: _role, controls}: {data: AnalysisSummary[]; role: Role | null; controls?: React.ReactNode}) {
  const auth = useAuth();
  const confirm = useConfirm();
  const [data, setData] = useState(initial);
  const [query, setQuery] = useState('');
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [actionError, setActionError] = useState('');
  const needle = query.trim().toLowerCase();
  useEffect(() => setData(initial), [initial]);

  async function remove(item: AnalysisSummary) {
    if (!await confirm({title: `Delete ${item.title}?`, message: 'Its media, findings and draft report are removed from the workspace. This cannot be undone.', confirmLabel: 'Delete case'})) return;
    try {
      await deleteAnalysis(item.id, auth.token);
      setData(current => current.filter(entry => entry.id !== item.id));
      setActionError('');
    } catch (reason) {
      if (reason instanceof Error && reason.message === 'SESSION_EXPIRED') auth.expire();
      else setActionError(reason instanceof Error ? reason.message : 'Could not delete the case.');
    }
  }

  // The queue holds cases still in screening. A case leaves it when its investigator creates the report.
  const flaggedCount = data.filter(item => item.finding_count > 0).length;
  const visible = data.filter(item => (!flaggedOnly || item.finding_count > 0) &&
    (!needle || `${item.title} ${item.owner}`.toLowerCase().includes(needle)));
  return <PageFrame>
    <div className="work-toolbar work-queue-controls">
      <div className="work-queue-filters" role="group" aria-label="Filter cases">
        <button type="button" aria-pressed={!flaggedOnly} onClick={() => setFlaggedOnly(false)}>All cases <span>{data.length}</span></button>
        <button type="button" aria-pressed={flaggedOnly} onClick={() => setFlaggedOnly(true)}>With findings <span>{flaggedCount}</span></button>
      </div>
      <input className="work-search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search cases" aria-label="Search cases"/>
      {controls}
    </div>
    {actionError && <p className="form-error" role="alert">{actionError}</p>}
    {visible.length
      ? <div className="work-table">
        <div className="work-head"><span>Case</span><span>Status</span><span>Media</span><span>Findings</span><span>Owner</span><span>Opened</span><span className="work-actions"><span className="visually-hidden">Actions</span></span></div>
        {visible.map(item => <CaseRow key={item.id} item={item} onDelete={() => void remove(item)}/>)}
      </div>
      : <section className="empty-panel work-empty"><h2>{data.length ? 'No matching cases' : 'No open cases'}</h2><p>{data.length ? 'Adjust the search.' : EMPTY_QUEUE}</p>{!data.length && <Link className="primary-link" href="/detector">Start a scan</Link>}</section>}
  </PageFrame>;
}

function CaseRow({item, onDelete}: {item: AnalysisSummary; onDelete: () => void}) {
  // The title link stretches over the row, so the whole row still opens the case beside its own buttons.
  return <div className="work-row">
    <span><Link className="work-row-link" href={`/analyses/${item.id}`}><strong>{item.title}</strong></Link></span>
    <span className={`workflow-badge ${item.status}`}>{STATUS_LABEL[item.status] ?? item.status}</span>
    <span>{item.media_kind}</span>
    <span>{item.finding_count}</span>
    <span>{item.owner}</span>
    <span>{new Date(item.created_at).toLocaleDateString()}</span>
    <span className="work-actions">
      <EditAction label={`Edit ${item.title}`} href={`/analyses/${item.id}/review`}/>
      <DeleteAction label={`Delete ${item.title}`} onClick={onDelete}/>
    </span>
  </div>;
}

export function SettingsView() {
  const auth = useAuth();
  const controls = usePageControls();
  const {data, error, loading} = useLoad(getModelInfo, auth.token);
  if (loading) return <>{controls}<section className="empty-panel"><TraceLoadingMark/><h2>Loading model information</h2></section></>;
  if (error || !data) return <>{controls}<section className="empty-panel"><h2>Model information unavailable</h2><p>{error}</p></section></>;
  return <PageFrame>
    <ModelInformation data={data} controls={controls}/>
  </PageFrame>;
}
