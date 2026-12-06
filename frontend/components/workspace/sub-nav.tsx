'use client';

import type {ReactNode} from 'react';

/**
 * How a sub-nav item reads before it is opened. `flag` = a detector flagged (models only),
 * `lead` = neutral notices for a reviewer (forensics, supplementary), `ok` = measured with nothing to note,
 * `muted` = not run / unavailable / not applicable.
 */
export type SubNavTone = 'flag' | 'lead' | 'ok' | 'muted';

export interface SubNavItem {
  key: string;
  label: string;
  tone: SubNavTone;
  /** Short trailing value: a model score or a notice count. */
  badge?: string;
  badgeLabel?: string;
  title?: string;
  /** Models only: this model's score on a 0–1 bar with its own threshold marked. */
  meter?: {value: number; threshold: number | null};
}

/**
 * The one sub-navbar the inspector uses for Models, Forensic evidence and Supplementary analysis.
 * Items with something to look at (flag / lead) are tinted even when not selected, so they stand out
 * before they are opened. Always a vertical list, so it reads the same in Summary and Technical details:
 * a rail beside the detail when there is room, stacked above it when narrow (see `.sub-split` in globals.css).
 */
export function SubNav({label, items, active, onSelect, controls}: {
  label: string;
  items: SubNavItem[];
  active: string | null;
  onSelect: (key: string) => void;
  /** id of the panel the items show. */
  controls: string;
}) {
  return <nav className="mx-nav" aria-label={label}>
    {items.map(item => {
      const selected = item.key === active;
      return <button key={item.key} type="button" aria-pressed={selected} aria-controls={controls}
        className={`mx-row-head mx-tab tone-${item.tone}${selected ? ' active' : ''}`}
        title={item.title ?? item.label} onClick={() => onSelect(item.key)}>
        <span className={`mx-tab-dot ${item.tone}`} aria-hidden="true"/>
        <span className="mx-tab-name">{item.label}</span>
        {item.badge != null && <span className={`mx-score tone-${item.tone}`} aria-label={item.badgeLabel}>{item.badge}</span>}
        {item.meter && <span className={`mx-meter tone-${item.tone}`} aria-hidden="true">
          <i style={{width: `${Math.min(100, Math.max(0, item.meter.value * 100))}%`}}/>
          {item.meter.threshold != null && <b style={{left: `${Math.min(100, Math.max(0, item.meter.threshold * 100))}%`}}/>}
        </span>}
      </button>;
    })}
  </nav>;
}

/** Nav + the selected item's detail, side by side when there is room. */
export function SubSplit({nav, children}: {nav: ReactNode; children: ReactNode}) {
  return <div className="sub-split">{nav}<div className="sub-split-body">{children}</div></div>;
}
