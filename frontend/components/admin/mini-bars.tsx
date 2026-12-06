'use client';
import {formatCount} from '../account/format';

/**
 * One series of daily bars (shares the `.usage-chart` styles with Settings). One series means no
 * legend: the caption names it. Each bar has a hover tooltip; a visually hidden table carries the values.
 */
export function MiniBars({caption, total, days, format = formatCount, unit}: {
  caption: string; total?: string; days: {date: string; value: number; detail?: string}[];
  format?: (value: number) => string; unit: string;
}) {
  const peak = Math.max(...days.map(day => day.value), 1);
  const label = (date: string) => new Date(`${date}T00:00:00`).toLocaleDateString(undefined, {month: 'short', day: 'numeric'});
  return <figure className="usage-chart">
    <figcaption><span>{caption}</span>{total && <span>{total}</span>}</figcaption>
    <div className="usage-chart-plot" aria-hidden="true">
      <span className="usage-chart-peak">{format(peak)}</span>
      {days.map(day => <div key={day.date} className="usage-chart-bar">
        <span className={day.value ? undefined : 'empty'} style={{height: day.value ? `${Math.max(3, (day.value / peak) * 100)}%` : undefined}}/>
        <em role="tooltip">{label(day.date)}<br/>{formatCount(day.value)} {unit}{day.detail ? ` · ${day.detail}` : ''}</em>
      </div>)}
    </div>
    {days.length > 0 && <div className="usage-chart-axis" aria-hidden="true"><span>{label(days[0].date)}</span><span>{label(days[days.length - 1].date)}</span></div>}
    <table className="visually-hidden">
      <caption>{caption}</caption>
      <thead><tr><th>Date</th><th>{unit}</th></tr></thead>
      <tbody>{days.map(day => <tr key={day.date}><td>{day.date}</td><td>{day.value}</td></tr>)}</tbody>
    </table>
  </figure>;
}

/** Part-to-whole as labelled horizontal bars: names and values are always printed, so colour is never the only cue. */
export function ShareBars({items, empty}: {items: {label: string; value: number}[]; empty: string}) {
  const total = items.reduce((sum, item) => sum + item.value, 0);
  if (!total) return <p className="settings-muted">{empty}</p>;
  return <ul className="admin-share">
    {items.map(item => {
      const percent = Math.round((item.value / total) * 100);
      return <li key={item.label}>
        <span className="admin-share-label">{item.label}</span>
        <span className="admin-share-track"><span style={{width: `${Math.max(item.value ? 2 : 0, percent)}%`}}/></span>
        <span className="admin-share-value">{formatCount(item.value)} <small>{percent}%</small></span>
      </li>;
    })}
  </ul>;
}
