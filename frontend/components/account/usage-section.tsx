'use client';
import {formatBytes} from '../../lib/api';
import type {AccountOverview, UsageDay} from '../../lib/account';
import type {AssistantUsage} from '../../lib/workflow';
import {formatCount, formatDateTime, formatTokens} from './format';

const PROVIDER_LABEL: Record<string, string> = {rules: 'Built-in rules', gemini: 'Google Gemini', bedrock: 'Amazon Bedrock'};

function Meter({label, used, limit, format = formatCount}: {label: string; used: number; limit: number | null; format?: (value: number) => string}) {
  const percent = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const tone = percent >= 100 ? ' full' : percent >= 80 ? ' high' : '';
  return <div className="settings-meter">
    <div className="settings-meter-label">
      <span>{label}</span>
      <span><strong>{format(used)}</strong>{limit ? ` of ${format(limit)}` : ' · no limit'}</span>
    </div>
    {limit ? <div className={`settings-meter-track${tone}`} role="meter" aria-label={label}
      aria-valuemin={0} aria-valuemax={limit} aria-valuenow={Math.min(used, limit)} aria-valuetext={`${percent}% used`}>
      <span style={{width: `${percent}%`}}/>
    </div> : null}
  </div>;
}

/** Daily assistant tokens: one series, so no legend; the heading names it. Each bar has a hover/focus tooltip. */
function UsageChart({days}: {days: UsageDay[]}) {
  const peak = Math.max(...days.map(day => day.tokens), 1);
  const total = days.reduce((sum, day) => sum + day.tokens, 0);
  const label = (day: UsageDay) => new Date(`${day.date}T00:00:00`).toLocaleDateString(undefined, {month: 'short', day: 'numeric'});
  return <figure className="usage-chart">
    <figcaption>
      <span>Assistant tokens per day, last {days.length} days</span>
      <span>{formatTokens(total)} total</span>
    </figcaption>
    <div className="usage-chart-plot" aria-hidden="true">
      <span className="usage-chart-peak">{formatTokens(peak)}</span>
      {days.map(day => <div key={day.date} className="usage-chart-bar" tabIndex={-1}>
        <span className={day.tokens ? undefined : 'empty'} style={{height: day.tokens ? `${Math.max(3, (day.tokens / peak) * 100)}%` : undefined}}/>
        <em role="tooltip">{label(day)}<br/>{formatCount(day.tokens)} tokens · {day.messages} {day.messages === 1 ? 'question' : 'questions'}</em>
      </div>)}
    </div>
    <div className="usage-chart-axis" aria-hidden="true"><span>{label(days[0])}</span><span>{label(days[days.length - 1])}</span></div>
    <table className="visually-hidden">
      <caption>Assistant usage per day</caption>
      <thead><tr><th>Date</th><th>Questions</th><th>Tokens</th></tr></thead>
      <tbody>{days.map(day => <tr key={day.date}><td>{day.date}</td><td>{day.messages}</td><td>{day.tokens}</td></tr>)}</tbody>
    </table>
  </figure>;
}

export function UsageSection({overview, usage, history}: {
  overview: AccountOverview; usage: AssistantUsage | null; history: UsageDay[] | null;
}) {
  const {limits, activity} = overview;
  return <>
    <h3 className="settings-subhead">Case assistant</h3>
    {!limits.assistant_metered
      ? <p className="settings-muted">The assistant runs on the {PROVIDER_LABEL[limits.assistant_provider] ?? limits.assistant_provider} engine here, so there are no usage limits.</p>
      : <>
        <p className="settings-muted">
          {PROVIDER_LABEL[limits.assistant_provider] ?? limits.assistant_provider} · limits apply over a rolling 24 hours
          {limits.assistant_messages_per_minute ? `, and up to ${limits.assistant_messages_per_minute} questions a minute` : ''}.
        </p>
        {usage ? <div className="settings-meters">
          <Meter label="Questions" used={usage.messages_used} limit={usage.messages_limit}/>
          <Meter label="Tokens" used={usage.tokens_used} limit={usage.tokens_limit} format={formatTokens}/>
        </div> : <p className="profile-loading" role="status">Loading usage…</p>}
        {usage?.exhausted && <p className="settings-notice" role="status">Limit reached. You can ask again after {formatDateTime(usage.resets_at)}.</p>}
        {history && <UsageChart days={history}/>}
      </>}

    <div className="settings-divider">
      <h3 className="settings-subhead">Uploads and storage</h3>
      <dl className="profile-facts profile-facts-3">
        <div><dt>Largest upload</dt><dd>{limits.max_upload_mb} MB</dd></div>
        <div><dt>Video frames sampled</dt><dd>Up to {limits.max_frames}</dd></div>
        <div><dt>Your stored media</dt><dd>{formatBytes(activity.storage_bytes)} <small className="settings-hint">{activity.media_files} {activity.media_files === 1 ? 'file' : 'files'}</small></dd></div>
      </dl>
    </div>
  </>;
}
