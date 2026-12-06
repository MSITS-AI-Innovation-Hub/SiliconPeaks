'use client';
import {getAdminDetectors, type AdminDetector} from '../../lib/admin';
import {formatCount, formatRelative} from '../account/format';
import {LoadState} from './parts';
import {useAdminLoad} from './use-admin-load';

/** Agreement needs enough reviews to mean anything; below this the rate is shown but marked as early. */
const MIN_REVIEWS = 10;

export function DetectorsTab() {
  const {data, error, reload} = useAdminLoad<AdminDetector[]>(getAdminDetectors);
  return <div className="admin-stack">
    <LoadState data={data} error={error} reload={reload} label="detectors">{rows => rows.length === 0
      ? <section className="empty-panel work-empty"><h2>No detector runs yet</h2><p>Runs appear here after the first analysis.</p></section>
      : <>
        <div className="work-table admin-table admin-detectors">
          <div className="work-head"><span>Detector</span><span>Runs</span><span>Reliability</span><span>Findings</span><span>Reviewed</span><span>Investigators disagreed</span><span>Last run</span></div>
          {rows.map(row => {
            const reliability = row.runs ? Math.round((row.functional / row.runs) * 100) : 0;
            return <div key={row.model_name} className="work-row">
              <span><strong>{row.model_name}</strong><small>{row.modality}{row.versions.length ? ` · ${row.versions.join(', ')}` : ''}</small></span>
              <span>{formatCount(row.runs)}</span>
              <span title={`${row.functional} scored · ${row.unavailable} unavailable · ${row.errors} errors`}>
                <span className={`workflow-badge admin-health ${row.errors ? 'bad' : reliability < 90 ? 'warn' : 'ok'}`}>{reliability}% scored</span>
                {(row.errors > 0 || row.unavailable > 0) && <small>{row.errors} errors · {row.unavailable} unavailable</small>}
              </span>
              <span>{formatCount(row.findings)}</span>
              <span>{row.findings ? `${row.reviewed} (${Math.round((row.reviewed / row.findings) * 100)}%)` : '—'}</span>
              <span>{row.disagreement_rate == null ? '—' : <>
                {Math.round(row.disagreement_rate * 100)}%
                <small>{row.disagree} of {row.reviewed}{row.reviewed < MIN_REVIEWS ? ' · too few to judge' : ''}</small>
              </>}</span>
              <span>{row.last_run ? formatRelative(row.last_run) : '—'}</span>
            </div>;
          })}
        </div>
        <p className="settings-muted admin-footnote">
          “Scored” means the detector ran and produced a score. A high disagreement rate means investigators often rejected that detector’s findings. Read it as a reason to look at calibration, not as a measured error rate.
        </p>
      </>}
    </LoadState>
  </div>;
}
