'use client';
import {useEffect, useState} from 'react';
import type {PeriodDays} from '../../lib/admin';
import {TraceLoadingMark} from '../trace/trace-mark';

export function AdminSection({title, description, action, children, className}: {
  title: string; description?: string; action?: React.ReactNode; children: React.ReactNode; className?: string;
}) {
  return <section className={`profile-panel admin-section${className ? ` ${className}` : ''}`}>
    <header className="admin-section-head">
      <div><h2>{title}</h2>{description && <p>{description}</p>}</div>
      {action}
    </header>
    {children}
  </section>;
}

export function PeriodPicker({value, onChange}: {value: PeriodDays; onChange(value: PeriodDays): void}) {
  return <div className="work-queue-filters" role="group" aria-label="Period">
    {([7, 30, 90] as PeriodDays[]).map(days => <button key={days} type="button" aria-pressed={value === days} onClick={() => onChange(days)}>
      Last {days} days
    </button>)}
  </div>;
}

export function LoadState<T>({data, error, reload, label, children}: {
  data: T | null; error: string; reload(): void; label: string; children(data: T): React.ReactNode;
}) {
  if (error) return <section className="empty-panel work-empty" role="alert">
    <h2>Couldn’t load {label}</h2><p>{error}</p>
    <button type="button" className="secondary-button" onClick={reload}>Try again</button>
  </section>;
  if (!data) return <section className="empty-panel work-empty"><TraceLoadingMark/><h2>Loading {label}</h2></section>;
  return <>{children(data)}</>;
}

/** Two-step destructive action: the first click arms it, the second (within five seconds) runs it. */
export function ConfirmButton({label, confirm, onConfirm, danger = false, disabled = false}: {
  label: string; confirm: string; onConfirm(): void; danger?: boolean; disabled?: boolean;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 5000);
    return () => window.clearTimeout(timer);
  }, [armed]);
  return <button type="button" className={`text-button${danger ? ' admin-danger' : ''}${armed ? ' armed' : ''}`} disabled={disabled}
    onClick={() => { if (armed) { setArmed(false); onConfirm(); } else setArmed(true); }}>
    {armed ? confirm : label}
  </button>;
}
