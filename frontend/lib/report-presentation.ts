import type {ComponentResult, FaceCoverage, Report} from './api';
import {detectorTask, isStill} from '../components/workspace/findings-inspector';

export function receivedCopyDisposition(report: Report): string {
  if (report.processing?.media_storage === 'saved') return 'Recorded as retained in DeepTrace at screening.';
  if (report.processing?.media_storage === 'unavailable') return 'The uploaded file was not retained.';
  return 'Retention was not recorded.';
}

/** DeepTrace records who created the report; signatures are written on the printed report (SWGDE 18-Q-002 §5.7). */
export const REPORT_AUTHORIZATION = 'DeepTrace records who created this report but no electronic signature. The examiner and reviewers sign and date the printed report.';
/** Sign-off lines: authorization (SWGDE 18-Q-002 §5.7) and independent review (SWGDE 23-V-001 §8, 18-V-001 §4.4.3). */
export const SIGN_OFF = ['Examiner', 'Technical review', 'Admin review'];
export const SIGNATURE_LINE = 'Name ____________  Signature ____________  Date ________';

export function formatScreeningNote(note: string) {
  return note
    .replace("Each detector's recorded development/default decision rule is not a validated DPS operational threshold.", 'The recorded decision rules are provisional.')
    .replace('Small matched-domain benchmark only; not a validated DPS operational threshold.', 'The benchmark covered a small set of similar recordings.');
}

export function audioCoverage(component: Pick<ComponentResult,'coverage'>, duration?:number|null) {
  if (component.coverage && component.coverage.mode !== 'face_alignment_v1') return `${component.coverage.analyzed_seconds.toFixed(2)} of ${component.coverage.duration_seconds.toFixed(2)} seconds screened (${component.coverage.windows} window${component.coverage.windows === 1 ? '' : 's'})`;
  return `Opening ${Math.min(duration ?? 4.0375,4.0375).toFixed(2)} seconds screened`;
}

/** "N of M sampled frames scored", or for a still image whether its one face was scored. */
export function framesScored(c: Pick<FaceCoverage, 'frames_scored' | 'frames_sampled'>, mediaKind?: string | null) {
  if (isStill(mediaKind)) return c.frames_scored > 0 ? 'Aligned face scored' : 'No aligned face scored';
  return `${c.frames_scored} of ${c.frames_sampled} sampled frames scored`;
}

export function coverageDescription(component: Pick<ComponentResult,'coverage'>, duration?:number|null, mediaKind?: string | null) {
  const c = component.coverage;
  if (c?.mode !== 'face_alignment_v1') return audioCoverage(component,duration);
  const caveat = 'No detected face does not establish that no face is present.';
  if (isStill(mediaKind)) {
    const reason = c.frames_scored > 0 ? 'a face was detected and aligned'
      : c.frames_with_unalignable_face > 0 ? 'a face was detected but could not be aligned' : 'no face was detected';
    return `${framesScored(c, mediaKind)}: ${reason}. ${caveat}`;
  }
  return `${framesScored(c)}; ${c.frames_without_detected_face} with no detected face; ${c.frames_with_unalignable_face} with a detected face that could not be aligned. ${caveat}`;
}

export function limitedFaceCoverage(run: {coverage?:ComponentResult['coverage']; coverage_limited?:boolean; notes?:string[]}) {
  const c = run.coverage;
  if (run.coverage_limited || (c?.mode === 'face_alignment_v1' && c.frames_scored * 2 < c.frames_sampled)) return true;
  // Preserve coverage warnings in older stored runs, which have only runner notes.
  return !!run.notes?.some(note => {
    const match = /^Scored (\d+) of (\d+) sampled frames/.exec(note);
    return note === 'LIMITED_FACE_COVERAGE' || (match != null && Number(match[1]) * 2 < Number(match[2]));
  });
}

function task(component: ComponentResult, index: number) {
  return component.task ?? (component.component === 'audio' ? 'audio_spoof' : /community|commfor|scene/i.test(component.model_name) ? 'synthetic_video' : index === 0 ? 'face_manipulation' : 'synthetic_video');
}

/** Screening-question names. The synthetic_video question is about a synthetic image when the file is a still. */
export function taskLabel(task: 'face_manipulation' | 'synthetic_video' | 'audio_spoof', mediaKind?: string | null) {
  if (task === 'synthetic_video') return isStill(mediaKind) ? 'Synthetic image' : 'Synthetic video';
  return ({face_manipulation: 'Face manipulation', audio_spoof: 'Synthetic audio'})[task];
}

/**
 * Detector name. The same mapping as the workspace (detectorTask), so a detector is called the same everywhere.
 * Pass the report's media kind so a still image is not described as video.
 */
export function label(component: ComponentResult, index: number, mediaKind?: string | null) {
  const named = detectorTask(component.model_name, mediaKind);
  if (named !== component.model_name) return named;
  return taskLabel(task(component, index), mediaKind);
}

export function score(component: ComponentResult) {
  const value = component.raw_score ?? component.synthetic_confidence;
  return value != null && Number.isFinite(value) ? value : null;
}

/** Stable reorder: items needing review first, the rest after; each group keeps its original order. Not a ranking. */
export function flaggedFirst<T>(items: readonly T[], isFlagged: (item: T) => boolean): T[] {
  const marks = items.map(item => isFlagged(item));
  return [...items.filter((_, index) => marks[index]), ...items.filter((_, index) => !marks[index])];
}

export function flagged(component: ComponentResult) {
  return component.status === 'functional' && (
    component.anomalies?.some(item => item.code.startsWith('ELEVATED_')) ||
    (score(component) != null && component.threshold != null && score(component)! >= component.threshold) ||
    component.timestamps_seconds.length > 0
  );
}

export function outcome(component: ComponentResult) {
  if (component.status === 'stub') return {text: 'Demo only', tone: 'neutral'};
  if (component.status === 'not_applicable') return {text: 'Not applicable', tone: 'neutral'};
  if (flagged(component)) return {text: 'Flagged', tone: 'review'};
  if (component.status !== 'functional' || score(component) == null) return {text: 'Incomplete', tone: 'incomplete'};
  if (component.anomalies?.some(item => item.code === 'LIMITED_FACE_COVERAGE')) return {text: 'Limited coverage', tone: 'incomplete'};
  if (component.threshold == null || !Number.isFinite(component.threshold)) return {text: 'Score only', tone: 'incomplete'};
  return {text: 'No flags', tone: 'neutral'};
}

/** Samples at or above the detector's threshold, out of all scored samples. */
export function samplesAtOrAbove(component: ComponentResult) {
  const samples = component.samples ?? [];
  const threshold = component.threshold;
  return {count: threshold == null ? 0 : samples.filter(sample => sample.raw_score >= threshold).length, total: samples.length};
}

/** One factual line per detector: the numbers its decision rule was applied to. */
export function ruleFact(component: ComponentResult, index: number, mediaKind?: string | null) {
  const value = score(component);
  if (component.status !== 'functional' || value == null) return `${label(component, index, mediaKind)}: no score (${component.status.replaceAll('_', ' ')}).`;
  const parts = [`model score ${value.toFixed(3)}`, component.threshold == null ? 'no threshold recorded' : `threshold ${component.threshold}`];
  const {count, total} = samplesAtOrAbove(component);
  if (total) parts.push(`${count} of ${total} samples at or above threshold`);
  if (component.coverage?.mode === 'face_alignment_v1') parts.push(framesScored(component.coverage, mediaKind));
  parts.push(flagged(component) ? 'decision rule met' : 'decision rule not met');
  return `${label(component, index, mediaKind)}: ${parts.join('; ')}.`;
}

/**
 * Report headline. States counts and rules only; it never says media is or is not manipulated.
 * `tone`, `missing` and the demo title are a benchmark contract (backend experiments/tool_evaluation.py).
 */
export function assessment(report: Report) {
  const kind = report.media?.media_kind;
  const still = isStill(kind);
  const applicable = report.components.filter(item => item.status !== 'not_applicable');
  const missing = applicable.filter(item => item.status !== 'functional' || score(item) == null || (!flagged(item) && (item.threshold == null || !Number.isFinite(item.threshold)))).length;
  const scored = applicable.filter(item => item.status === 'functional' && score(item) != null);
  const limitedFace = report.components.filter(item => item.anomalies?.some(anomaly => anomaly.code === 'LIMITED_FACE_COVERAGE'));
  const limited = report.anomalies.some(item => item.code === 'LIMITED_FACE_COVERAGE') || limitedFace.length > 0;
  const met = report.components.filter(flagged);
  if (report.components.some(item => item.status === 'stub')) return {tone: 'neutral', title: 'Demonstration results', summary: 'Placeholder components ran; their values are not model outputs.', next: 'Screen the file with the configured detectors.', missing};
  if (met.length || report.anomalies.some(item => item.code.startsWith('ELEVATED_'))) return {tone: 'review',
    title: `${met.length} of ${scored.length} detector${scored.length === 1 ? '' : 's'} met the decision rule`,
    summary: met.map(item => ruleFact(item, report.components.indexOf(item), kind)).join(' '),
    next: 'Review the flagged material and record the opinion (section 8).', missing};
  if (!applicable.length || missing) return {tone: 'incomplete', title: 'Screening incomplete',
    summary: `${missing} of ${applicable.length} detector${applicable.length === 1 ? '' : 's'} returned no usable score.`,
    next: 'Repeat the screening or request forensic review before relying on this result.', missing};
  if (limited) return {tone: 'incomplete', title: 'Limited screening coverage',
    summary: limitedFace.map(item => `${label(item, report.components.indexOf(item), kind)}: ${still ? 'the image contained no alignable face.'
      : item.coverage?.mode === 'face_alignment_v1' ? `${framesScored(item.coverage)} (fewer than half).`
      : 'fewer than half of sampled frames contained an alignable face.'}`).join(' ')
      || (still ? 'The image contained no alignable face.' : 'Fewer than half of sampled frames contained an alignable face.'),
    next: 'Review the coverage gaps and request forensic review where needed.', missing};
  const unscreened = report.screening?.tasks_not_screened.length ? ' Only the selected models ran; see Not screened.' : '';
  return {tone: 'neutral', title: 'No detector met its decision rule',
    summary: `None of ${scored.length} scored detector${scored.length === 1 ? '' : 's'} met its decision rule. This does not establish authenticity.${unscreened}`,
    next: `Review the ${still ? 'image' : 'recording'} and its source, then record the opinion (section 8).`, missing};
}

export function time(value: number) {
  return `${String(Math.floor(value / 60)).padStart(2, '0')}:${(value % 60).toFixed(1).padStart(4, '0')}`;
}

export function observation(code: string, description: string, mediaKind?: string | null) {
  const still = isStill(mediaKind);
  return ({
    ELEVATED_FRAME_SCORE: {title: 'Face check', description: still ? 'The aligned face crop scored at or above the decision threshold.' : 'One or more aligned face crops scored at or above the decision threshold.'},
    ELEVATED_GENERATED_SCENE_SCORE: still
      ? {title: 'Synthetic image check', description: 'Whole-image score is at or above the decision threshold.'}
      : {title: 'Synthetic video check', description: 'Mean whole-frame score is at or above the decision threshold.'},
    ELEVATED_SPOOF_SCORE: {title: 'Speech check', description: 'One or more audio windows scored at or above the decision threshold.'},
    ELEVATED_GAN_ARTIFACT_SCORE: {title: still ? 'GAN artifact check (image)' : 'GAN artifact check (video)', description: still ? 'Learned synthesis-artifact score is at or above the decision threshold.' : 'Mean learned synthesis-artifact score is at or above the decision threshold.'},
    ELEVATED_VOCODER_ARTIFACT_SCORE: {title: 'Vocoder artifact check (audio)', description: 'One or more audio windows scored at or above the decision threshold.'},
    LIMITED_FACE_COVERAGE: {title: 'Face coverage', description: still ? 'The image contained no alignable face.' : 'Fewer than half of sampled frames contained an alignable face.'},
  } as Record<string, {title: string; description: string}>)[code] ?? {title: code.replaceAll('_', ' ').toLowerCase(), description};
}

export const REPORT_STATUS_LABELS = {
  // 'submitted' and 'in_review' only appear on reports saved before the review step was removed.
  draft: 'Draft', submitted: 'Draft', in_review: 'Draft', reviewed: 'Report created',
} as const;
