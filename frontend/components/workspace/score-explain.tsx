'use client';

import {decisionRuleTag} from '../../lib/api';
import {useEffect, useState} from 'react';
import {clock, explainModelRun, type AnalysisDetail, type ScoreExplanation} from '../../lib/workflow';
import {useAuth} from '../auth';
import {ScanCore} from '../scan-core';
import {TraceLoadingMark} from '../trace/trace-mark';
import {detectorTask} from './findings-inspector';
import {isDemo} from './officer-summary';

type Run = AnalysisDetail['model_runs'][number];

const ROWS = ['top', 'upper-middle', 'lower-middle', 'bottom'];
const COLS = ['left', 'center-left', 'center-right', 'right'];
export const signed = (value: number) => `${value > 0 ? '+' : value < 0 ? '−' : '±'}${Math.abs(value).toFixed(2)}`;

function regionName(row: number, col: number, rows: number, cols: number) {
  if (rows === 4 && cols === 4) return `${ROWS[row]} ${COLS[col]}`;
  return `row ${row + 1}, column ${col + 1}`;
}

/** What removing a region or span did to the score, in words an investigator can repeat. */
export function effect(delta: number) {
  if (Math.abs(delta) < 0.01) return 'barely changed the score';
  return delta > 0 ? `lowered the score by ${delta.toFixed(2)}` : `raised the score by ${Math.abs(delta).toFixed(2)}`;
}

/** Attribution colour from the --viz-up / --viz-down tokens in globals.css, at the given alpha (0–1). */
export const vizTint = (kind: 'up' | 'down', alpha: number) => `color-mix(in srgb, var(--viz-${kind}) ${+(alpha * 100).toFixed(2)}%, transparent)`;

/** Red: this part pushed the score up (masking it lowered the score). Blue: it pulled the score down. */
export function tint(delta: number | null, scale: number, max = 0.75) {
  if (delta == null) return undefined;
  const alpha = Math.min(max, (Math.abs(delta) / scale) * max);
  return vizTint(delta >= 0 ? 'up' : 'down', alpha);
}

export const deltaScale = (values: (number | null)[]) => Math.max(0.05, ...values.map(value => Math.abs(value ?? 0)));

/** Whether the video playhead is on the frame a map was computed for. */
export function onExplainedFrame(result: ScoreExplanation | undefined, time: number, frameRate: number) {
  return !!result?.grid && result.time_seconds != null && Math.abs(time - result.time_seconds) <= 1.5 / Math.max(1, frameRate);
}

export type ExplainState = {loading: boolean; error: string};

/** Whether a run can be explained on demand (functional, real model, not demo data). */
export function canExplain(analysis: AnalysisDetail, run: Run | null | undefined): run is Run {
  return !!run && !isDemo(analysis) && !run.development_mock && run.status === 'functional';
}

/** What an explanation of this run covers right now: the frame under the playhead, the image, or the audio. */
export function explainTarget(analysis: AnalysisDetail, run: Run, currentTime: number) {
  const frames = run.modality === 'video' && analysis.media.media_kind === 'video';
  return frames ? `frame at ${clock(currentTime)}` : analysis.media.media_kind === 'image' ? 'image' : 'audio';
}

/**
 * Runs on-demand explanations and keeps each run's loading/error state, so the playback bar can start one
 * while the model card shows its result. `onStart` fires before the request (the workspace pauses playback).
 */
export function useScoreExplain({analysis, onResult, onShowMap, onSeek, onStart}: {
  /** Null while the analysis loads (hooks run before the workspace's loading return). */
  analysis: AnalysisDetail | null;
  onResult: (result: ScoreExplanation) => void;
  onShowMap: (show: boolean) => void;
  onSeek: (time: number) => void;
  onStart?: () => void;
}) {
  const auth = useAuth();
  const [states, setStates] = useState<Record<string, ExplainState>>({});
  const [running, setRunning] = useState<{run: Run; time: number} | null>(null);
  const set = (runId: string, state: ExplainState) => setStates(current => ({...current, [runId]: state}));

  async function explain(run: Run, currentTime: number) {
    if (!analysis) return;
    const frames = run.modality === 'video' && analysis.media.media_kind === 'video';
    onStart?.();
    setRunning({run, time: currentTime});
    set(run.id, {loading: true, error: ''});
    try {
      const next = await explainModelRun(analysis.id, run.id, frames ? currentTime : null, auth.token);
      onResult(next);
      onShowMap(true);
      if (next.time_seconds != null && frames) onSeek(next.time_seconds);
      set(run.id, {loading: false, error: ''});
    } catch (error) {
      const text = error instanceof Error ? error.message : 'The explanation could not be generated.';
      if (text === 'SESSION_EXPIRED') auth.expire();
      set(run.id, {loading: false, error: text === 'SESSION_EXPIRED' ? 'Session expired.' : text});
    } finally {
      setRunning(current => current?.run.id === run.id ? null : current);
    }
  }

  return {states, explain, running};
}

export function ExplainButton({analysis, run, currentTime, state, onExplain, className = 'secondary-button'}: {
  analysis: AnalysisDetail;
  run: Run;
  currentTime: number;
  state?: ExplainState;
  onExplain: (run: Run, time: number) => void;
  className?: string;
}) {
  return <button type="button" className={className} onClick={() => onExplain(run, currentTime)} disabled={state?.loading}
    title={`Explain the ${detectorTask(run.model_name, analysis.media.media_kind)} score`}>
    {state?.loading ? 'Explaining…' : `Explain ${explainTarget(analysis, run, currentTime)}`}
  </button>;
}

/**
 * Drawn over the media while an explanation runs: the DeepTrace scan core, which model's score is being
 * explained, for which frame or span, and the elapsed time (no progress percentage is measured).
 */
export function ExplainProgress({analysis, run, time}: {analysis: AnalysisDetail; run: Run; time: number}) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <div className="trace-scope scan-visual scan-overlay explain-overlay">
    <ScanCore models={1} fallback={null}/>
    <div className="scan-progress" role="status" aria-live="polite">
      <div className="scan-progress-head">
        <TraceLoadingMark size={22}/>
        <strong>Explaining {detectorTask(run.model_name, analysis.media.media_kind)} score</strong>
        <span className="running-elapsed" aria-label={`${elapsed} seconds elapsed`}>{elapsed}s</span>
      </div>
      <p className="explain-overlay-detail">{run.model_name} · {explainTarget(analysis, run, time)}</p>
      <p className="explain-overlay-note">Masking parts of the {run.modality === 'audio' ? 'audio' : analysis.media.media_kind === 'image' ? 'image' : 'frame'} and re-scoring. This can take a minute.</p>
    </div>
  </div>;
}

/**
 * Explanation for the selected detector. Frame models explain the frame under the playhead and draw
 * their map on the central video; audio models silence spans and draw them on the model's timeline lane.
 * Each detector is explained on its own; nothing is combined or stored. When `inTransport` is set the
 * button lives in the playback bar and this card only shows the result.
 */
export function ScoreExplain({analysis, run, currentTime, result, state, onExplain, inTransport = false, showMap, onShowMap, onSeek, frameRate}: {
  analysis: AnalysisDetail;
  run: Run;
  currentTime: number;
  result?: ScoreExplanation;
  state?: ExplainState;
  onExplain: (run: Run, time: number) => void;
  inTransport?: boolean;
  showMap: boolean;
  onShowMap: (show: boolean) => void;
  onSeek: (time: number) => void;
  frameRate: number;
}) {
  const frames = run.modality === 'video' && analysis.media.media_kind === 'video';
  const onFrame = onExplainedFrame(result, currentTime, frameRate);
  // The playback bar's Explain button starts it; until there is a run to show, there is nothing to render here.
  if (inTransport && !state?.loading && !state?.error && !result) return null;

  return <section className="score-explain" aria-label={`Explain ${run.model_name} score`}>
    {!inTransport && <div className="score-explain-head">
      <ExplainButton analysis={analysis} run={run} currentTime={currentTime} state={state} onExplain={onExplain}/>
    </div>}
    {state?.loading && <p className="score-explain-status" role="status">This can take a minute.</p>}
    {state?.error && <p className="score-explain-error" role="alert">{state.error}</p>}
    {result && <ExplanationSummary result={result} rule={decisionRuleTag(run.threshold_source)} onFrame={onFrame || !frames} showMap={showMap} onShowMap={onShowMap} onSeek={onSeek}/>}
  </section>;
}

function ExplanationSummary({result, rule, onFrame, showMap, onShowMap, onSeek}: {
  result: ScoreExplanation; rule: string; onFrame: boolean; showMap: boolean; onShowMap: (show: boolean) => void; onSeek: (time: number) => void;
}) {
  const where = result.time_seconds != null ? ` at ${clock(result.time_seconds)}` : '';
  return <div className="score-explain-result">
    {result.grid && <div className="score-explain-maprow">
      <label className="score-explain-toggle"><input type="checkbox" checked={showMap} onChange={event => onShowMap(event.target.checked)}/> Show map on video</label>
      {!onFrame && result.time_seconds != null && <button type="button" className="text-button" onClick={() => onSeek(result.time_seconds as number)}>Go to explained frame {clock(result.time_seconds)}</button>}
      <Legend blank={!!result.grid?.deltas.some(row => row.some(cell => cell == null))}/>
    </div>}
    {!result.grid && <Legend blank={false}/>}
    {result.grid && <GridSummary grid={result.grid}/>}
    {result.windows && <WindowsSummary windows={result.windows} onSeek={onSeek}/>}
    {result.gradcam && <figure className="score-explain-gradcam">
      <figcaption>Grad-CAM on the aligned face crop</figcaption>
      <div className="face-stack">
        <img src={`data:image/jpeg;base64,${result.gradcam.crop_jpeg_base64}`} alt="Aligned face crop with Grad-CAM map"/>
        <div className="heatmap heatmap-overlay" style={{opacity: .6, gridTemplateRows: `repeat(${result.gradcam.heatmap.length}, 1fr)`}}>
          {result.gradcam.heatmap.map((row, y) => <div key={y} style={{gridTemplateColumns: `repeat(${row.length}, 1fr)`}}>{row.map((value, x) => <i key={x} style={{background: vizTint('up', value)}}/>)}</div>)}
        </div>
      </div>
      <small>Darker red: greater influence on the fake-class output. Computed from the model&apos;s gradients, separately from the masking grid.</small>
    </figure>}
    <details className="model-card-details">
      <summary>How to read this</summary>
      <p className="score-explain-baseline">Model score without masking{where}: <b>{result.baseline_score.toFixed(2)}</b>
        {result.threshold != null && <> · threshold {Number(result.threshold.toPrecision(4))} ({rule})</>}
        <small> · {result.model_calls} model runs</small></p>
      <p className="score-explain-caveat">{result.caveat}</p>
      <ul className="wb-det-notes">{[...result.limitations, ...(result.gradcam?.limitations ?? [])].map(note => <li key={note}>{note}</li>)}</ul>
    </details>
  </div>;
}

function Legend({blank}: {blank: boolean}) {
  return <p className="score-explain-legend">
    <span title="Masking this part lowered the score"><i className="up"/>Raised score</span>
    <span title="Masking this part raised the score"><i className="down"/>Lowered score</span>
    {blank && <span><i className="blank"/>No score with this region masked</span>}
  </p>;
}

function GridSummary({grid}: {grid: NonNullable<ScoreExplanation['grid']>}) {
  const cells = grid.deltas.flatMap((row, y) => row.map((delta, x) => ({delta, x, y})));
  const ranked = cells.filter(cell => cell.delta != null && Math.abs(cell.delta) >= 0.01)
    .sort((a, b) => Math.abs(b.delta as number) - Math.abs(a.delta as number)).slice(0, 3);
  return <ul className="score-explain-top">
    {ranked.length ? ranked.map(cell => <li key={`${cell.y}-${cell.x}`}>Masking the <b>{regionName(cell.y, cell.x, grid.rows, grid.cols)}</b> region {effect(cell.delta as number)}.</li>)
      : <li>No single region changed the score.</li>}
  </ul>;
}

function WindowsSummary({windows, onSeek}: {windows: NonNullable<ScoreExplanation['windows']>; onSeek: (time: number) => void}) {
  const ranked = windows.filter(item => Math.abs(item.delta) >= 0.01).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 3);
  return <ul className="score-explain-top">
    {ranked.length ? ranked.map(item => <li key={item.start_time}>Silencing <button type="button" className="text-button" onClick={() => onSeek(item.start_time)}>{clock(item.start_time)}–{clock(item.end_time)}</button> {effect(item.delta)}.</li>)
      : <li>No single span changed the score.</li>}
  </ul>;
}

/** The occlusion grid drawn over the video frame it was computed for. Positioned by the media canvas. */
export function OcclusionOverlay({grid}: {grid: NonNullable<ScoreExplanation['grid']>}) {
  const cells = grid.deltas.flatMap((row, y) => row.map((delta, x) => ({delta, x, y})));
  const scale = deltaScale(cells.map(cell => cell.delta));
  return <div className="stage-occlusion" style={{gridTemplateColumns: `repeat(${grid.cols}, 1fr)`, gridTemplateRows: `repeat(${grid.rows}, 1fr)`}}
    role="img" aria-label="Occlusion map: how masking each region changed the selected model's score">
    {cells.map(cell => <i key={`${cell.y}-${cell.x}`} className={cell.delta == null ? 'blank' : undefined} style={{background: tint(cell.delta, scale, 0.6)}}>
      {cell.delta != null && Math.abs(cell.delta) >= 0.01 && <span>{signed(cell.delta)}</span>}
    </i>)}
  </div>;
}
