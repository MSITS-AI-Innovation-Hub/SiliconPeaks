'use client';

import {useState} from 'react';
import {calibrationBasis, decisionRuleTag, formatCalibrated, formatEvidence, formatScore, formatThreshold} from '../../lib/api';
import {clock, type AnalysisDetail, type Finding, type ModelRunSample, type ScoreExplanation} from '../../lib/workflow';
import {coverageDescription, formatScreeningNote} from '../../lib/report-presentation';
import {Terms} from '../terms';
import {buildTracks} from './evidence-tracks';
import {FrameStrip, type FrameItem} from './frame-thumbs';
import {detectorMoments} from './models-dashboard';
import {isStill} from './findings-inspector';
import {isDemo, runOutcome, technicalRunStatus} from './officer-summary';
import {canExplain, ScoreExplain, type ExplainState} from './score-explain';
import {SubNav, SubSplit, type SubNavItem} from './sub-nav';
import {CheckCard, CHECK_STATUS, checkModelName, modelReviewChecks} from '../review-checks';


/** The stored score for the moment under the playhead: the sample whose window contains it. */
export function scoreAt(samples: ModelRunSample[] | undefined, time: number): ModelRunSample | null {
  const sorted = [...(samples ?? [])].sort((a, b) => a.start_time - b.start_time);
  for (let index = 0; index < sorted.length; index += 1) {
    const sample = sorted[index];
    const end = sample.end_time ?? sorted[index + 1]?.start_time ?? Infinity;
    if (time >= sample.start_time && time < end) return sample;
  }
  return null;
}

/**
 * Technical view of the detectors: one compact row per model, like the forensic checks. Selecting a row
 * makes it the model the video and timeline follow; only the selected model is expanded.
 */
export function ModelList({
  analysis, thumbs, currentTime, frameRate, selectedRunId, selectedFindingId, explanations, showMap,
  onSelectRun, onSelectFinding, onSeek, explainStates, onExplain, explainInTransport = false, onShowMap,
}: {
  analysis: AnalysisDetail;
  thumbs: Record<string, string>;
  currentTime: number;
  frameRate: number;
  selectedRunId: string | null;
  selectedFindingId: string | null;
  explanations: Record<string, ScoreExplanation>;
  showMap: boolean;
  onSelectRun: (runId: string | null) => void;
  onSelectFinding: (finding: Finding) => void;
  onSeek: (time: number) => void;
  explainStates: Record<string, ExplainState>;
  onExplain: (run: AnalysisDetail['model_runs'][number], time: number) => void;
  /** The Explain button sits in the playback bar; the card shows only the result. */
  explainInTransport?: boolean;
  onShowMap: (show: boolean) => void;
}) {
  const tracks = buildTracks(analysis);
  // Models without a score (micro-expression spotting) are listed after the scored detectors.
  const checks = modelReviewChecks(analysis.review_checks);
  const checkKey = (technique: string) => `check-${technique}`;
  const runs = new Map(analysis.model_runs.map(run => [run.id, run]));
  const demo = isDemo(analysis);
  const video = analysis.media.media_kind === 'video' || analysis.media.media_kind === 'image';
  const still = isStill(analysis.media.media_kind);

  // The model shown below the nav: the selected one, else the first flagged, else the first.
  const flaggedKey = tracks.find(track => detectorMoments(track).total > 0)?.key;
  const [pickedCheck, setPickedCheck] = useState<string | null>(null);
  const check = checks.find(item => checkKey(item.technique) === pickedCheck) ?? null;
  const activeKey = check ? pickedCheck : tracks.some(track => track.key === selectedRunId) ? selectedRunId : flaggedKey ?? tracks[0]?.key ?? (checks[0] ? checkKey(checks[0].technique) : null);
  const track = check ? null : tracks.find(item => item.key === activeKey) ?? null;
  const shownCheck = check ?? (track ? null : checks.find(item => checkKey(item.technique) === activeKey) ?? null);

  function detail(track: NonNullable<typeof tracks[number]>) {
    const run = runs.get(track.key);
    const score = track.runScore != null && Number.isFinite(track.runScore) ? track.runScore : null;
    const over = score != null && track.threshold != null && score >= track.threshold;
    const {moments, total} = detectorMoments(track);
    const outcome = run ? runOutcome(analysis, run) : null;
    const flagged = outcome?.state === 'flagged' || total > 0 || over;
    const status = run ? technicalRunStatus(run) : 'Findings only';
    const here = scoreAt(track.samples, currentTime);
    const unit = video ? 'frame' : 'moment';
    const items: FrameItem[] = demo ? [] : moments.map(moment => ({
      key: `${track.key}-${moment.time}`, time: moment.time, value: formatScore(moment.score, track.threshold), tone: 'flag',
      current: moment.finding?.id === selectedFindingId,
      label: `${track.task}${still ? '' : ` at ${clock(moment.time)}`}, model score ${formatScore(moment.score, track.threshold)}, flagged`,
      onOpen: () => moment.finding ? onSelectFinding(moment.finding) : onSeek(moment.time),
    }));
    const explainable = canExplain(analysis, run);
    return <article className={`mx-detail${flagged ? ' has-flag' : ''}`} id={`mx-body-${track.key}`} aria-labelledby={`mx-title-${track.key}`}>
      <header className="mx-detail-head">
        {/* The sub-navbar already names the model and shows its dot. */}
        <span className="mx-detail-title"><h3 id={`mx-title-${track.key}`} className="visually-hidden">{track.task}</h3><small>{track.model}</small></span>
        <span className="mx-detail-meta">
          <span className="fx-state">{status}</span>
        </span>
      </header>
      <div className="mx-detail-body">
      <div className="mx-stats">
        <div><small>Model score</small><b className={over ? 'over' : undefined}>{score == null ? '—' : formatScore(score, track.threshold)}</b></div>
        <div><small>Threshold</small><b title={track.threshold == null ? undefined : String(track.threshold)}>{track.threshold == null ? '—' : formatThreshold(track.threshold)}</b></div>
        {!demo && !still && <div><small>Flagged {unit}s</small><b>{total}</b></div>}
        {track.samples.length > 0 && analysis.media.media_kind !== 'image' && <div aria-live="polite">
          <small>At {clock(currentTime)}</small><b>{here ? formatScore(here.raw_score, track.threshold) : '—'}</b>
        </div>}
      </div>
      {items.length > 0 && <FrameStrip items={items} thumbs={thumbs} video={video && track.modality === 'video'} still={still}
        ariaLabel={`${track.task} ${still ? 'flagged image' : 'flagged frames'}`}/>}
      {explainable && <ScoreExplain analysis={analysis} run={run} currentTime={currentTime} frameRate={frameRate}
        result={explanations[run.id]} state={explainStates[run.id]} onExplain={onExplain} inTransport={explainInTransport}
        showMap={showMap} onShowMap={onShowMap} onSeek={onSeek}/>}
      {run && <details className="model-card-details">
        <summary>Run details</summary>
        <dl className="fx-props">
          <div><dt>Decision threshold</dt><dd>{run.threshold.toString()} ({decisionRuleTag(run.threshold_source)})</dd></div>
          <div><dt>Estimated probability</dt><dd>{formatCalibrated(run.calibrated_probability, run.calibration)}</dd></div>
          {formatEvidence(run.calibration) && <div><dt>Evidence strength</dt><dd>{formatEvidence(run.calibration)}</dd></div>}
          {calibrationBasis(run.calibration) && <div><dt>Calibration basis</dt><dd>{calibrationBasis(run.calibration)}</dd></div>}
          <div><dt>Calibration version</dt><dd>{run.calibration_version ?? 'Not fitted'}</dd></div>
          <div><dt>Version</dt><dd>{run.model_version}</dd></div>
          <div><dt>Preprocessing version</dt><dd>{run.preprocessing_version}</dd></div>
          {!!run.samples?.length && <div><dt>Scored samples</dt><dd>{run.samples.length}</dd></div>}
          {run.coverage && <div className="fx-wide"><dt>Screened coverage</dt><dd>{coverageDescription(run, undefined, analysis.media.media_kind)}</dd></div>}
          {outcome?.coverage && <div className="fx-wide"><dt>Coverage note</dt><dd>{outcome.coverage}</dd></div>}
        </dl>
        {!!run.notes.length && <ul className="wb-det-notes">{run.notes.map((note, index) => <li key={index}>{formatScreeningNote(note)}</li>)}</ul>}
      </details>}
      </div>
    </article>;
  }

  return <section className="fx-panel mx-panel" aria-labelledby="mx-title">
    <h2 id="mx-title" className="visually-hidden">Models</h2>
    {!tracks.length && !checks.length && <p className="report-empty">No detector runs were recorded for this analysis.</p>}
    {(tracks.length > 0 || checks.length > 0) && <SubSplit nav={<SubNav label="Choose a model" controls={`mx-body-${activeKey}`} active={activeKey}
      onSelect={key => {
        if (checks.some(item => checkKey(item.technique) === key)) { setPickedCheck(key); return; }
        setPickedCheck(null);
        if (selectedRunId !== key) onSelectRun(key);
      }}
      items={[...tracks.map((item): SubNavItem => {
        const score = item.runScore != null && Number.isFinite(item.runScore) ? item.runScore : null;
        const over = score != null && item.threshold != null && score >= item.threshold;
        const flagged = detectorMoments(item).total > 0 || over;
        return {key: item.key, label: item.task, tone: flagged ? 'flag' : score == null ? 'muted' : 'ok',
          badge: score == null ? '—' : formatScore(score, item.threshold),
          badgeLabel: score == null ? 'No model score' : `Model score ${formatScore(score, item.threshold)}${item.threshold == null ? '' : `, threshold ${formatThreshold(item.threshold)}`}`,
          meter: score == null ? undefined : {value: score, threshold: item.threshold},
          title: `${item.task} · ${item.model}`};
      }), ...checks.map(item => ({key: checkKey(item.technique), label: item.title,
        tone: (item.intervals.length ? 'lead' : item.status === 'measured' ? 'ok' : 'muted') as 'lead' | 'ok' | 'muted',
        badge: item.intervals.length ? String(item.intervals.length) : '—',
        badgeLabel: item.intervals.length ? `${item.intervals.length} intervals to review` : 'No model score',
        title: `${item.title} · ${checkModelName(item)} · ${CHECK_STATUS[item.status]}`}))]}/>}>
      {track && detail(track)}
      {shownCheck && <CheckCard check={shownCheck} onSeek={onSeek} id={`mx-body-${checkKey(shownCheck.technique)}`}/>}
    </SubSplit>}
    <Terms/>
  </section>;
}
