import type {ScreeningTask} from '../../lib/api';
import {clock, type Finding} from '../../lib/workflow';

const DETECTOR_TASKS: {match: RegExp; label: string; task: ScreeningTask}[] = [
  {match: /CNNDetection/i, label: 'GAN artifacts (video)', task: 'synthetic_video'},
  {match: /LFCC-LCNN/i, label: 'Vocoder artifacts (audio)', task: 'audio_spoof'},
  {match: /efficientnet|xception|effort/i, label: 'Face manipulation', task: 'face_manipulation'},
  {match: /community forensics|commfor|scene/i, label: 'Synthetic video', task: 'synthetic_video'},
  {match: /aasist|nes2net/i, label: 'Synthetic audio', task: 'audio_spoof'},
];

/** True for an uploaded still: one image, no timeline, no frames. */
export const isStill = (mediaKind?: string | null) => mediaKind === 'image';

/**
 * Detector name. Pass the analysed file's media kind: the whole-frame check answers the
 * synthetic_video question for both stills and videos, but on a still it is a synthetic image.
 */
export function detectorTask(modelName: string, mediaKind?: string | null) {
  const label = DETECTOR_TASKS.find(item => item.match.test(modelName))?.label ?? modelName;
  if (!isStill(mediaKind)) return label;
  return label === 'Synthetic video' ? 'Synthetic image' : label === 'GAN artifacts (video)' ? 'GAN artifacts (image)' : label;
}

/** Screening question (ComponentResult.task) a workflow model run answers, inferred from its model name. */
export function detectorQuestion(modelName: string): ScreeningTask | null {
  return DETECTOR_TASKS.find(item => item.match.test(modelName))?.task ?? null;
}

export function FindingPicker({findings, selected, onSelect, mediaKind}: {
  findings: Finding[];
  selected: Finding | null;
  onSelect: (finding: Finding) => void;
  mediaKind?: string | null;
}) {
  const index = Math.max(0, findings.findIndex(finding => finding.id === selected?.id));
  const current = findings[index];
  const still = isStill(mediaKind);
  const name = current ? detectorTask(current.model_name, mediaKind) : '';
  return <div className="finding-picker">
    <div className="finding-picker-bar">
      <button type="button" className="finding-step" aria-label="Previous finding" disabled={index === 0} onClick={() => onSelect(findings[index - 1])}>‹</button>
      {current && <span className="finding-picker-label" title={still ? name : `${name} · ${clock(current.start_time)}`}>
        <b>{name}</b>{!still && <> · {clock(current.start_time)}</>}
      </span>}
      <span className="finding-count" aria-live="polite">{index + 1} / {findings.length}</span>
      <button type="button" className="finding-step" aria-label="Next finding" disabled={index === findings.length - 1} onClick={() => onSelect(findings[index + 1])}>›</button>
    </div>
    {current && <p className="finding-picker-meta">
      {!still && <span>{clock(current.start_time)}–{clock(current.end_time)}</span>}
      <span>Model score {current.raw_score.toFixed(2)}</span>
      <span>Threshold {current.threshold.toFixed(2)}</span>
    </p>}
  </div>;
}
