import {afterEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import type {AnalysisDetail} from '../../lib/workflow';
import {OfficerSummary, screeningResult} from './officer-summary';
import {ModelsDashboard} from './models-dashboard';

/** The case page: the summary headline plus the dashboard's Models tab, where per-detector outcomes now live. */
function Summary({analysis, technical = false, onSelect = vi.fn()}: {analysis: AnalysisDetail; technical?: boolean; onSelect?: (finding: AnalysisDetail['findings'][number]) => void}) {
  return <><OfficerSummary analysis={analysis}/><ModelsDashboard analysis={analysis} technical={technical} thumbs={{}} selectedId={null} onSeek={vi.fn()} onSelectFinding={onSelect}/></>;
}

function analysis(): AnalysisDetail {
  return {
    id: 'case-1', title: 'clip.mp4', status: 'AI_SCREENING_COMPLETE', owner: 'officer',
    media_kind: 'video', created_at: '', finding_count: 0, legacy_report_id: null,
    media: {filename: 'clip.mp4', media_kind: 'video', content_type: 'video/mp4', size_bytes: 1, sha256: 'abc', duration_seconds: 60, container: 'mp4'},
    model_runs: [{id: 'run-1', modality: 'video', model_name: 'Community Forensics', model_version: 'test', status: 'functional', threshold: .5, raw_score: .27, calibrated_probability: null, calibration_version: null, preprocessing_version: 'test', notes: [], development_mock: false}],
    findings: [], comments: [], limitation: 'Advisory only.', development_mock: false,
  };
}

afterEach(cleanup);

it('never describes an unflagged result as proof of authenticity', () => {
  render(<OfficerSummary analysis={analysis()}/>);
  expect(screen.getByRole('heading', {name: 'No signs of manipulation flagged'})).toBeTruthy();
  expect(screen.queryByText(/Authenticity has not been established/)).toBeNull(); // no subtitles under the headline
  expect(screen.queryByText('0.27')).toBeNull();
});

it('keeps a flagged frame visible when the detector average is below its rule', () => {
  const data = analysis();
  data.findings = [{id: 'f', model_name: 'Community Forensics', modality: 'video', start_time: 3, end_time: 3, raw_score: .7, threshold: .5} as AnalysisDetail['findings'][number]];
  render(<Summary analysis={data}/>);
  expect(screen.getByRole('heading', {name: 'Signs of possible manipulation flagged'})).toBeTruthy();
  // The flag shows once, as the card's amber edge, not as a repeated "Flagged for review" pill.
  expect(screen.getByRole('article', {name: 'Synthetic video detector'}).classList.contains('has-flags')).toBe(true);
  expect(screen.queryByText('Flagged for review')).toBeNull();
});

it.each(['error', 'unavailable', 'stub'])('keeps %s runs out of summary cards while reporting incomplete screening', status => {
  const data = analysis();
  data.model_runs[0].status = status;
  render(<Summary analysis={data}/>);
  expect(screen.getByRole('heading', {name: 'Screening incomplete'})).toBeTruthy();
  expect(screen.queryByText('No usable result')).toBeNull();
});

it('treats missing records and missing scores as incomplete', () => {
  const data = analysis();
  data.model_runs[0].raw_score = null;
  const view = render(<Summary analysis={data}/>);
  expect(screen.getByRole('heading', {name: 'Screening incomplete'})).toBeTruthy();
  view.rerender(<Summary analysis={{...data, model_runs: []}}/>);
  expect(screen.getByRole('heading', {name: 'Screening incomplete'})).toBeTruthy();
});

it('shows the coverage gap for scored speech and leaves failed models out of the cards', () => {
  const data = analysis();
  data.model_runs.push({...data.model_runs[0], id: 'audio', modality: 'audio', model_name: 'AASIST', raw_score: .62});
  data.model_runs[0].status = 'error';
  render(<Summary analysis={data}/>);
  expect(screen.getByRole('heading', {name: 'Signs of possible manipulation flagged'})).toBeTruthy();
  expect(screen.getByText(/Only the opening 4.04 seconds/)).toBeTruthy();
  expect(screen.getByText(/Later audio was not checked/)).toBeTruthy();
  expect(screen.queryByText('No usable result')).toBeNull();
});

it('distinguishes development mocks from actual screening results', () => {
  const data = analysis();
  data.development_mock = true;
  render(<Summary analysis={data}/>);
  expect(screen.getByRole('heading', {name: 'Demonstration results only'})).toBeTruthy();
  expect(screen.queryByText('Nothing flagged in checked material')).toBeNull();
});

it('does not treat an inapplicable check as a failed check', () => {
  const data = analysis();
  data.model_runs.push({...data.model_runs[0], id: 'audio', modality: 'audio', model_name: 'AASIST', status: 'not_applicable', raw_score: null});
  render(<Summary analysis={data}/>);
  expect(screen.getByRole('heading', {name: 'No signs of manipulation flagged'})).toBeTruthy();
  expect(screen.queryByText('Not applicable to this recording')).toBeNull();
});

it('shows each flagged moment on its detector card and opens the selected finding', () => {
  const data = analysis();
  data.findings = [0, 1].map(index => ({id: `finding-${index}`, model_name: 'Community Forensics', modality: 'video', start_time: index, end_time: index + 1, raw_score: .8, threshold: .5}) as AnalysisDetail['findings'][number]);
  const onSelect = vi.fn();
  render(<Summary analysis={data} onSelect={onSelect}/>);
  expect(screen.queryByRole('heading', {name: 'Flagged moments'})).toBeNull();
  expect(screen.queryByRole('heading', {name: 'Detector results'})).toBeNull();
  // Cards give the model score only, without review advice.
  expect(screen.queryByText(/flagged sampled images/)).toBeNull();
  expect(screen.getByText('2 flagged frames')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name: 'Synthetic video at 00:01.0, model score 0.80, flagged'}));
  expect(onSelect).toHaveBeenCalledWith(data.findings[1]);
});

it('does not invent a timestamp when only a file-level detector score is available', () => {
  const data = analysis();
  data.model_runs[0].raw_score = .7;
  render(<Summary analysis={data}/>);
  expect(screen.getByText(/without returning a specific timestamp/)).toBeTruthy();
  expect(screen.queryByRole('button', {name: /^Review/})).toBeNull();
});

it('keeps run details in the technical view only', () => {
  const view = render(<Summary analysis={analysis()}/>);
  expect(screen.getByText('0.27')).toBeTruthy();
  expect(screen.queryByText('Run details')).toBeNull();
  view.rerender(<Summary analysis={analysis()} technical/>);
  expect(screen.getByText('Run details')).toBeTruthy();
  expect(screen.getByText('Not fitted')).toBeTruthy();
});

it('uses recorded full-window coverage instead of the legacy four-second notice',()=>{
  const data=analysis();
  data.model_runs.push({...data.model_runs[0],id:'audio',modality:'audio',model_name:'AASIST',coverage:{mode:'full',analyzed_seconds:60,duration_seconds:60,windows:15,complete:true}});
  render(<Summary analysis={data}/>);
  expect(screen.getByText(/60.00 of 60.00 seconds screened/)).toBeTruthy();
  expect(screen.queryByText(/Later audio was not checked/)).toBeNull();
});

// These same persisted-result fixtures exercise the notebook's Python mirror.
import bannerCases from '../../../backend/tests/fixtures/tool_workspace_v2_cases.json';
for (const entry of bannerCases) {
  it(`Kaggle banner parity: ${entry.name}`, () => {
    render(<OfficerSummary analysis={entry.analysis as unknown as AnalysisDetail}/>);
    expect(screen.getByRole('heading', {name: entry.expected.title})).toBeTruthy();
  });
}


it('shows measured face coverage and keeps an unflagged partial check incomplete',()=>{
  const data=analysis();
  data.model_runs[0].model_name='DeepfakeBench EfficientNet-B4';
  data.model_runs[0].coverage={mode:'face_alignment_v1',frames_sampled:8,frames_with_detected_face:3,frames_without_detected_face:5,frames_with_unalignable_face:1,frames_scored:2,complete:false};
  const view=render(<Summary analysis={data}/>);
  expect(screen.getByRole('heading',{name:'Screening incomplete'})).toBeTruthy();
  expect(screen.getByText('Limited coverage')).toBeTruthy();
  expect(screen.getByText(/2 of 8 sampled frames scored; 5 with no detected face; 1 with a detected face/)).toBeTruthy();
  data.model_runs[0].raw_score=.9;
  view.rerender(<Summary analysis={data}/>);
  expect(screen.getByRole('heading',{name:'Signs of possible manipulation flagged'})).toBeTruthy();
});

it('keeps zero-face coverage in technical details for an unscored model',()=>{
  const data=analysis();
  data.model_runs[0].status='unavailable';
  data.model_runs[0].raw_score=null;
  data.model_runs[0].coverage={mode:'face_alignment_v1',frames_sampled:8,frames_with_detected_face:0,frames_without_detected_face:8,frames_with_unalignable_face:0,frames_scored:0,complete:false};
  const view = render(<Summary analysis={data}/>);
  expect(screen.getByRole('heading',{name:'Screening incomplete'})).toBeTruthy();
  expect(screen.queryByText(/0 of 8 sampled frames scored/)).toBeNull();
  view.rerender(<Summary analysis={data} technical/>);
  expect(screen.getAllByText(/0 of 8 sampled frames scored/).length).toBeGreaterThan(0);
  expect(screen.queryByText('Not applicable to this recording')).toBeNull();
});

it('lists micro-expression spotting with the models in the summary', () => {
  const onSeek = vi.fn();
  const check = {technique: 'micro_expression', title: 'Micro-expression intervals', modality: 'video' as const, status: 'measured' as const,
    method: 'SOFTNet interval spotting', summary: 'Two candidate intervals.', measurements: {}, limitations: ['Not a manipulation verdict.'],
    intervals: [{start_time: 3, end_time: 3.5}, {start_time: 9, end_time: 9.4}], version: 'v1', validated: false};
  render(<ModelsDashboard analysis={{...analysis(), review_checks: [check]}} technical={false} thumbs={{}} selectedId={null} onSeek={onSeek} onSelectFinding={vi.fn()}/>);
  const card = screen.getByRole('article', {name: 'Micro-expression intervals detector'});
  expect(card.textContent).toContain('SOFTNet');
  expect(card.textContent).toContain('2 intervals to review');
  fireEvent.click(screen.getByRole('button', {name: 'Go to 00:09.0'}));
  expect(onSeek).toHaveBeenCalledWith(9);
});


it.each(['unavailable', 'error', 'not_applicable'] as const)('keeps %s SOFTNet details in Technical details only', status => {
  const data = analysis();
  data.review_checks = [{technique: 'micro_expression', title: 'Micro-expression intervals', modality: 'video', status,
    method: 'SOFTNet interval spotting', summary: 'No usable interval result.', measurements: {}, intervals: [],
    limitations: ['Not a manipulation verdict.'], version: 'v1', validated: false}];
  const view = render(<Summary analysis={data}/>);
  expect(screeningResult(data).state).toBe('unflagged');
  expect(screen.queryByRole('article', {name: 'Micro-expression intervals detector'})).toBeNull();
  view.rerender(<Summary analysis={data} technical/>);
  expect(screen.getByRole('article', {name: 'Micro-expression intervals detector'}).textContent).toContain('No usable interval result.');
});

it('finishes a SOFTNet-only attempt without claiming manipulation screening succeeded', () => {
  const data = analysis();
  data.model_runs[0].status = 'not_applicable';
  data.model_runs[0].raw_score = null;
  data.review_checks = [{technique: 'micro_expression', title: 'Micro-expression intervals', modality: 'video', status: 'unavailable',
    method: 'SOFTNet interval spotting', summary: 'Face moved outside the crop.', measurements: {}, intervals: [],
    limitations: [], version: 'v1', validated: false}];
  render(<Summary analysis={data}/>);
  expect(screeningResult(data).state).toBe('supplementary');
  expect(screen.getByRole('heading', {name: 'Supplementary checks finished'})).toBeTruthy();
  expect(screen.queryByText('No signs of manipulation flagged')).toBeNull();
  expect(screen.queryByRole('article', {name: 'Micro-expression intervals detector'})).toBeNull();
});
