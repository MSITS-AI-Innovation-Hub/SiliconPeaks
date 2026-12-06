import type {AnalysisDetail} from '../../lib/workflow';
import {screeningResult} from '../workspace/officer-summary';

/**
 * What the assistant sidebar knows about the case open on the page. It only steers the suggested prompts
 * and the context label; answers come from the backend, which reads the stored case record itself.
 */
export interface AssistantCaseFacts {
  id: string;
  title: string;
  mediaKind: string;
  /** At least one detector crossed its development threshold. */
  flagged: boolean;
  hasVideoModels: boolean;
  hasAudioModels: boolean;
  hasAttribution: boolean;
}

export function caseFacts(analysis: AnalysisDetail): AssistantCaseFacts {
  return {
    id: analysis.id,
    title: analysis.title || analysis.media.filename,
    mediaKind: analysis.media.media_kind,
    flagged: screeningResult(analysis).state === 'flagged',
    hasVideoModels: analysis.model_runs.some(run => run.modality === 'video'),
    hasAudioModels: analysis.model_runs.some(run => run.modality === 'audio'),
    hasAttribution: analysis.findings.some(finding => !!finding.attribution?.available || !!finding.attribution_method),
  };
}

export interface SuggestedPrompt {title: string; detail: string; question: string}

/**
 * Prompt cards for the empty conversation. Questions are worded so every backend provider (including the
 * deterministic rules assistant) can answer them from the stored case, and none ask for a verdict or a
 * combined score: detectors are reported separately and are screening signals only.
 */
export function suggestedPrompts(facts: AssistantCaseFacts | null): SuggestedPrompt[] {
  const prompts: SuggestedPrompt[] = [{
    title: 'Explain these detection results',
    detail: 'Each finding with its model score and review status.',
    question: 'Summarize the findings in this case and what each model score means.',
  }];
  if (!facts || facts.flagged) prompts.push({
    title: 'Why was this flagged for review?',
    detail: 'The time spans and model scores behind the review flag.',
    question: 'Which portions should I review, and why were they flagged?',
  });
  if (!facts || facts.hasVideoModels) prompts.push({
    title: 'Which video findings scored highest?',
    detail: 'Highest model scores, each against its own threshold.',
    question: 'Which video findings scored highest?',
  });
  if (facts?.hasAttribution) prompts.push({
    title: 'What does the attribution view show?',
    detail: 'What highlighted regions mean, and what they do not prove.',
    question: 'What does the attribution view show for these findings?',
  });
  if (facts?.hasAudioModels && !facts.hasVideoModels) prompts.push({
    title: 'Explain the audio timeline',
    detail: 'How masking audio windows changed the screening score.',
    question: 'Explain the audio occlusion timeline.',
  });
  prompts.push({
    title: 'Summarize the forensic findings',
    detail: 'A draft summary built from the findings you have reviewed.',
    question: 'Draft a summary of the reviewed findings for my report.',
  });
  return prompts.slice(0, 4);
}
