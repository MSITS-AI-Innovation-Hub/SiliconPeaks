'use client';
import {useState} from 'react';
import type {ReviewCheck} from '../lib/api';
import {clock} from '../lib/workflow';
import {flaggedFirst} from '../lib/report-presentation';
import {SubNav, SubSplit, type SubNavTone} from './workspace/sub-nav';

/**
 * Review checks that come from a model the investigator picked (e.g. SOFTNet micro-expression spotting).
 * They have no score, but they are listed with the models so every selected model shows up there.
 */
const MODEL_TECHNIQUES = new Set(['micro_expression']);
export const modelReviewChecks = (checks?: ReviewCheck[]) => (checks ?? []).filter(check => MODEL_TECHNIQUES.has(check.technique));
export const supplementaryChecks = (checks?: ReviewCheck[]) => (checks ?? []).filter(check => !MODEL_TECHNIQUES.has(check.technique));
/** Short model name for a model-backed check (its method reads e.g. "SOFTNet interval spotting"). */
export const checkModelName = (check: ReviewCheck) => check.method.replace(/\s+interval spotting$/i, '');

const display = (value: unknown) => typeof value === 'number' ? Number(value.toFixed(4)).toString() : String(value);

function CheckBody({check}: {check: ReviewCheck}) {
  return <>
    <p>{check.summary}</p>
    <dl className="report-facts"><div><dt>Method</dt><dd>{check.method}</dd></div><div><dt>Method version</dt><dd>{check.version}</dd></div>
      {Object.entries(check.measurements).map(([key,value]) => <div key={key}><dt>{key.replaceAll('_',' ')}</dt><dd>{typeof value === 'number' ? Number(value.toFixed(4)).toString() : value}</dd></div>)}
    </dl>
    {!!check.intervals.length && <div className="report-table-scroll"><table className="report-sample-table"><thead><tr><th scope="col">Start (s)</th><th scope="col">End (s)</th><th scope="col">Measurement</th></tr></thead><tbody>{check.intervals.map((item,index) => <tr key={index}>
      <td>{display(item.start_time ?? '—')}</td><td>{display(item.end_time ?? '—')}</td><td>{Object.entries(item).filter(([key]) => !['start_time','end_time'].includes(key)).map(([key,value]) => `${key.replaceAll('_',' ')}: ${display(value)}`).join('; ')}</td>
    </tr>)}</tbody></table></div>}
    <ul className="report-text-list">{check.limitations.map((item,index) => <li key={index}>{item}</li>)}</ul>
  </>;
}

export const CHECK_STATUS: Record<ReviewCheck['status'], string> = {
  measured: 'Measured', unavailable: 'Tool unavailable', error: 'Check failed', not_applicable: 'Not applicable',
};
const label = (key: string) => key.replaceAll('_', ' ');
const intervalText = (item: Record<string, unknown>) => Object.entries(item)
  .filter(([key]) => !['start_time', 'end_time'].includes(key)).map(([key, value]) => `${label(key)}: ${display(value)}`).join('; ');

function tone(check: ReviewCheck): SubNavTone {
  if (check.intervals.length) return 'lead';
  return check.status === 'measured' ? 'ok' : 'muted';
}

/** One supplementary check as a boxed card, matching the forensic check cards. */
export function CheckCard({check, onSeek, id = 'rc-body'}: {check: ReviewCheck; onSeek?: (time: number) => void; id?: string}) {
  const count = check.intervals.length;
  const stats = Object.entries(check.measurements);
  return <article id={id} className={`fx-check fx-card fx-${check.status}${count ? ' fx-has-leads' : ''}`} aria-labelledby={`rc-${check.technique}`}>
    <header className="fx-card-head">
      {/* The sub-navbar already names the check and shows its dot. */}
      <span className="fx-check-main">
        <h3 id={`rc-${check.technique}`} className="visually-hidden">{check.title}</h3>
        <span className="fx-headline">{check.summary}</span>
      </span>
      <span className="fx-check-meta">
        <span className="fx-state">{CHECK_STATUS[check.status]}</span>
      </span>
    </header>
    <div className="fx-check-body">
      {!!count && <ul className="fx-notices" aria-label={`${check.title} intervals`}>
        {check.intervals.map((item, row) => {
          const start = typeof item.start_time === 'number' ? item.start_time : null;
          const end = typeof item.end_time === 'number' ? item.end_time : null;
          const when = start == null ? null : end == null ? clock(start) : `${clock(start)}–${clock(end)}`;
          return <li key={row}>
            {when && (onSeek && start != null
              ? <button type="button" className="fx-time" onClick={() => onSeek(start)} aria-label={`Go to ${clock(start)}`}>{when}</button>
              : <span className="fx-time">{when}</span>)}
            <span className="forensic-chip">{intervalText(item) || 'Interval to review'}</span>
          </li>;
        })}
      </ul>}
      {!!stats.length && <dl className="fx-props">
        {stats.map(([key, value]) => <div key={key}><dt>{label(key)}</dt><dd>{display(value)}</dd></div>)}
      </dl>}
      <div className="fx-about">
        <p>{check.version} · {check.validated ? 'validated method' : 'not a validated classifier'}</p>
        <p className="rc-method">{check.method}</p>
        {!!check.limitations.length && <ul>{check.limitations.map((item, row) => <li key={row}>{item}</li>)}</ul>}
      </div>
    </div>
  </article>;
}

/**
 * Supplementary checks. `tabs` shows the shared sub-navbar with one check open at a time (workspace); the default is a document list (report).
 * `embedded` drops the visible heading and divider when the checks already sit under their own tab.
 */
export function ReviewChecks({checks: given, tabs = false, embedded = false, onSeek}: {
  checks?: ReviewCheck[]; tabs?: boolean; embedded?: boolean; onSeek?: (time: number) => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  if (!given?.length) return null;
  const checks = flaggedFirst(given, check => check.intervals.length > 0);
  if (tabs) {
    const current = checks.find(check => check.technique === picked) ?? checks.find(check => check.intervals.length) ?? checks[0];
    return <section className={`rc-tabs${embedded ? ' embedded' : ''}`} aria-labelledby="review-measurements-title">
      <h2 id="review-measurements-title" className={embedded ? 'visually-hidden' : 'rc-title'}>Supplementary analysis</h2>
      <SubSplit nav={<SubNav label="Choose a supplementary check" controls="rc-body" active={current.technique} onSelect={setPicked}
        items={checks.map(check => ({key: check.technique, label: check.title, tone: tone(check),
          badge: check.intervals.length ? String(check.intervals.length) : undefined,
          badgeLabel: check.intervals.length ? `${check.intervals.length} to review` : undefined,
          title: `${check.title} · ${CHECK_STATUS[check.status]}`}))}/>}>
        <CheckCard check={current} onSeek={onSeek}/>
      </SubSplit>
    </section>;
  }
  return <section className="report-panel" aria-labelledby="review-measurements-title">
    <header className="report-panel-heading"><h2 id="review-measurements-title">Supplementary analysis</h2></header>
    <div className="report-panel-body">
      {checks.map(check => <details className="report-detail" key={check.technique}>
        <summary>{check.title} · {check.status.replaceAll('_', ' ')}</summary>
        <CheckBody check={check}/>
      </details>)}
    </div>
  </section>;
}
