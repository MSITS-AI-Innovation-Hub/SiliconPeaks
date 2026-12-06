'use client';

import {calibrationBasis, decisionRuleTag, formatCalibrated, formatEvidence, formatScore, formatThreshold} from '../../lib/api';
import {clock, type AnalysisDetail, type Finding} from '../../lib/workflow';
import {Terms} from '../terms';
import {CHECK_STATUS, checkModelName, modelReviewChecks, ReviewChecks, supplementaryChecks} from '../review-checks';
import {coverageDescription, formatScreeningNote, framesScored} from '../../lib/report-presentation';
import {isStill} from './findings-inspector';
import {buildTracks} from './evidence-tracks';
import {FrameStrip, type FrameItem} from './frame-thumbs';
import {isDemo, runOutcome, technicalRunStatus} from './officer-summary';

const MAX_FRAMES = 8;
/** Thresholds can be long fitted values (e.g. 0.9967585…); four significant digits read cleanly. */

type Track = ReturnType<typeof buildTracks>[number];
type Moment = {time: number; score: number; finding: Finding | null};

/**
 * The moments a detector highlights in the summary: only its flagged findings. Per-frame scores
 * below the threshold belong to Technical details. Never combined across detectors.
 */
/** How many detectors flagged and how many frames/moments they flagged, for tab badges and the summary line. */
export function flaggedSummary(analysis: AnalysisDetail, tracks = buildTracks(analysis)): {detectors: number; total: number; moments: number} {
  let detectors = 0;
  let moments = 0;
  for (const track of tracks) {
    const {total} = detectorMoments(track);
    const score = track.runScore != null && Number.isFinite(track.runScore) ? track.runScore : null;
    const fileLevel = score != null && track.threshold != null && score >= track.threshold;
    if (total > 0 || fileLevel) detectors += 1;
    moments += total;
  }
  return {detectors, total: tracks.length, moments};
}

export function detectorMoments(track: Track): {moments: Moment[]; flagged: boolean; total: number} {
  const moments = track.findings.map(({finding}) => ({time: finding.start_time, score: finding.raw_score, finding}))
    .sort((a, b) => b.score - a.score || a.time - b.time);
  return {moments: moments.slice(0, MAX_FRAMES).sort((a, b) => a.time - b.time), flagged: moments.length > 0, total: moments.length};
}

/** Every time the dashboard will show a thumbnail for, so one frame grabber can serve all cards. */
export function dashboardFrameTimes(analysis: AnalysisDetail): number[] {
  const model = buildTracks(analysis).flatMap(track => detectorMoments(track).moments.map(item => item.time));
  const forensic = (analysis.forensics ?? []).flatMap(check => check.findings.flatMap(item => typeof item.time_seconds === 'number' ? [item.time_seconds] : []));
  return [...model, ...forensic];
}

export function ModelsDashboard({analysis, technical, thumbs, selectedId, onSeek, onSelectFinding}: {
  analysis: AnalysisDetail;
  technical: boolean;
  thumbs: Record<string, string>;
  selectedId: string | null;
  onSeek: (time: number) => void;
  onSelectFinding: (finding: Finding) => void;
}) {
  const runs = new Map(analysis.model_runs.map(run => [run.id, run]));
  const tracks = buildTracks(analysis).filter(track => {
    if (technical) return true;
    const run = runs.get(track.key);
    if (run && run.status !== 'functional') return false;
    return Number.isFinite(track.runScore) ||
      track.findings.some(({finding}) => Number.isFinite(finding.raw_score)) ||
      track.samples.some(sample => Number.isFinite(sample.raw_score));
  });
  // A still image is shown like one video frame: thumbnails are the image itself.
  const video = analysis.media.media_kind === 'video' || analysis.media.media_kind === 'image';
  const still = isStill(analysis.media.media_kind);
  const demo = isDemo(analysis);
  const modelChecks = modelReviewChecks(analysis.review_checks).filter(check => technical || check.status === 'measured');
  return <section className="models-dash" aria-labelledby="models-dash-title">
    <h2 id="models-dash-title" className="visually-hidden">Models that ran</h2>
    {!tracks.length && !modelChecks.length && <p className="technical-empty">No model scores to show. See Technical details for run status.</p>}
    {tracks.map(track => {
      const run = runs.get(track.key);
      const score = track.runScore != null && Number.isFinite(track.runScore) ? track.runScore : null;
      const over = score != null && track.threshold != null && score >= track.threshold;
      const {moments, flagged, total} = detectorMoments(track);
      const outcome = run ? runOutcome(analysis, run) : null;
      const face = run?.coverage?.mode === 'face_alignment_v1' ? run.coverage : null;
      const coverage = !technical && face?.complete && face.frames_scored === face.frames_sampled && outcome?.coverage
        ? `${framesScored(face, analysis.media.media_kind)}.`
        : outcome?.coverage;
      // A file-level score at or above the threshold flags the run without pointing at a moment.
      const fileLevelFlag = !flagged && score != null && track.threshold != null && score >= track.threshold;
      const items: FrameItem[] = moments.map(moment => ({
        key: `${track.key}-${moment.time}`,
        time: moment.time,
        value: formatScore(moment.score, track.threshold),
        tone: 'flag',
        current: moment.finding?.id === selectedId,
        label: `${track.task}${still ? '' : ` at ${clock(moment.time)}`}, model score ${formatScore(moment.score, track.threshold)}, flagged`,
        onOpen: () => moment.finding ? onSelectFinding(moment.finding) : onSeek(moment.time),
      }));
      // Both views agree on whether a detector flagged; Technical details adds run health otherwise.
      const flaggedOutcome = outcome?.state === 'flagged';
      const status = technical && !flaggedOutcome ? (run ? technicalRunStatus(run) : 'Completed') : outcome?.label ?? 'Flagged for review';
      const statusTone = flaggedOutcome ? 'flag' : technical ? (status === 'Completed' ? 'ok' : 'warn') : outcome?.state === 'checked' ? 'ok' : 'warn';
      return <article key={track.key} className={`model-card${technical ? ' trace-scope' : ''}${flagged || fileLevelFlag ? ' has-flags' : ''}`} aria-label={`${track.task} detector`}>
        <header>
          <span className="model-card-name"><b>{track.task}</b><small>{track.model}</small></span>
          <span className="model-card-badges">
            {/* A flag shows once: the card's amber tint and score. The page header already says "Flagged for review". */}
            {statusTone !== 'flag' && <span className={`model-status ${statusTone}`}>{status}</span>}
          </span>
        </header>
        {coverage && <p className="model-card-coverage">{coverage}</p>}
        <div className="model-card-score">
          <span className="model-score-label">Model score</span>
          {score == null ? <span className="model-score-missing">Not available</span> : <>
            <i className="wb-meter" aria-hidden="true"><i className={over ? 'over' : undefined} style={{width: `${Math.min(100, Math.max(0, score * 100))}%`}}/>{track.threshold != null && <i className="wb-meter-threshold" style={{left: `${Math.min(100, Math.max(0, track.threshold * 100))}%`}}/>}</i>
            <b className="model-score-value">{formatScore(score, track.threshold)}</b>
          </>}
          {track.threshold != null && <small title={String(track.threshold)}>Threshold {formatThreshold(track.threshold)} ({track.rule})</small>}
        </div>
        {/* Per-frame scores live on the evidence timeline; the card matches the summary view. */}
        <div className="model-card-frames">
          <p className="model-frames-head">{demo ? `${still ? 'The image is' : 'Frames are'} hidden for demonstration values.`
            : still ? (flagged || fileLevelFlag ? 'The image reached the threshold.' : track.samples.length ? 'The image did not reach the threshold.' : 'Sample scores were not recorded.')
            : flagged ? `${total} flagged ${video ? 'frame' : 'moment'}${total === 1 ? '' : 's'}${total > moments.length ? ` · top ${moments.length} by score` : ''}`
            : fileLevelFlag ? 'This check flagged the recording without returning a specific timestamp. Review the full recording.'
            : track.samples.length ? `No ${video ? 'frames' : 'moments'} reached the threshold.` : 'Sample scores were not recorded.'}</p>
          {!demo && items.length > 0 && <FrameStrip items={items} thumbs={thumbs} video={video && track.modality === 'video'} still={still}
            ariaLabel={`${track.task} ${still ? 'flagged image' : 'highlighted frames'}`}/>}
        </div>
        {technical && run && <details className="model-card-details">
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
          </dl>
          {!!run.notes.length && <ul className="wb-det-notes">{run.notes.map((note, index) => <li key={index}>{formatScreeningNote(note)}</li>)}</ul>}
        </details>}
      </article>;
    })}
    {modelChecks.map(check => {
      const count = check.intervals.length;
      const ok = check.status === 'measured';
      return <article key={check.technique} className={`model-card${technical ? ' trace-scope' : ''}`} aria-label={`${check.title} detector`}>
        <header>
          <span className="model-card-name"><b>{check.title}</b><small>{checkModelName(check)}</small></span>
          <span className="model-card-badges"><span className={`model-status ${ok ? 'ok' : 'warn'}`}>{ok ? 'No model score' : CHECK_STATUS[check.status]}</span></span>
        </header>
        <p className="model-card-coverage">{check.summary}</p>
        <div className="model-card-frames">
          <p className="model-frames-head">{count ? `${count} interval${count === 1 ? '' : 's'} to review` : ok ? 'No intervals were marked.' : 'No intervals are available.'}</p>
          {count > 0 && <ul className="fx-notices" aria-label={`${check.title} intervals`}>
            {check.intervals.map((item, row) => {
              const start = typeof item.start_time === 'number' ? item.start_time : null;
              const end = typeof item.end_time === 'number' ? item.end_time : null;
              if (start == null) return null;
              return <li key={row}><button type="button" className="fx-time" onClick={() => onSeek(start)} aria-label={`Go to ${clock(start)}`}>
                {end == null ? clock(start) : `${clock(start)}–${clock(end)}`}</button></li>;
            })}
          </ul>}
        </div>
        {!!check.limitations.length && <p className="model-card-coverage">{check.limitations.join(' ')}</p>}
      </article>;
    })}
    {technical && <ReviewChecks checks={supplementaryChecks(analysis.review_checks)} tabs/>}
    <Terms/>
  </section>;
}
