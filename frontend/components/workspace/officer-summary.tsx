import {type AnalysisDetail, type Finding} from '../../lib/workflow';
import {audioCoverage, coverageDescription, limitedFaceCoverage} from '../../lib/report-presentation';
import {isStill} from './findings-inspector';
import {modelReviewChecks} from '../review-checks';

type ModelRun = AnalysisDetail['model_runs'][number];

function completed(run: ModelRun) {
  return run.status === 'functional' && run.raw_score != null && Number.isFinite(run.raw_score);
}

function flagged(analysis: AnalysisDetail, run: ModelRun) {
  return analysis.findings.some(finding => finding.model_name === run.model_name && finding.modality === run.modality)
    || (completed(run) && run.raw_score! >= run.threshold);
}

export type RunOutcome = {state: 'demo' | 'skipped' | 'missing' | 'flagged' | 'limited' | 'checked'; label: string; coverage: React.ReactNode | null};
const OUTCOME_LABELS: Record<RunOutcome['state'], string> = {
  demo: 'Demonstration only', skipped: 'Not applicable to this recording', missing: 'No usable result',
  flagged: 'Flagged for review', limited: 'Limited coverage', checked: 'Nothing flagged in checked material',
};

export function isDemo(analysis: AnalysisDetail) {
  return analysis.development_mock || analysis.model_runs.some(run => run.development_mock);
}

/** Plain-language outcome of one detector run, with what part of the media it actually covered. */
export function runOutcome(analysis: AnalysisDetail, run: ModelRun): RunOutcome {
  const still = isStill(analysis.media.media_kind);
  const demo = isDemo(analysis);
  const state = demo ? 'demo' : run.status === 'not_applicable' ? 'skipped' : !completed(run) ? 'missing' : flagged(analysis, run) ? 'flagged' : limitedFaceCoverage(run) ? 'limited' : 'checked';
  let coverage: React.ReactNode | null = null;
  if (!demo && completed(run) && run.modality === 'audio' && (run.coverage || /aasist/i.test(run.model_name))) {
    coverage = run.coverage ? audioCoverage(run) : <>Only the opening {Math.min(analysis.media.duration_seconds ?? 4.0375, 4.0375).toFixed(2)} seconds were screened.{(analysis.media.duration_seconds == null || analysis.media.duration_seconds > 4.0375) && ' Later audio was not checked.'}</>;
  } else if (!demo && run.coverage?.mode === 'face_alignment_v1') {
    coverage = coverageDescription(run, undefined, analysis.media.media_kind);
  }
  return {state, label: state === 'skipped' && still ? 'Not applicable to this image' : OUTCOME_LABELS[state], coverage};
}

export function screeningResult(analysis: AnalysisDetail) {
  const applicable = analysis.model_runs.filter(run => run.status !== 'not_applicable');
  const flaggedModels = new Set(analysis.findings.map(finding => finding.model_name));
  for (const run of applicable) {
    if (flagged(analysis, run)) flaggedModels.add(run.model_name);
  }
  const state = isDemo(analysis) ? 'demo'
    : flaggedModels.size ? 'flagged'
    : !applicable.length && modelReviewChecks(analysis.review_checks).length ? 'supplementary'
    : !applicable.length || applicable.some(run => !completed(run) || limitedFaceCoverage(run)) ? 'incomplete'
    : 'unflagged';
  return {state, flaggedModels: [...flaggedModels]};
}

export function OfficerSummary({analysis, onReviewFinding}: {
  analysis: AnalysisDetail;
  selectedId?: string;
  onReviewFinding?: (finding: Finding) => void;
}) {
  const {state} = screeningResult(analysis);
  const demo = state === 'demo';
  const hasFlags = state === 'flagged';
  const firstFinding = analysis.findings.reduce<Finding | undefined>((first, finding) =>
    !first || finding.start_time < first.start_time ? finding : first, undefined);
  const title = demo ? 'Demonstration results only'
    : hasFlags ? 'Signs of possible manipulation flagged'
    : state === 'incomplete' ? 'Screening incomplete'
    : state === 'supplementary' ? 'Supplementary checks finished' : 'No signs of manipulation flagged';
  // Per-detector outcomes, flagged moments and coverage live in the dashboard's Models tab.
  return <section className="officer-summary screening-summary" aria-labelledby="screening-summary-title">
    <header className="screening-status">
      <div>
        <h2 id="screening-summary-title"><span aria-hidden="true" className={hasFlags && !demo ? 'screening-flag' : undefined}>{hasFlags && !demo ? '⚑' : '○'}</span>{title}</h2>
      </div>
      {!demo && firstFinding && onReviewFinding && <button className="secondary-button" type="button" onClick={() => onReviewFinding(firstFinding)}>Review findings <span aria-hidden="true">↓</span></button>}
    </header>
  </section>;
}

export function technicalRunStatus(run: ModelRun) {
  if (run.development_mock) return 'Demonstration only';
  if (run.status === 'not_applicable') return 'Not applicable';
  if (run.status === 'error') return 'Check failed';
  if (!completed(run)) return 'No usable result';
  return limitedFaceCoverage(run) ? 'Limited coverage' : 'Completed';
}
