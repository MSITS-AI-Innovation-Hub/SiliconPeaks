'use client';
import Link from 'next/link';
import {ACTION_LABEL, type AccountOverview} from '../../lib/account';
import {formatCount, formatDateTime, formatRelative} from './format';

export function ActivitySection({overview}: {overview: AccountOverview}) {
  const {activity, recent_events: events} = overview;
  const tiles: [string, number, string?][] = [
    ['Open cases', activity.open_cases, '/queue/'],
    ['Reports created', activity.reported_cases, '/reports/'],
    ['Findings reviewed', activity.finding_reviews],
    ['Comments', activity.comments],
    ['Report edits', activity.report_edits],
  ];
  return <>
    <ul className="settings-tiles">
      {tiles.map(([label, value, href]) => <li key={label}>
        {href ? <Link href={href}><strong>{formatCount(value)}</strong><span>{label}</span></Link>
          : <div><strong>{formatCount(value)}</strong><span>{label}</span></div>}
      </li>)}
    </ul>
    <div className="settings-divider">
      <h3 className="settings-subhead">Recent activity</h3>
      {events.length === 0
        ? <p className="settings-muted">Nothing yet. Your uploads, reviews, comments and report changes will show here.</p>
        : <ol className="settings-events">
          {events.map(event => <li key={event.id}>
            <span className="settings-event-action">{ACTION_LABEL[event.action] ?? event.action.toLowerCase().replace(/_/g, ' ')}</span>
            <span className="settings-event-case">{event.analysis_id
              ? <Link href={`/analyses/${encodeURIComponent(event.analysis_id)}/`}>{event.analysis_title ?? 'Open case'}</Link>
              : <span className="settings-muted">Case no longer available</span>}</span>
            <time dateTime={event.timestamp} title={formatDateTime(event.timestamp)}>{formatRelative(event.timestamp)}</time>
          </li>)}
        </ol>}
    </div>
  </>;
}
