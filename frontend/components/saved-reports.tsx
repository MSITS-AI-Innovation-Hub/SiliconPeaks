'use client';

import {useEffect, useState} from 'react';
import {useConfirm} from './confirm-dialog';
import Link from 'next/link';
import {useRouter} from 'next/navigation';
import {deleteReport, listReports, type ReportSummary} from '../lib/api';
import {reopenCaseReport} from '../lib/workflow';
import {useAuth} from './auth';
import {TraceLoadingMark} from './trace/trace-mark';
import {DeleteAction, EditAction} from './row-actions';

export function SavedReports({pageControls}: {pageControls?: React.ReactNode} = {}) {
  const auth = useAuth();
  const confirm = useConfirm();
  const router = useRouter();
  const [items, setItems] = useState<ReportSummary[] | null>(null);
  const [error, setError] = useState('');

  function load() {
    if (!auth.token) return;
    listReports(auth.token).then(data => {
      setItems(data);
      setError('');
    }).catch(reason => {
      if (reason instanceof Error && reason.message === 'SESSION_EXPIRED') auth.expire();
      else setError('Could not load reports.');
    });
  }

  useEffect(() => {
    if (!auth.token) return;
    load();
    const timer = window.setInterval(load, 10000);
    const visible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [auth.token]);

  async function remove(item: ReportSummary) {
    if (!auth.token || !await confirm({title: `Delete report for ${item.filename}?`, message: 'The saved report and its PDF are removed. This cannot be undone.', confirmLabel: 'Delete report'})) return;
    try {
      await deleteReport(item.report_id, auth.token);
      setItems(current => current?.filter(entry => entry.report_id !== item.report_id) ?? []);
    } catch (reason) {
      if (reason instanceof Error && reason.message === 'SESSION_EXPIRED') auth.expire();
      else setError(reason instanceof Error ? reason.message : 'Could not delete report.');
    }
  }

  /** Reopen the report's case for edits and go to its report editor; the report leaves this list until created again. */
  async function edit(item: ReportSummary) {
    if (!item.analysis_id) return;
    try {
      await reopenCaseReport(item.analysis_id, auth.token);
      router.push(`/analyses/${item.analysis_id}/review`);
    } catch (reason) {
      if (reason instanceof Error && reason.message === 'SESSION_EXPIRED') auth.expire();
      else setError(reason instanceof Error ? reason.message : 'Could not reopen the report.');
    }
  }

  const administrator = auth.role === 'administrator';
  const newScreening = <Link className="primary-button" href="/detector">New screening</Link>;
  return <section className="reports-library" aria-labelledby="reports-title">
    <header className="reports-library-heading">
      <div><h1 id="reports-title" className="visually-hidden">Reports</h1>
        <p>{items ? `${items.length} created ${items.length === 1 ? 'report' : 'reports'}` : ''}</p>
      </div>
      <div className="reports-library-actions">
        {administrator && <button type="button" className="secondary-button" onClick={load}>Refresh</button>}
        {pageControls}
      </div>
    </header>
    {error ? <p className="form-error" role="alert">{error}</p>
      : items === null ? <section className="empty-panel" aria-live="polite"><TraceLoadingMark/><h2>Loading reports</h2></section>
      : !items.length ? <section className="empty-panel reports-library-empty">
        <h2>No reports yet</h2>
        <p>Reports appear here once you create them from a case. Cases still in screening stay in the Workspace.</p>
        {!administrator && newScreening}
      </section>
      : <ul className="reports-library-list">{items.map(item => <li key={item.report_id}>
        <Link className="reports-library-link" href={`/reports/${item.report_id}`}>
          <div>
            <strong>{item.filename}</strong>
            <p>{item.media_kind === 'video' ? 'Video' : item.media_kind === 'image' ? 'Image' : 'Audio'} · {new Date(item.generated_at).toLocaleDateString()}{administrator && item.owner && ` · ${item.owner}`}</p>
          </div>
        </Link>
        <span className="row-icon-actions">
          {!administrator && item.analysis_id && <EditAction label={`Edit report for ${item.filename}`} onClick={() => void edit(item)}/>}
          <DeleteAction label={`Delete report for ${item.filename}`} onClick={() => void remove(item)}/>
        </span>
      </li>)}</ul>}
  </section>;
}
