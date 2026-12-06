'use client';
import Link from 'next/link';
import {useState} from 'react';
import {formatBytes} from '../../lib/api';
import {getAdminOverview, type AdminOverview, type PeriodDays} from '../../lib/admin';
import {formatCount, formatTokens} from '../account/format';
import {MiniBars, ShareBars} from './mini-bars';
import {AdminSection, LoadState, PeriodPicker} from './parts';
import {useAdminLoad} from './use-admin-load';

const DECISION_LABEL: Record<string, string> = {
  agree: 'Agreed with model', disagree: 'Disagreed', uncertain: 'Uncertain', needs_expert_review: 'Needs expert review',
};
const MEDIA_LABEL: Record<string, string> = {audio: 'Audio', video: 'Video', image: 'Image'};

function Delta({now, before, days}: {now: number; before: number; days: number}) {
  if (!before && !now) return <small className="admin-delta">No change vs previous {days} days</small>;
  if (!before) return <small className="admin-delta up">New this period</small>;
  const change = Math.round(((now - before) / before) * 100);
  const direction = change > 0 ? 'up' : change < 0 ? 'down' : '';
  return <small className={`admin-delta ${direction}`}>
    <span aria-hidden="true">{change > 0 ? '▲' : change < 0 ? '▼' : '■'}</span> {Math.abs(change)}% vs previous {days} days
  </small>;
}

export function OverviewTab({onOpenTab}: {onOpenTab(tab: string): void}) {
  const [days, setDays] = useState<PeriodDays>(30);
  const {data, error, reload} = useAdminLoad<AdminOverview>(token => getAdminOverview(token, days), days);
  return <div className="admin-stack">
    <div className="work-toolbar admin-toolbar">
      <PeriodPicker value={days} onChange={setDays}/>
    </div>
    <LoadState data={data} error={error} reload={reload} label="overview">{overview => <OverviewBody overview={overview} onOpenTab={onOpenTab}/>}</LoadState>
  </div>;
}

function OverviewBody({overview, onOpenTab}: {overview: AdminOverview; onOpenTab(tab: string): void}) {
  const {kpis, days} = overview;
  const tiles: {label: string; value: string; delta?: [number, number]; tab?: string}[] = [
    {label: 'Cases opened', value: formatCount(kpis.cases_opened), delta: [kpis.cases_opened, kpis.cases_opened_previous], tab: 'cases'},
    {label: 'Reports created', value: formatCount(kpis.reports_created), delta: [kpis.reports_created, kpis.reports_created_previous], tab: 'cases'},
    {label: 'Findings reviewed', value: formatCount(kpis.reviews), delta: [kpis.reviews, kpis.reviews_previous], tab: 'detectors'},
    {label: 'Active people', value: formatCount(kpis.active_users), delta: [kpis.active_users, kpis.active_users_previous], tab: 'people'},
  ];
  const facts: [string, string, string?][] = [
    ['Open cases', formatCount(kpis.cases_open)],
    ['Reported cases', formatCount(kpis.cases_reported)],
    ['Unreviewed findings in open cases', formatCount(kpis.findings_unreviewed_open)],
    ['Stored media', formatBytes(kpis.storage_bytes), `${formatCount(kpis.media_files)} files`],
    ['Assistant tokens, last 24h', formatTokens(kpis.assistant_tokens_24h),
      kpis.assistant_global_daily_tokens ? `of ${formatTokens(kpis.assistant_global_daily_tokens)} cap` : 'no global cap'],
  ];
  return <>
    <ul className="settings-tiles admin-kpis">
      {tiles.map(tile => <li key={tile.label}>
        <button type="button" onClick={() => tile.tab && onOpenTab(tile.tab)}>
          <span>{tile.label}</span>
          <strong>{tile.value}</strong>
          {tile.delta && <Delta now={tile.delta[0]} before={tile.delta[1]} days={days}/>}
        </button>
      </li>)}
    </ul>

    <div className="admin-grid">
      <AdminSection title="Activity" description="Daily counts across all investigators.">
        <div className="admin-multiples">
          <MiniBars caption="Cases opened" unit="cases" days={overview.daily.map(day => ({date: day.date, value: day.opened}))}/>
          <MiniBars caption="Reports created" unit="reports" days={overview.daily.map(day => ({date: day.date, value: day.reports}))}/>
          <MiniBars caption="Findings reviewed" unit="reviews" days={overview.daily.map(day => ({date: day.date, value: day.reviews}))}/>
        </div>
      </AdminSection>

      <AdminSection title="Needs attention" description="Open cases waiting a week or more, or with findings nobody has reviewed."
        action={<button type="button" className="text-button" onClick={() => onOpenTab('cases')}>All cases</button>}>
        {overview.attention.length === 0
          ? <p className="settings-muted">Nothing waiting. Every open case is recent and reviewed.</p>
          : <ul className="admin-attention">
            {overview.attention.map(item => <li key={item.id}>
              <Link href={`/analyses/${encodeURIComponent(item.id)}/`}><strong>{item.title}</strong></Link>
              <span>{item.owner}</span>
              <span className="admin-reasons">{item.reasons.map(reason => <span key={reason} className={`settings-pill${reason.startsWith('Open') ? '' : ' info'}`}>{reason}</span>)}</span>
            </li>)}
          </ul>}
      </AdminSection>

      <AdminSection title="Review decisions" description="How investigators judged model findings.">
        <ShareBars empty="No findings were reviewed in this period."
          items={Object.keys(DECISION_LABEL).map(key => ({label: DECISION_LABEL[key], value: overview.review_decisions[key] ?? 0}))}/>
      </AdminSection>

      <AdminSection title="Workload" description="Current totals.">
        <dl className="profile-facts admin-facts">
          {facts.map(([label, value, hint]) => <div key={label}><dt>{label}</dt><dd>{value}{hint && <small className="settings-hint">{hint}</small>}</dd></div>)}
        </dl>
        <h3 className="settings-subhead admin-subhead">Media submitted</h3>
        <ShareBars empty="No media uploaded yet."
          items={Object.entries(overview.media_mix).map(([kind, value]) => ({label: MEDIA_LABEL[kind] ?? kind, value}))}/>
      </AdminSection>
    </div>
  </>;
}
