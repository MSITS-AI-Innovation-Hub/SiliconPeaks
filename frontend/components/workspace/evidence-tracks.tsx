'use client';

import {useEffect, useState} from 'react';
import {decisionRuleTag, formatScore, formatThreshold, type ForensicCheck} from '../../lib/api';
import {clock, getForensicArtifact, type AnalysisDetail, type Finding, type ModelRunSample, type ScoreExplanation} from '../../lib/workflow';
import {useAuth} from '../auth';
import {ChatIcon} from '../assistant/assistant-sidebar';
import {detectorTask} from './findings-inspector';
import type {FrameBookmark} from './frame-bookmarks';
import {technicalRunStatus} from './officer-summary';
import {flaggedFirst} from '../../lib/report-presentation';
import {deltaScale, effect, signed, tint} from './score-explain';

export type InspectorTab = 'models' | 'forensics' | 'supplementary' | 'notes';

const SPEEDS = [0.25, 0.5, 1, 1.5, 2];
const TICK_STEPS = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800];
/** Gap (seconds) still treated as touching when merging windows or findings into one run. */
const TOUCH = 0.001;
const FILE_STATUS: Record<ForensicCheck['status'], string> = {
  measured: 'measured', unavailable: 'tool unavailable', error: 'failed', not_applicable: 'n/a',
};

type Track = {
  key: string;
  task: string;
  model: string;
  modality: string;
  threshold: number | null;
  /** Short tag for where the threshold came from (decisionRuleTag). */
  rule: string;
  runScore: number | null;
  status: string | null;
  samples: ModelRunSample[];
  findings: {finding: Finding; index: number}[];
};

/** One track per detector run. Scores are never combined across detectors. */
export function buildTracks(analysis: AnalysisDetail): Track[] {
  const indexed = analysis.findings.map((finding, index) => ({finding, index}));
  const tracks: Track[] = analysis.model_runs.map(run => ({
    key: run.id,
    task: detectorTask(run.model_name, analysis.media.media_kind),
    model: run.model_name,
    modality: run.modality,
    threshold: Number.isFinite(run.threshold) ? run.threshold : null,
    rule: decisionRuleTag(run.threshold_source),
    runScore: run.raw_score,
    status: technicalRunStatus(run),
    samples: run.samples ?? [],
    findings: indexed.filter(item => item.finding.model_name === run.model_name && item.finding.modality === run.modality),
  }));
  const covered = new Set(tracks.flatMap(track => track.findings.map(item => item.finding.id)));
  const orphans = [...new Set(indexed.filter(item => !covered.has(item.finding.id)).map(item => item.finding.model_name))];
  for (const model of orphans) {
    const items = indexed.filter(item => item.finding.model_name === model && !covered.has(item.finding.id));
    tracks.push({
      key: `findings-${model}`, task: detectorTask(model, analysis.media.media_kind), model, modality: items[0].finding.modality,
      threshold: items[0].finding.threshold, rule: decisionRuleTag(null), runScore: null, status: null, samples: [], findings: items,
    });
  }
  // Flagged detectors lead everywhere tracks are listed (model nav, cards, timeline lanes).
  return flaggedFirst(tracks, track => track.findings.length > 0
    || (track.runScore != null && Number.isFinite(track.runScore) && track.threshold != null && track.runScore >= track.threshold));
}

function laneNote(track: Track) {
  if (track.status && track.status !== 'Completed' && track.status !== 'Limited coverage') return `${track.status} · no per-frame scores`;
  if (track.runScore != null && Number.isFinite(track.runScore)) return `File-level score ${formatScore(track.runScore, track.threshold)} · no per-frame scores stored`;
  return 'No per-frame scores stored for this run.';
}

function tickStep(duration: number) {
  return TICK_STEPS.find(step => duration / step <= 12) ?? TICK_STEPS[TICK_STEPS.length - 1];
}

const pct = (time: number, duration: number) => `${Math.min(100, Math.max(0, (time / duration) * 100))}%`;

/** Lane body: click or drag anywhere that is not a marker to scrub. */
function Lane({duration, currentTime, onSeek, onPick, className = '', children}: {
  duration: number; currentTime: number; onSeek: (time: number) => void; className?: string; children?: React.ReactNode;
  /** Called once on press (not while dragging) with the time under the pointer. */
  onPick?: (time: number) => void;
}) {
  function at(event: React.PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width) return null;
    const time = ((event.clientX - rect.left) / rect.width) * duration;
    onSeek(time);
    return time;
  }
  return <div
    className={`wb-lane ${className}`}
    onPointerDown={event => {
      if ((event.target as HTMLElement).closest('button')) return;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      const time = at(event);
      if (time != null) onPick?.(time);
    }}
    onPointerMove={event => { if (event.buttons === 1 && event.currentTarget.hasPointerCapture?.(event.pointerId)) at(event); }}
  >
    {children}
    <i className="wb-playhead" style={{left: pct(currentTime, duration)}} aria-hidden="true"/>
  </div>;
}

type ScoreWindow = {start: number; end: number; score: number; over: boolean};
type Run = {start: number; end: number; max: number; count: number};
type MarkerGroup = {items: {finding: Finding; index: number}[]; start: number; end: number};


/** The stretch each stored sample scored. A sample without an end runs to the next sample (or one typical step). */
function scoreWindows(samples: ModelRunSample[], threshold: number | null, duration: number): ScoreWindow[] {
  const scored = samples.filter(sample => Number.isFinite(sample.raw_score));
  const step = scored.length > 1 ? Math.max(0.04, (scored[scored.length - 1].start_time - scored[0].start_time) / (scored.length - 1)) : duration;
  return scored.map((sample, index) => {
    const end = sample.end_time ?? scored[index + 1]?.start_time ?? Math.min(duration, sample.start_time + step);
    return {start: sample.start_time, end: Math.max(end, sample.start_time), score: sample.raw_score, over: threshold != null && sample.raw_score >= threshold};
  });
}

/** Back-to-back windows at or over the threshold, merged so a long flagged stretch reads as one band with one number. */
function flaggedRuns(windows: ScoreWindow[]): Run[] {
  const runs: Run[] = [];
  let previous: ScoreWindow | null = null;
  for (const window of windows) {
    const last = runs[runs.length - 1];
    if (window.over && previous?.over && last && window.start <= last.end + TOUCH) {
      last.end = Math.max(last.end, window.end);
      last.max = Math.max(last.max, window.score);
      last.count += 1;
    } else if (window.over) {
      runs.push({start: window.start, end: window.end, max: window.score, count: 1});
    }
    previous = window;
  }
  return runs;
}

/** One marker per flagged run: findings inside the same run (or touching each other, when no samples are stored) share it. */
function markerGroups(findings: {finding: Finding; index: number}[], runs: Run[]): MarkerGroup[] {
  const sorted = [...findings].sort((a, b) => a.finding.start_time - b.finding.start_time);
  const runOf = (time: number) => runs.findIndex(run => time >= run.start - TOUCH && time < run.end - TOUCH);
  const groups: (MarkerGroup & {run: number})[] = [];
  for (const item of sorted) {
    const run = runs.length ? runOf(item.finding.start_time) : -1;
    const last = groups[groups.length - 1];
    const joins = last && (run >= 0 ? last.run === run : !runs.length && last.run < 0 && item.finding.start_time <= last.end + TOUCH);
    if (joins) {
      last.items.push(item);
      last.end = Math.max(last.end, item.finding.end_time ?? item.finding.start_time);
    } else {
      groups.push({items: [item], start: item.finding.start_time, end: Math.max(item.finding.end_time ?? item.finding.start_time, item.finding.start_time), run});
    }
  }
  return groups;
}

/** Bars show each window's score; the 1-unit gap between bars marks where one scored window stops and the next starts. */
function ScoreBars({windows, threshold, duration}: {windows: ScoreWindow[]; threshold: number | null; duration: number}) {
  return <svg className="wb-scores" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
    {windows.map((window, index) => {
      const score = Math.min(1, Math.max(0, window.score));
      return <rect key={index} className={window.over ? 'over' : undefined} x={(window.start / duration) * 1000} y={100 - score * 100}
        width={Math.max(2, ((window.end - window.start) / duration) * 1000 - 1)} height={Math.max(1, score * 100)}/>;
    })}
    {threshold != null && threshold <= 1 && <line className="wb-threshold" x1={0} x2={1000} y1={100 - threshold * 100} y2={100 - threshold * 100}/>}
  </svg>;
}

/** Numbers only where they say something: one label per flagged run. Under-threshold windows stay as quiet bars. */
/** Invisible hover targets, one per scored window, carrying the exact score. */
function WindowHints({windows, threshold, rule, duration}: {windows: ScoreWindow[]; threshold: number | null; rule: string; duration: number}) {
  const limit = threshold == null ? '' : ` · threshold ${formatThreshold(threshold)} (${rule})`;
  return <>{windows.map((window, index) => <span key={index} className="wb-window" aria-hidden="true"
    style={{left: pct(window.start, duration), width: pct(window.end - window.start, duration)}}
    title={`Model score ${formatScore(window.score, threshold)} · ${clock(window.start)}–${clock(window.end)}${limit}`}/>)}</>;
}

/** Lane header line for detectors with stored windows: the highest window score and how many windows reached the threshold. */
function windowSummary(windows: ScoreWindow[], threshold: number | null) {
  const max = Math.max(...windows.map(window => window.score));
  const over = windows.filter(window => window.over).length;
  return threshold == null ? `Peak ${formatScore(max)}` : `Flagged ${over}/${windows.length} · peak ${formatScore(max, threshold)}`;
}

/** Legend-free spectrogram spanning the recording edge to edge, loaded once per case. */
function useSpectrogramTrack(analysisId: string, enabled: boolean) {
  const auth = useAuth();
  const [state, setState] = useState<{url: string; error: string; loading: boolean}>({url: '', error: '', loading: false});
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let url = '';
    setState({url: '', error: '', loading: true});
    getForensicArtifact(analysisId, 'spectrogram-track.png', auth.token).then(blob => {
      if (cancelled) return;
      url = URL.createObjectURL(blob);
      setState({url, error: '', loading: false});
    }).catch(error => {
      if (cancelled) return;
      const text = error instanceof Error ? error.message : 'The spectrogram could not be generated.';
      if (text === 'SESSION_EXPIRED') auth.expire();
      setState({url: '', error: text === 'SESSION_EXPIRED' ? 'Session expired.' : text, loading: false});
    });
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analysisId, enabled, auth.token]);
  return state;
}

export function EvidenceTracks({
  analysis, duration, currentTime, playing, speed, selectedId, bookmarks, bookmarkMessage, frameRate,
  fullscreen, onSeek, onTogglePlay, onSpeed, onSelectFinding, onOpenTab, onFullscreen,
  selectedRunId = null, explanation, transportExtra,
}: {
  analysis: AnalysisDetail;
  duration: number;
  currentTime: number;
  playing: boolean;
  speed: number;
  selectedId: string | null;
  bookmarks: FrameBookmark[];
  bookmarkMessage: string;
  frameRate: number;
  fullscreen: boolean;
  onSeek: (time: number) => void;
  onTogglePlay: () => void;
  onSpeed: (speed: number) => void;
  onSelectFinding: (finding: Finding) => void;
  onOpenTab: (tab: InspectorTab) => void;
  onFullscreen: () => void;
  /** The model chosen in the Models tab; only its on-demand explanation is drawn on its lane. */
  selectedRunId?: string | null;
  /** The selected model's on-demand explanation, drawn on its lane. */
  explanation?: ScoreExplanation;
  /** Shown in the playback bar after Speed: the selected model's reading here and its Explain button. */
  transportExtra?: React.ReactNode;
}) {
  const span = Math.max(duration, 0.001);
  const tracks = buildTracks(analysis);
  const step = tickStep(span);
  const ticks = Array.from({length: Math.floor(span / step) + 1}, (_, index) => index * step);
  const forensics = analysis.forensics ?? [];
  const continuity = forensics.find(check => check.check_id === 'audio_continuity');
  const changes = (continuity?.findings ?? []).filter(item => typeof item.time_seconds === 'number');
  const notes = analysis.comments.filter(item => item.timestamp_seconds != null && !item.body.startsWith('Bookmarked frame'));
  const isVideo = analysis.media.media_kind === 'video';
  const stepSize = isVideo ? 1 / frameRate : 1;
  const lane = {duration: span, currentTime, onSeek};
  const audioStreams = forensics.find(check => check.check_id === 'file_facts')?.facts.audio_streams;
  const hasAudio = analysis.media.media_kind === 'audio' || (isVideo && (typeof audioStreams === 'number' ? audioStreams > 0 : true));
  const spectrogram = useSpectrogramTrack(analysis.id, hasAudio);

  return <section className="wb-timeline trace-scope" aria-label="Evidence timeline">
    <div className="wb-transport" role="toolbar" aria-label="Playback">
      <button type="button" className="wb-play" onClick={onTogglePlay} aria-label={playing ? 'Pause' : 'Play'} title="Space">{playing ? '❚❚' : '▶'}</button>
      {/* One step each way: a frame for video, a second for audio. Shift + arrows still jump a second. */}
      <button type="button" className="wb-step" onClick={() => onSeek(currentTime - stepSize)} aria-label={isVideo ? 'Previous frame' : 'Back 1 second'} title="←">‹</button>
      <button type="button" className="wb-step" onClick={() => onSeek(currentTime + stepSize)} aria-label={isVideo ? 'Next frame' : 'Forward 1 second'} title="→">›</button>
      <span className="wb-clock"><strong>{clock(currentTime)}</strong> / {clock(duration)}</span>
      <label className="wb-speed">Speed<select value={speed} onChange={event => onSpeed(Number(event.target.value))}>
        {SPEEDS.map(value => <option key={value} value={value}>{value}×</option>)}
      </select></label>
      {transportExtra}
      <span className="wb-transport-gap"/>
      <details className="wb-keys">
        <summary>Keys</summary>
        <dl>
          <div><dt>Space / K</dt><dd>Play or pause</dd></div>
          {isVideo && <div><dt>← →</dt><dd>One frame</dd></div>}
          <div><dt>Shift + ← →</dt><dd>One second</dd></div>
          <div><dt>N / P</dt><dd>Next or previous flag</dd></div>
          <div><dt>B</dt><dd>Bookmark frame</dd></div>
          <div><dt>F</dt><dd>Full screen</dd></div>
          <div><dt>A</dt><dd className="wb-keys-icon"><ChatIcon/><span className="visually-hidden">Open chat</span></dd></div>
          <div><dt>Esc</dt><dd>Back to the officer summary</dd></div>
          {isVideo && <div><dt>Wheel · drag · double-click</dt><dd>Zoom · pan · fit</dd></div>}
        </dl>
      </details>
    </div>
    {bookmarkMessage && <p className="bookmark-status" aria-live="polite">{bookmarkMessage}</p>}

    <div className="wb-tracks">
      <div className="wb-row wb-ruler-row">
        <span className="wb-label"/>
        <Lane {...lane} className="wb-ruler">
          {ticks.map(tick => <span key={tick} className="wb-tick" style={{left: pct(tick, span)}}>{clock(tick)}</span>)}
        </Lane>
      </div>

      <div className="wb-group" role="group" aria-labelledby="wb-group-models">
        <div className="wb-group-head">
          <h3 id="wb-group-models">Detectors</h3>
          <button type="button" className="text-button" onClick={() => onOpenTab('models')}>Details</button>
        </div>
        {tracks.length > 0 && <p className="wb-legend" aria-label="How to read the detector lanes">
          <span title="Bar height is the model score (0–1) for each window"><i className="wb-legend-bar"/>Model score</span>
          <span><i className="wb-legend-bar over"/>Flagged</span>
          <span title="Development threshold, not validated"><i className="wb-legend-line"/>Flag line</span>
          <span title="Click a marker to inspect the finding"><i className="wb-legend-flag"/>Finding</span>
        </p>}
        {tracks.length ? tracks.map(track => {
          const windows = scoreWindows(track.samples, track.threshold, span);
          const runs = flaggedRuns(windows);
          const groups = markerGroups(track.findings, runs);
          const thresholdShown = windows.length > 0 && track.threshold != null && track.threshold <= 1;
          // Pressing a flagged window selects the finding stored for it; elsewhere the press only scrubs.
          const pick = (time: number) => {
            const window = windows.find(item => time >= item.start && time < item.end);
            const hit = window
              ? (window.over ? track.findings.find(({finding}) => finding.start_time >= window.start - TOUCH && finding.start_time < window.end - TOUCH) : undefined)
              : track.findings.find(({finding}) => time >= finding.start_time && time < (finding.end_time ?? finding.start_time));
            if (hit) onSelectFinding(hit.finding);
          };
          const chosen = selectedRunId === track.key;
          const laneExplanation = chosen ? explanation : undefined;
          return <div className={`wb-row trace-lane-${track.modality === 'audio' ? 'audio' : 'face'}`} key={track.key}>
          <div className="wb-label" title={[
            `${track.task} · ${track.model}`,
            windows.length ? `${windowSummary(windows, track.threshold)} (windows at or above the flag line ${track.threshold == null ? '' : formatThreshold(track.threshold)})` : laneNote(track),
          ].join('\n')}>
            <b>{track.task}</b>
            {windows.length > 0
              ? <small className="wb-lane-summary">{windowSummary(windows, track.threshold)}</small>
              : <small>{track.runScore != null && Number.isFinite(track.runScore) ? `Model score ${formatScore(track.runScore, track.threshold)}` : track.model}</small>}
          </div>
          <Lane {...lane} onPick={track.findings.length ? pick : undefined} className={windows.length ? 'wb-lane-scored' : ''}>
            {windows.length ? <>
              <ScoreBars windows={windows} threshold={track.threshold} duration={span}/>
              <WindowHints windows={windows} threshold={track.threshold} rule={track.rule} duration={span}/>
              {thresholdShown && <span className="wb-threshold-label" aria-hidden="true"
                style={{top: `calc(16px + (100% - 20px) * ${1 - (track.threshold as number)})`}}>Flag line {formatThreshold(track.threshold as number)} ({track.rule})</span>}
            </> : !track.findings.length && <span className="wb-lane-empty">{laneNote(track)}</span>}
            {laneExplanation?.windows && (() => {
              const scale = deltaScale(laneExplanation.windows.map(item => item.delta));
              return laneExplanation.windows.map(item => <span key={item.start_time} className="wb-explain-span"
                style={{left: pct(item.start_time, span), width: pct(item.end_time - item.start_time, span), background: tint(item.delta, scale, 0.55)}}
                title={`Silencing ${clock(item.start_time)}–${clock(item.end_time)} ${effect(item.delta)} (${signed(item.delta)}).`}>
                {Math.abs(item.delta) >= 0.01 && <b>{signed(item.delta)}</b>}
              </span>);
            })()}
            {laneExplanation?.grid && laneExplanation.time_seconds != null && <span className="wb-explain-at" style={{left: pct(laneExplanation.time_seconds, span)}}
              title={`Occlusion map computed for ${clock(laneExplanation.time_seconds)}`} aria-hidden="true"/>}
            {groups.map(group => {
              const current = group.items.some(({finding}) => finding.id === selectedId);
              const first = group.items[0];
              const last = group.items[group.items.length - 1];
              const max = Math.max(...group.items.map(({finding}) => finding.raw_score));
              const label = group.items.length === 1
                ? `Finding ${first.index + 1}, ${track.task} at ${clock(first.finding.start_time)}, model score ${formatScore(first.finding.raw_score, track.threshold)}`
                : `Findings ${first.index + 1}–${last.index + 1}, ${track.task} ${clock(group.start)}–${clock(group.end)}, ${group.items.length} flagged windows, highest model score ${formatScore(max, track.threshold)}`;
              return <button
                type="button" key={first.finding.id}
                className={`wb-marker wb-flag${current ? ' current' : ''}`}
                style={{left: pct(group.start, span)}}
                aria-pressed={current}
                aria-label={label}
                title={label}
                onClick={() => onSelectFinding(first.finding)}
              />;
            })}
          </Lane>
        </div>;
        }) : <p className="wb-lane-empty">No detector runs were recorded for this analysis.</p>}
      </div>

      <div className="wb-group wb-group-forensic" role="group" aria-labelledby="wb-group-forensics">
        <div className="wb-group-head">
          <h3 id="wb-group-forensics">Forensic checks</h3>
          <button type="button" className="text-button" onClick={() => onOpenTab('forensics')}>Details</button>
        </div>
        {hasAudio && <div className="wb-row">
          <div className="wb-label"><b>Spectrogram</b><small>Frequency over time</small></div>
          <Lane {...lane} className="wb-lane-spectrogram">
            {spectrogram.url ? <img className="wb-spectrogram" src={spectrogram.url} alt="" draggable={false}/>
              : <span className="wb-lane-empty">{spectrogram.loading ? 'Generating spectrogram…' : spectrogram.error || 'Not available.'}</span>}
          </Lane>
        </div>}
        <div className="wb-row">
          <div className="wb-label"><b>Audio continuity</b><small>Noise-floor changes</small></div>
          <Lane {...lane}>
            {!continuity ? <span className="wb-lane-empty">Not recorded for this analysis.</span>
              : continuity.status !== 'measured' ? <span className="wb-lane-empty">{continuity.limitations[0] ?? FILE_STATUS[continuity.status]}</span>
              : !changes.length ? <span className="wb-lane-empty">{continuity.findings.length ? 'Notices recorded without times; see Details.' : 'No abrupt changes measured.'}</span>
              : changes.map((item, index) => <button
                  type="button" key={`${item.code}-${index}`} className="wb-marker wb-notice"
                  style={{left: pct(item.time_seconds ?? 0, span)}}
                  aria-label={`Forensic notice at ${clock(item.time_seconds ?? 0)}: ${item.text}`}
                  title={item.text}
                  onClick={() => onSeek(item.time_seconds ?? 0)}
                />)}
          </Lane>
        </div>
      </div>

      <div className="wb-group" role="group" aria-labelledby="wb-group-notes">
        <div className="wb-group-head">
          <h3 id="wb-group-notes">Review notes</h3>
          <button type="button" className="text-button" onClick={() => onOpenTab('notes')}>Details</button>
        </div>
        <div className="wb-row">
          <div className="wb-label"><b>Notes</b><small>{bookmarks.length} bookmarks · {notes.length} comments</small></div>
          <Lane {...lane}>
            {bookmarks.map(item => <button type="button" key={item.id} className="wb-marker wb-bookmark" style={{left: pct(item.time, span)}} aria-label={`Open bookmark at ${clock(item.time)}`} title={`Bookmark · ${clock(item.time)}`} onClick={() => onSeek(item.time)}/>)}
            {notes.map(item => <button type="button" key={item.id} className="wb-marker wb-comment" style={{left: pct(item.timestamp_seconds ?? 0, span)}} aria-label={`Comment by ${item.author} at ${clock(item.timestamp_seconds)}`} title={item.body} onClick={() => onSeek(item.timestamp_seconds ?? 0)}/>)}
            {!bookmarks.length && !notes.length && <span className="wb-lane-empty">Press B to bookmark the current frame.</span>}
          </Lane>
        </div>
      </div>
    </div>
  </section>;
}
