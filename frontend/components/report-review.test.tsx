import {afterEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {ReportReview} from './report-review';

const {createCaseReport, getAnalysis, saveCaseReport} = vi.hoisted(() => ({createCaseReport: vi.fn(), getAnalysis: vi.fn(), saveCaseReport: vi.fn()}));
vi.mock('../lib/workflow', async importOriginal => {
  const actual = await importOriginal<typeof import('../lib/workflow')>();
  const sections = (assessment: string) => Object.fromEntries(actual.REPORT_SECTIONS.map(section => [section.key,
    section.key === 'investigator_assessment' ? {text: assessment, origin: 'human'} : {text: `AI ${section.label}`, origin: 'ai'}]));
  return {
    ...actual,
    createCaseReport,
    getAnalysis,
    getCaseReport: vi.fn(async () => ({id: 'r', analysis_id: 'case-1', status: 'draft', ai_original: sections(''), current: sections(''), revisions: []})),
    getAnalysisMedia: vi.fn(async () => new Blob(['video'])),
    saveCaseReport,
  };
});
const record = {
  report_id: 'rep-1', generated_at: '2026-11-28T00:00:00Z', workflow_status: 'draft', analysis_id: 'case-1',
  media: {filename: 'clip.mp4', media_kind: 'video', size_bytes: 6_000_000, duration_seconds: 10, container: 'mp4', sha256: 'ab'.repeat(32)},
  components: [{component: 'video', task: 'synthetic_video', status: 'functional', model_name: 'Community Forensics ViT-S/384', model_version: 'v1',
    raw_score: .98, synthetic_confidence: .98, threshold: .5, threshold_validated: false, num_samples: 1, timestamps_seconds: [3], notes: [],
    samples: [{start_time: 3, end_time: 4, raw_score: .98}]}],
  anomalies: [], disclaimer: 'Advisory.', summary: 'Narrative.', recommended_action: 'Review.', examination_scope: 'Screening only.',
  review_status: 'Pending', overall_synthetic_confidence: null, integrity: {}, methods: [], limitations: ['Recorded limitation.'], references: [],
};
vi.mock('../lib/api', async importOriginal => ({...await importOriginal<typeof import('../lib/api')>(), getReport: vi.fn(async () => record)}));
vi.mock('./auth', () => ({useAuth: () => ({token: 'token', role: 'investigator', expire: vi.fn()})}));

URL.createObjectURL = vi.fn(() => 'blob:video');
URL.revokeObjectURL = vi.fn();

function analysis(status = 'AI_SCREENING_COMPLETE') {
  return {
    id: 'case-1', title: 'clip.mp4', status, owner: 'o', media_kind: 'video', created_at: '2026-11-28T00:00:00Z', finding_count: 1,
    legacy_report_id: 'rep-1', limitation: '', development_mock: false, comments: [],
    media: {filename: 'clip.mp4', media_kind: 'video', content_type: 'video/mp4', size_bytes: 6_000_000, sha256: 'ab'.repeat(32), duration_seconds: 10, container: 'mp4'},
    model_runs: [{id: 'run-1', modality: 'video', model_name: 'Community Forensics ViT-S/384', model_version: 'v1', status: 'functional', threshold: 0.5,
      raw_score: 0.98, calibrated_probability: null, calibration_version: null, preprocessing_version: 'p', notes: [], development_mock: false}],
    findings: [{id: 'f1', modality: 'video', start_time: 3, end_time: 4, model_name: 'Community Forensics ViT-S/384', model_version: 'v1',
      preprocessing_version: 'p', raw_logits: null, raw_score: 0.98, normalized_score: null, calibrated_probability: null, threshold: 0.5,
      predicted_class: 'x', attribution_method: null, score_scope: 'window', human_disposition: null, attribution: null, reviews: []}],
  };
}

afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear(); });

it('lays the draft out as a document and blocks Create until the assessment is written', async () => {
  getAnalysis.mockResolvedValue(analysis());
  saveCaseReport.mockImplementation(async (_id: string, current: Record<string, unknown>) => ({id: 'r', analysis_id: 'case-1', status: 'draft', ai_original: current, current, revisions: []}));
  render(<ReportReview id="case-1"/>);
  const paper = await screen.findByRole('article', {name: 'Report'});

  // The editor keeps the numbered outline and puts technical appendices in disclosures.
  const sections = within(paper).getAllByRole('region').filter(item => item.parentElement === paper);
  expect(sections.map(item => item.querySelector('h3')?.textContent)).toEqual([
    '1. Administrative information', '2. Requested examination', '3. Evidence submitted', '4. Evidence integrity and technical preparation',
    '5. Media interrogation and technical metadata', '6. Examination and processing methodology', '7. Observations and findings',
    '7.1. Detector results', '7.2. Video findings', '7.3. Audio findings', '8. Opinions and conclusions',
    '9. Items requiring additional review', '10. Limitations', '11. Disposition of evidence and deliverables', '12. Additional notes',
    '13. Signatures and quality assurance review', '14. Acronyms and abbreviations', '15. References']);
  expect(within(paper).getByText('Appendix A. Detector evidence').closest('details')?.open).toBe(false);
  // AI draft text for fact sections is not printed in the PDF, so it is not shown either.
  expect(within(paper).queryByText('AI Request and scope')).toBeNull();
  // References are numbered and cited in the text.
  expect(within(paper).getByText(/SWGDE 18-Q-002-1.0, Requirements for Report Writing/)).toBeTruthy();
  expect(within(paper).getByText('Recorded limitation.')).toBeTruthy();
  const assessment = within(paper).getByRole('region', {name: 'Opinions and conclusions'});
  expect(within(assessment).getByText('Required')).toBeTruthy();
  expect(within(paper).getByRole('link', {name:'View findings'}).getAttribute('href')).toBe('#report-section-video_findings');
  const create = screen.getByRole('button', {name: 'Create report'}) as HTMLButtonElement;
  expect(create.disabled).toBe(true);

  // Facts render as tables, with scores labelled and never fused.
  expect(within(paper).getAllByText('ab'.repeat(32))).toHaveLength(2);
  expect(within(paper).getByText('DeepTrace records who created this report but no electronic signature. The examiner and reviewers sign and date the printed report.')).toBeTruthy();
  expect(within(paper).getByRole('textbox', {name: 'Submitting agency case number'})).toBeTruthy();
  expect(within(paper).getAllByText('Development rule').length).toBeGreaterThan(0);

  const input = within(assessment).getByRole('textbox', {name: 'Investigator assessment'});
  expect(input).toHaveProperty('required', true);
  fireEvent.click(screen.getByRole('button', {name: 'Write required assessment'}));
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, {target: {value: 'Frames 3–4 show lighting drift.'}});
  expect(create.disabled).toBe(false);

  // Selecting a segment in the report seeks the evidence player.
  const video = within(paper).getByRole('region', {name: 'Video findings'});
  fireEvent.click(within(video).getByRole('button', {name: 'Show 00:03.0 - 00:04.0'}));
  expect((screen.getByRole('complementary', {name: 'Evidence'}).querySelector('video') as HTMLVideoElement).currentTime).toBe(3);

  createCaseReport.mockImplementation(async () => {
    expect(saveCaseReport).toHaveBeenCalledWith('case-1', expect.objectContaining({
      investigator_assessment: {text: 'Frames 3–4 show lighting drift.', origin: 'human'},
    }), 'token');
    return analysis('FINALIZED');
  });
  fireEvent.click(create);
  await waitFor(() => expect(screen.queryByRole('button', {name: 'Create report'})).toBeNull());
});

it('is read only once the report is created', async () => {
  getAnalysis.mockResolvedValue(analysis('FINALIZED'));
  render(<ReportReview id="case-1"/>);
  const paper = await screen.findByRole('article', {name: 'Report'});
  expect(screen.queryByRole('button', {name: 'Create report'})).toBeNull();
  expect(screen.getByRole('button', {name: 'Recreate report'})).toBeTruthy();
  expect(within(paper).queryByRole('button', {name: /^Edit /})).toBeNull();
  // Empty written sections read as the PDF prints them.
  expect(within(within(paper).getByRole('region', {name: 'Opinions and conclusions'})).getByText('Not recorded.')).toBeTruthy();
  expect(within(paper).getByText('AI Additional notes')).toBeTruthy();
});

