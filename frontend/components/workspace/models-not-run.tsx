'use client';

import {useState} from 'react';
import type {AnalysisDetail} from '../../lib/workflow';
import {cardLabel, DETECTOR_CARDS, TASK_QUESTION, type DetectorId} from '../../lib/screening-tasks';
import {NotScreened} from '../screening-scope';

/**
 * Models this case did not run that can still run on its media (`detectors_not_run` from the
 * backend). The case's investigator can run them while the report is open for editing; their
 * results join the same case. Everyone else sees the list only.
 */
export function ModelsNotRun({analysis, canRun, onRun}: {
  analysis: AnalysisDetail;
  canRun: boolean;
  onRun: (detectors: DetectorId[]) => Promise<void>;
}) {
  const [selected, setSelected] = useState<DetectorId[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Backends that predate this field: keep the plain "Not screened" list.
  if (!analysis.detectors_not_run) return <NotScreened scope={analysis.screening}/>;
  const cards = DETECTOR_CARDS.filter(card => analysis.detectors_not_run?.includes(card.id));
  if (!cards.length) return null;
  const chosen = selected.filter(id => cards.some(card => card.id === id));
  const toggle = (id: DetectorId, on: boolean) =>
    setSelected(current => on ? [...current.filter(item => item !== id), id] : current.filter(item => item !== id));
  const run = async () => {
    if (!chosen.length) return;
    setBusy(true);
    setError('');
    try {
      await onRun(chosen);
      setSelected([]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The models could not be run.');
    } finally {
      setBusy(false);
    }
  };
  return <section className="models-not-run" aria-labelledby="models-not-run-title" aria-busy={busy}>
    <h3 id="models-not-run-title">Not run on this case</h3>
    <fieldset className="model-picker" disabled={busy || !canRun}>
      <legend className="visually-hidden">Models to run</legend>
      <div className="model-picker-grid">
        {cards.map(card => {
          const on = chosen.includes(card.id);
          return <div key={card.id} className={`model-pick${on ? ' on' : ''}`}>
            <label className="model-pick-main">
              {canRun && <input type="checkbox" checked={on} onChange={event => toggle(card.id, event.target.checked)}
                aria-describedby={`not-run-${card.id}`}/>}
              <span className="model-pick-head"><b>{cardLabel(card, analysis.media.media_kind)}</b><span>{card.fallbackName}</span></span>
            </label>
            <details className="model-pick-more">
              <summary>More info</summary>
              <p id={`not-run-${card.id}`}>{card.purpose}</p>
              <p className="model-pick-question">Answers: {TASK_QUESTION[card.task]}</p>
            </details>
          </div>;
        })}
      </div>
    </fieldset>
    {canRun && <div className="models-not-run-actions">
      <button type="button" className="primary-button" disabled={busy || !chosen.length} onClick={run}>
        {busy ? 'Running models…' : chosen.length > 1 ? `Run ${chosen.length} models` : 'Run model'}
      </button>
      {busy && <small role="status">This can take a few minutes for long recordings.</small>}
    </div>}
    {error && <p role="alert" className="models-not-run-error">{error}</p>}
  </section>;
}
