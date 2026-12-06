import {afterEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {AnalysisWorkspace} from './analysis-workspace';
import {AssistantProvider} from './assistant/assistant-context';
import {AssistantSidebar} from './assistant/assistant-sidebar';

const {reviewFinding, getAnalysis, addCaseComment, getForensicArtifact} = vi.hoisted(() => ({reviewFinding: vi.fn(), getAnalysis: vi.fn(), addCaseComment: vi.fn(), getForensicArtifact: vi.fn(async () => new Blob(['png']))}));
vi.mock('../lib/workflow', async importOriginal => {
  const actual = await importOriginal<typeof import('../lib/workflow')>();
  return {
    ...actual,
    getAnalysis,
    getCaseReport: vi.fn(async () => ({
      id: 'report-row', analysis_id: 'case-1', status: 'draft',
      ai_original: Object.fromEntries(actual.REPORT_SECTIONS.map(section => [section.key, {text: 'AI draft', origin: 'ai'}])),
      current: Object.fromEntries(actual.REPORT_SECTIONS.map(section => [section.key, {text: section.key === 'investigator_assessment' ? '' : 'AI draft', origin: section.key === 'investigator_assessment' ? 'human' : 'ai'}])),
      revisions: [],
    })),
    getAnalysisMedia: vi.fn(async () => new Blob(['audio'])),
    getForensicArtifact,
    reviewFinding,
    addCaseComment,
  };
});
vi.mock('next/navigation', async importOriginal => ({...await importOriginal<typeof import('next/navigation')>(), usePathname: () => '/analyses/case-1'}));
vi.mock('./auth', () => ({useAuth: () => ({token: 'token', role: 'analyst', expire: vi.fn()})}));

URL.createObjectURL = vi.fn(() => 'blob:audio');
URL.revokeObjectURL = vi.fn();
const CROP = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCdABmX/9k=';

function audioAnalysis() {
  return {
    id: 'case-1', title: 'clip.wav', status: 'AI_SCREENING_COMPLETE', owner: 'dps.employee',
    media_kind: 'audio', created_at: '2026-09-30T00:00:00Z', finding_count: 1, legacy_report_id: 'report-1',
    limitation: 'DeepTrace provides automated screening assistance. Model outputs and attribution visualizations are advisory and require qualified human interpretation.',
    development_mock: false,
    media: {filename: 'clip.wav', media_kind: 'audio', content_type: 'audio/wav', size_bytes: 10, sha256: 'ab'.repeat(32), duration_seconds: 2, container: 'wav'},
    model_runs: [],
    findings: [{
      id: 'finding-1', modality: 'audio', start_time: 1.2, end_time: 2.4, model_name: 'AASIST', model_version: 'test',
      preprocessing_version: 'pcm-16k-mono', raw_logits: null, raw_score: 0.81, normalized_score: null,
      calibrated_probability: null, threshold: 0.5, predicted_class: 'possible_manipulation', attribution_method: 'AASIST relevance',
      score_scope: 'file', human_disposition: null, attribution: {method: 'AASIST relevance', available: false, summary: 'No map was produced.', metadata: {}}, reviews: [],
    }],
    comments: [],
  };
}

afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear(); });

it('shows advisory findings with Create report in place of the per-flag assessment', async () => {
  getAnalysis.mockResolvedValue(audioAnalysis());
  reviewFinding.mockResolvedValue({
    id: 'finding-1', modality: 'audio', start_time: 1.2, end_time: 2.4, model_name: 'AASIST', model_version: 'test',
    preprocessing_version: 'pcm', raw_logits: null, raw_score: 0.81, normalized_score: null, calibrated_probability: null,
    threshold: 0.5, predicted_class: 'possible_manipulation', attribution_method: null, score_scope: 'file',
    human_disposition: 'uncertain', attribution: null, reviews: [],
  });
  render(<AnalysisWorkspace id="case-1"/>);
  expect(await screen.findByRole('article', {name: 'Synthetic audio detector'})).toBeTruthy();
  const viewer = screen.getByRole('region', {name: 'Media viewer'});
  const media = viewer.querySelector('video, audio');
  expect(media).toBeTruthy();
  // Flagged frames live on the detector cards only; the viewer has no duplicate strip.
  expect(screen.queryByRole('region', {name: 'Evidence timeline'})).toBeNull();
  // The summary dashboard lists each detector's screening score; raw output and attribution stay technical.
  expect(within(screen.getByRole('complementary', {name: 'Case dashboard'})).getByRole('article', {name: 'Synthetic audio detector'})).toBeTruthy();
  expect(screen.queryByText('Model screening score')).toBeNull();
  expect(screen.queryByText('Raw detector output')).toBeNull();
  expect(screen.queryByRole('group', {name: 'Attribution overlay'})).toBeNull();
  expect(screen.queryByRole('region', {name: 'AI-generated report'})).toBeNull();
  expect(screen.queryByText(/deepfake confirmed/i)).toBeNull();
  expect(screen.getByRole('link', {name: 'Create report'}).getAttribute('href')).toBe('/analyses/case-1/review');
  expect(screen.queryByRole('region', {name: 'Flagged moments'})).toBeNull();
  const card = within(screen.getByRole('article', {name: 'Synthetic audio detector'}));
  fireEvent.click(card.getByRole('button', {name: 'Synthetic audio at 00:01.2, model score 0.81, flagged'}));
  expect((media as HTMLMediaElement).currentTime).toBeCloseTo(1.2);
  expect(screen.getByRole('tab', {name: 'Summary'}).getAttribute('aria-selected')).toBe('true');
  const technicalTab = screen.getByRole('tab', {name: 'Technical details'});
  const reviewBadge = screen.getByRole('tablist', {name: 'Analysis views'}).nextElementSibling;
  expect(reviewBadge?.textContent).toBe('Flagged for review');
  expect(technicalTab.getAttribute('aria-describedby')).toBe(reviewBadge?.id);
  // No per-flag assessment, headline, status badge or Guide on the summary: Create report sits under the flagged material.
  expect(screen.queryByRole('radio', {name: 'Uncertain'})).toBeNull();
  expect(screen.queryByText(/Signs of possible manipulation flagged/)).toBeNull();
  expect(screen.queryByRole('button', {name: /Review findings/})).toBeNull();
  expect(screen.queryByRole('button', {name: 'Guide'})).toBeNull();
  expect(screen.queryByText('Screening complete')).toBeNull();
  // The summary has no flagged-material picker; flagged frames live on the detector cards.
  expect(screen.queryByRole('region', {name: 'Flagged material'})).toBeNull();
  expect(screen.getByRole('link', {name: 'Create report'})).toBeTruthy();
});

it('shows the face crop beside Grad-CAM and steps to the next explained frame', async () => {
  getAnalysis.mockResolvedValue({
    ...audioAnalysis(),
    title: 'clip.mp4',
    media_kind: 'video',
    media: {filename: 'clip.mp4', media_kind: 'video', content_type: 'video/mp4', size_bytes: 10, sha256: 'cd'.repeat(32), duration_seconds: 4, container: 'mp4'},
    model_runs: [{id: 'run-1', modality: 'video', model_name: 'DeepfakeBench EfficientNet-B4', model_version: 'efficientnetb4@test', status: 'functional', threshold: 0.5, raw_score: 0.77, calibrated_probability: null, calibration_version: null, preprocessing_version: 'jpeg', notes: [], development_mock: false}],
    findings: [0, 1].map(index => ({
      id: `finding-${index}`, modality: 'video' as const, start_time: index, end_time: index + 1,
      model_name: 'DeepfakeBench EfficientNet-B4', model_version: 'efficientnetb4@test',
      preprocessing_version: 'jpeg', raw_logits: [0.1, 1.2], raw_score: 0.81, normalized_score: null,
      calibrated_probability: null, threshold: 0.5, predicted_class: 'possible_manipulation', attribution_method: 'gradcam',
      score_scope: 'sample', human_disposition: null, reviews: [],
      attribution: {
        method: 'gradcam', available: true,
        summary: 'Highlighted areas had greater influence on this model output.',
        metadata: {heatmap: [[index === 0 ? 1 : 0, 0], [0, index === 1 ? 1 : 0]], crop_jpeg_base64: CROP},
      },
    })),
  });
  render(<AnalysisWorkspace id="case-1"/>);
  await screen.findByRole('tab', {name: 'Technical details'});
  fireEvent.click(screen.getByRole('tab', {name: 'Technical details'}));
  expect(screen.getByText('Highlighted areas had greater influence on this model output.')).toBeTruthy();
  expect(screen.getByRole('img', {name: 'Analyzed face crop'})).toBeTruthy();
  expect(screen.getByRole('img', {name: 'Face crop with model attribution'})).toBeTruthy();
  expect(screen.getByText('gradcam')).toBeTruthy();
  expect(screen.getAllByText('0.77').length).toBeGreaterThan(0);
  expect(screen.queryByText(/proves the video is fake/i)).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: 'Next explained frame'}));
  const timeline = within(screen.getByRole('region', {name: 'Evidence timeline'}));
  // Touching findings share one run marker, which stays pressed while any finding in the run is selected.
  expect(timeline.queryByRole('button', {name: /^Finding 2/})).toBeNull();
  expect(timeline.getByRole('button', {name: /Findings 1–2, Face manipulation 00:00.0–00:02.0, 2 flagged windows/}).getAttribute('aria-pressed')).toBe('true');
});

it('shows signed temporal occlusion and keeps the other audio views secondary', async () => {
  getAnalysis.mockResolvedValue({
    ...audioAnalysis(),
    model_runs: [{id: 'run-a', modality: 'audio', model_name: 'AASIST', model_version: 'aasist@test', status: 'functional', threshold: 0.5, raw_score: 0.81, calibrated_probability: null, calibration_version: null, preprocessing_version: 'pcm-16k-mono', notes: [], development_mock: false}],
    findings: [{
      ...audioAnalysis().findings[0],
      attribution_method: 'temporal_occlusion',
      attribution: {
        method: 'temporal_occlusion', available: true,
        summary: 'Masking a listed segment changed the model screening score by the stored score_delta.',
        metadata: {
          displayed_fill: 'local_mean', fill_rankings_agree: false, repeat_padded: true,
          windows: [
            {start: 0, end: 0.5, score_delta: 0.02, fill: 'local_mean'},
            {start: 0.5, end: 1, score_delta: 0.17, fill: 'local_mean'},
          ],
          integrated_gradients: {occlusion_comparison: [{top_sets_match: false}]},
          attention: {maps: [{name: 'GAT_layer_T', role: 'Encoder time nodes before GraphPool.'}], pools: [{name: 'pool_T'}]},
        },
      },
    }],
  });
  render(<AnalysisWorkspace id="case-1"/>);
  await screen.findByRole('tab', {name: 'Technical details'});
  fireEvent.click(screen.getByRole('tab', {name: 'Technical details'}));
  expect(screen.getByText(/changed the model screening score by 0.020/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name: /0.170/}));
  expect(screen.getByText(/changed the model screening score by 0.170/)).toBeTruthy();
  expect(screen.getByText(/do not rank these windows the same way/)).toBeTruthy();
  expect(screen.getByText('Internal model attention')).toBeTruthy();
  expect(screen.getByText(/secondary experiment/)).toBeTruthy();
  expect(screen.queryByText(/proves the voice/i)).toBeNull();
});

it('keeps the video out of Summary and bookmarks frames in Technical details', async () => {
  getAnalysis.mockResolvedValue({
    ...audioAnalysis(),
    title: 'clip.mp4',
    media_kind: 'video',
    media: {filename: 'clip.mp4', media_kind: 'video', content_type: 'video/mp4', size_bytes: 10, sha256: 'cd'.repeat(32), duration_seconds: 4, container: 'mp4'},
    findings: [{
      ...audioAnalysis().findings[0],
      id: 'finding-video',
      modality: 'video',
      start_time: 1.2,
      end_time: 1.5,
    }],
  });
  addCaseComment.mockResolvedValue({
    id: 'bookmark-1', author: 'Analyst', author_role: 'analyst', body: 'Bookmarked frame for review.',
    finding_id: 'finding-video', parent_id: null, timestamp_seconds: 0, mentions: [], resolved: false, created_at: '2026-09-30T00:00:00Z',
  });
  render(<AnalysisWorkspace id="case-1"/>);
  // Summary has no player for a video; frames are bookmarked in Technical details (B) and listed under Notes.
  fireEvent.click(await screen.findByRole('tab', {name: 'Technical details'}));
  expect(screen.getByRole('region', {name: 'Media viewer'}).querySelector('video')).toBeTruthy();
  fireEvent.keyDown(document.body, {key: 'b'});
  await waitFor(() => expect(addCaseComment).toHaveBeenCalledWith('case-1', expect.objectContaining({body: 'Bookmarked frame for review.', timestamp_seconds: 0}), 'token'));
  fireEvent.click(screen.getByRole('tab', {name: 'Notes'}));
  expect((await screen.findAllByRole('button', {name: 'Open bookmark at 00:00.0'})).length).toBeGreaterThan(0);
});

it('uses the selected video detector’s aggregate score in attribution details', async () => {
  const analysis = audioAnalysis();
  getAnalysis.mockResolvedValue({
    ...analysis,
    media_kind: 'video',
    media: {...analysis.media, media_kind: 'video'},
    model_runs: [
      {id: 'face', modality: 'video', model_name: 'DeepfakeBench EfficientNet-B4', raw_score: 0.77, threshold: .5, notes: []},
      {id: 'scene', modality: 'video', model_name: 'Community Forensics', raw_score: 0.42, threshold: .5, notes: []},
    ],
    findings: [{...analysis.findings[0], modality: 'video', model_name: 'Community Forensics', attribution: {available: true, method: 'test', summary: 'Selected detector attribution', metadata: {}}}],
  });
  render(<AnalysisWorkspace id="case-1"/>);
  await screen.findByRole('tab', {name: 'Technical details'});
  fireEvent.click(screen.getByRole('tab', {name: 'Technical details'}));
  const label = screen.getByText('Video screening score');
  expect(label.parentElement?.textContent).toContain('0.42');
  expect(label.parentElement?.textContent).not.toContain('0.77');
});

it('draws the audio waveform at device resolution and redraws after resize', async () => {
  const {waitFor} = await import('@testing-library/react');
  let width = 1200;
  let resize = () => {};
  const ctx = {setTransform: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(), fillStyle: ''};
  const rect = vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({width, height: 72} as DOMRect));
  const drawing = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  vi.stubGlobal('devicePixelRatio', 2);
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('AudioContext', class {
    decodeAudioData() { return Promise.resolve({getChannelData: () => new Float32Array([0, .5, -.75, 0])}); }
    close() { return Promise.resolve(); }
  });
  vi.stubGlobal('fetch', vi.fn(async () => ({arrayBuffer: async () => new ArrayBuffer(4)})));
  try {
    getAnalysis.mockResolvedValue(audioAnalysis());
    render(<AnalysisWorkspace id="case-1"/>);
    const canvas = await screen.findByLabelText('Waveform') as HTMLCanvasElement;
    await waitFor(() => expect(canvas.width).toBe(2400));
    expect(canvas.height).toBe(144);
    expect(ctx.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
    width = 1920;
    resize();
    expect(canvas.width).toBe(3840);
    expect(ctx.clearRect).toHaveBeenLastCalledWith(0, 0, 1920, 72);
  } finally {
    cleanup();
    rect.mockRestore();
    drawing.mockRestore();
    vi.unstubAllGlobals();
  }
});


it('supports keyboard tabs and keeps playback when switching views', async () => {
  getAnalysis.mockResolvedValue(audioAnalysis());
  render(<AnalysisWorkspace id="case-1"/>);
  const summary = await screen.findByRole('tab', {name: 'Summary'});
  const technical = screen.getByRole('tab', {name: 'Technical details'});
  const media = screen.getByRole('region', {name: 'Media viewer'}).querySelector('audio');
  fireEvent.keyDown(summary, {key: 'End'});
  expect(technical.getAttribute('aria-selected')).toBe('true');
  expect(document.activeElement).toBe(technical);
  expect(screen.getByRole('tabpanel', {name: 'Technical details'})).toBeTruthy();
  expect(screen.getAllByText('Decision threshold').length).toBeGreaterThan(0);
  expect(screen.queryByRole('tab', {name: 'Draft'})).toBeNull();
  expect(screen.getAllByRole('link', {name: 'Create report'}).some(link => link.getAttribute('href') === '/analyses/case-1/review')).toBe(true);
  expect(screen.getByRole('region', {name: 'Media viewer'}).querySelector('audio')).toBe(media);
  fireEvent.keyDown(technical, {key: 'Home'});
  expect(summary.getAttribute('aria-selected')).toBe('true');
  expect(screen.queryByText('Raw detector output')).toBeNull();
});


function videoWorkbenchAnalysis() {
  const analysis = audioAnalysis();
  return {
    ...analysis,
    title: 'clip.mp4',
    media_kind: 'video',
    media: {filename: 'clip.mp4', media_kind: 'video', content_type: 'video/mp4', size_bytes: 10, sha256: 'cd'.repeat(32), duration_seconds: 10, container: 'mp4'},
    model_runs: [
      {id: 'face', modality: 'video', model_name: 'DeepfakeBench EfficientNet-B4', model_version: 't', status: 'functional', threshold: 0.5, raw_score: 0.6, calibrated_probability: null, calibration_version: null, preprocessing_version: 'jpeg', notes: [], development_mock: false,
        samples: [{start_time: 0, end_time: null, raw_score: 0.2}, {start_time: 4, end_time: null, raw_score: 0.9}]},
      {id: 'scene', modality: 'video', model_name: 'Community Forensics', model_version: 't', status: 'functional', threshold: 0.5, raw_score: 0.1, calibrated_probability: null, calibration_version: null, preprocessing_version: 'jpeg', notes: [], development_mock: false, samples: []},
    ],
    findings: [{...analysis.findings[0], id: 'face-4', modality: 'video', model_name: 'DeepfakeBench EfficientNet-B4', start_time: 4, end_time: 4, raw_score: 0.9}],
    forensics: [
      {check_id: 'audio_continuity', title: 'Audio continuity', status: 'measured', tool: 'numpy', facts: {}, limitations: [], version: 'v1', validated: false,
        findings: [{code: 'noise_floor_change', level: 'notice', text: 'Background level changes abruptly at 00:07.0 (+12.0 dB).', time_seconds: 7}]},
      {check_id: 'provenance', title: 'Provenance (Content Credentials)', status: 'measured', tool: 'c2pa', facts: {credentials: 'none'}, findings: [], limitations: [], version: 'v1', validated: false},
      {check_id: 'file_facts', title: 'File facts', status: 'measured', tool: 'ffprobe', facts: {frame_rate: 25}, findings: [], limitations: [], version: 'v1', validated: false},
    ],
  };
}

it('merges back-to-back flagged windows into one labelled run and selects a window on press', async () => {
  const base = videoWorkbenchAnalysis();
  const scene = (start: number) => ({...base.findings[0], id: `scene-${start}`, model_name: 'Community Forensics', start_time: start, end_time: start + 1, raw_score: start === 3 ? 0.95 : 0.8});
  getAnalysis.mockResolvedValue({
    ...base,
    model_runs: [base.model_runs[0], {...base.model_runs[1], samples: [0, 1, 2, 3, 4].map(start => ({start_time: start, end_time: start + 1, raw_score: start === 0 ? 0.1 : start === 3 ? 0.95 : 0.8}))}],
    findings: [...base.findings, scene(1), scene(2), scene(3), scene(4)],
  });
  render(<AnalysisWorkspace id="case-1"/>);
  fireEvent.click(await screen.findByRole('tab', {name: 'Technical details'}));
  const timeline = within(screen.getByRole('region', {name: 'Evidence timeline'}));
  expect(timeline.getByText('Flagged 4/5 · peak 0.95')).toBeTruthy();
  const run = timeline.getByRole('button', {name: /Findings \d+–\d+, Synthetic video 00:01.0–00:05.0, 4 flagged windows, highest model score 0.95/});
  expect(timeline.queryAllByRole('button', {name: /^Findings? .*Synthetic video/})).toHaveLength(1);
  // Pressing inside the 00:03 window selects that window's finding.
  const lane = run.parentElement as HTMLElement;
  const rect = vi.spyOn(lane, 'getBoundingClientRect').mockReturnValue({left: 0, width: 1000, top: 0, height: 40, right: 1000, bottom: 40, x: 0, y: 0, toJSON: () => ({})} as DOMRect);
  fireEvent.pointerDown(lane, {clientX: 350, buttons: 1});
  expect(run.getAttribute('aria-pressed')).toBe('true');
  const video = screen.getByRole('region', {name: 'Media viewer'}).querySelector('video') as HTMLVideoElement;
  expect(video.currentTime).toBeCloseTo(3);
  rect.mockRestore();
});

it('lays the technical view out as a workbench with separate detector, forensic and note tracks', async () => {
  getAnalysis.mockResolvedValue(videoWorkbenchAnalysis());
  render(<AnalysisWorkspace id="case-1"/>);
  fireEvent.click(await screen.findByRole('tab', {name: 'Technical details'}));
  const video = screen.getByRole('region', {name: 'Media viewer'}).querySelector('video') as HTMLVideoElement;
  expect(video.controls).toBe(false);
  const timeline = within(screen.getByRole('region', {name: 'Evidence timeline'}));
  const detectors = within(timeline.getByRole('group', {name: 'Detectors'}));
  expect(detectors.getByText('Face manipulation')).toBeTruthy();
  expect(detectors.getByText('Synthetic video')).toBeTruthy();
  const forensic = within(timeline.getByRole('group', {name: 'Forensic checks'}));
  expect(forensic.queryByRole('button', {name: /Finding/})).toBeNull();
  fireEvent.click(forensic.getByRole('button', {name: /Forensic notice at 00:07.0/}));
  expect(video.currentTime).toBeCloseTo(7);
  fireEvent.click(detectors.getByRole('button', {name: /Finding 1, Face manipulation at 00:04.0/}));
  expect(video.currentTime).toBeCloseTo(4);
  // Frame step uses the measured frame rate (25 fps), and keyboard shortcuts drive the transport.
  fireEvent.click(timeline.getByRole('button', {name: 'Next frame'}));
  expect(video.currentTime).toBeCloseTo(4.04);
  fireEvent.keyDown(document.body, {key: 'ArrowRight', shiftKey: true});
  expect(video.currentTime).toBeCloseTo(5.04);
  fireEvent.keyDown(document.body, {key: 'p'});
  expect(video.currentTime).toBeCloseTo(4);
  expect(forensic.queryByText('Whole file')).toBeNull();
  fireEvent.click(forensic.getByRole('button', {name: 'Details'}));
  expect(screen.getByRole('tab', {name: /Forensic evidence/}).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('heading', {name: 'Forensic evidence'})).toBeTruthy();
});

it('ignores workbench shortcuts while typing a comment', async () => {
  getAnalysis.mockResolvedValue(videoWorkbenchAnalysis());
  render(<AnalysisWorkspace id="case-1"/>);
  fireEvent.click(await screen.findByRole('tab', {name: 'Technical details'}));
  const video = screen.getByRole('region', {name: 'Media viewer'}).querySelector('video') as HTMLVideoElement;
  fireEvent.click(screen.getByRole('tab', {name: 'Notes'}));
  const box = screen.getByRole('textbox', {name: 'Analysis comment'});
  fireEvent.keyDown(box, {key: 'ArrowRight', shiftKey: true});
  expect(video.currentTime).toBe(0);
});

it('shows which models ran with their score and the frames each one highlights', async () => {
  getAnalysis.mockResolvedValue(videoWorkbenchAnalysis());
  render(<AnalysisWorkspace id="case-1"/>);
  const dashboard = within(await screen.findByRole('complementary', {name: 'Case dashboard'}));
  const face = within(dashboard.getByRole('article', {name: 'Face manipulation detector'}));
  expect(face.getByText('0.60')).toBeTruthy();
  expect(face.getByText('1 flagged frame')).toBeTruthy();
  const scene = within(dashboard.getByRole('article', {name: 'Synthetic video detector'}));
  expect(scene.getByText('Sample scores were not recorded.')).toBeTruthy();
  expect(within(dashboard.getByRole('tab', {name: /Forensic evidence/})).getByLabelText('1 leads')).toBeTruthy();
  // Summary has no video: a highlighted frame opens Technical details at that moment.
  expect(screen.queryByRole('region', {name: 'Media viewer'})).toBeNull();
  fireEvent.click(face.getByRole('button', {name: /Face manipulation at 00:04.0, model score 0.90, flagged/}));
  expect(screen.getByRole('tab', {name: 'Technical details'}).getAttribute('aria-selected')).toBe('true');
  const video = screen.getByRole('region', {name: 'Media viewer'}).querySelector('video') as HTMLVideoElement;
  expect(video.currentTime).toBeCloseTo(4);
  fireEvent.click(screen.getByRole('tab', {name: /Forensic evidence/}));
  fireEvent.click(screen.getByRole('button', {name: /Audio continuity notice at 00:07.0/}));
  expect(video.currentTime).toBeCloseTo(7);
});

it('opens the one DeepTrace Assistant sidebar with A, aware of the case, without an inspector tab', async () => {
  getAnalysis.mockResolvedValue(videoWorkbenchAnalysis());
  const {container} = render(<AssistantProvider><AnalysisWorkspace id="case-1"/><AssistantSidebar/></AssistantProvider>);
  fireEvent.click(await screen.findByRole('tab', {name: 'Technical details'}));
  // The workbench no longer carries its own assistant; the application sidebar replaces it.
  const tabNames = within(container.querySelector('.wb-inspector-tabs') as HTMLElement).getAllByRole('tab').map(tab => tab.textContent);
  expect(tabNames.some(name => name?.includes('assistant'))).toBe(false);
  expect(screen.queryByRole('complementary', {name: 'DeepTrace Assistant'})).toBeNull();
  fireEvent.keyDown(document.body, {key: 'a'});
  const sidebar = await screen.findByRole('complementary', {name: 'DeepTrace Assistant'});
  // Prompts follow the case the workspace registered (a flagged video case).
  expect(within(sidebar).getByRole('button', {name: /Why was this flagged for review/})).toBeTruthy();
  expect(within(sidebar).getByRole('button', {name: /Which video findings scored highest/})).toBeTruthy();
  // Keys typed in the assistant stay there: Escape collapses it and leaves the technical view open.
  fireEvent.keyDown(within(sidebar).getByRole('textbox', {name: 'Message DeepTrace Assistant'}), {key: 'Escape'});
  expect(screen.queryByRole('complementary', {name: 'DeepTrace Assistant'})).toBeNull();
  expect(screen.getByRole('tab', {name: 'Technical details'}).getAttribute('aria-selected')).toBe('true');
});

it('opens the assistant from the workbench header button, since the top bar is hidden there', async () => {
  getAnalysis.mockResolvedValue(videoWorkbenchAnalysis());
  render(<AssistantProvider><AnalysisWorkspace id="case-1"/><AssistantSidebar/></AssistantProvider>);
  fireEvent.click(await screen.findByRole('tab', {name: 'Technical details'}));
  const button = screen.getByRole('button', {name: 'Open DeepTrace Assistant'});
  expect(button.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(button);
  expect(await screen.findByRole('complementary', {name: 'DeepTrace Assistant'})).toBeTruthy();
  expect(button.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(button);
  expect(screen.queryByRole('complementary', {name: 'DeepTrace Assistant'})).toBeNull();
});

function imageAnalysis() {
  const analysis = videoWorkbenchAnalysis();
  return {
    ...analysis,
    title: 'still.png',
    media_kind: 'image',
    media: {filename: 'still.png', media_kind: 'image', content_type: 'image/png', size_bytes: 10, sha256: 'ef'.repeat(32), duration_seconds: null, container: 'png_pipe'},
    model_runs: [
      {...analysis.model_runs[0], samples: [{start_time: 0, end_time: 1, raw_score: 0.9}]},
      {...analysis.model_runs[0], id: 'scene-run', model_name: 'Community Forensics ViT-S/384 (frontier fine-tune)', raw_score: 0.1, coverage: null,
        samples: [{start_time: 0, end_time: 1, raw_score: 0.1}]},
    ],
    findings: [{...analysis.findings[0], id: 'face-0', start_time: 0, end_time: 1}],
    forensics: [
      {check_id: 'file_facts', title: 'File facts', status: 'measured', tool: 'ffprobe', facts: {image_codec: 'png', resolution: '640x480'}, findings: [], limitations: [], version: 'v1', validated: false},
    ],
  };
}

it('shows a screened image without a timeline, transport or time-based tools', async () => {
  getAnalysis.mockResolvedValue(imageAnalysis());
  render(<AnalysisWorkspace id="case-1"/>);
  const viewer = await screen.findByRole('region', {name: 'Media viewer'});
  expect(within(viewer).getByRole('img', {name: 'Screened image'})).toBeTruthy();
  expect(viewer.querySelector('video, audio')).toBeNull();
  expect(screen.queryByRole('region', {name: 'Evidence timeline'})).toBeNull();
  expect(screen.queryByRole('button', {name: 'Bookmark frame'})).toBeNull();
  // The highlighted card is the image itself, with no time and no frame wording.
  const face = within(screen.getByRole('article', {name: 'Face manipulation detector'}));
  const card = face.getByRole('button', {name: 'Face manipulation, model score 0.90, flagged'});
  expect(card.querySelector('img')?.getAttribute('src')).toBe('blob:audio');
  expect(card.textContent).not.toContain('00:00.0');
  expect(face.getByText('The image reached the threshold.')).toBeTruthy();
  expect(face.queryByText(/flagged frame/)).toBeNull();
  // The whole-frame generated-content check is about a synthetic image, not video.
  const scene = within(screen.getByRole('article', {name: 'Synthetic image detector'}));
  expect(scene.getByText('The image did not reach the threshold.')).toBeTruthy();
  expect(screen.queryByText('Synthetic video')).toBeNull();
  fireEvent.click(screen.getByRole('tab', {name: 'Technical details'}));
  expect(screen.queryByRole('region', {name: 'Evidence timeline'})).toBeNull();
  expect(screen.getByRole('group', {name: 'Zoom'})).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', {name: /Forensic evidence/}));
  expect(screen.getByText(/640x480 · png/)).toBeTruthy();
  expect(screen.queryByRole('heading', {name: 'Keyframes'})).toBeNull();
  expect(screen.queryByRole('heading', {name: 'Spectrogram'})).toBeNull();
});

it('shows per-frame scores on the timeline, not in the technical Models cards, with a spectrogram lane', async () => {
  getAnalysis.mockResolvedValue(videoWorkbenchAnalysis());
  render(<AnalysisWorkspace id="case-1"/>);
  fireEvent.click(await screen.findByRole('tab', {name: 'Technical details'}));
  // The Models card matches the summary view: no per-frame score strip.
  expect(screen.queryByRole('region', {name: 'Face manipulation frame scores'})).toBeNull();
  const timeline = screen.getByRole('region', {name: 'Evidence timeline'});
  // No printed run labels inside lanes; every window keeps its exact score on hover.
  expect(timeline.querySelectorAll('.wb-score-label')).toHaveLength(0);
  const hints = [...timeline.querySelectorAll('.wb-window')].map(hint => hint.getAttribute('title'));
  expect(hints[0]).toBe('Model score 0.20 · 00:00.0–00:04.0 · threshold 0.5 (development)');
  expect(within(timeline).getByText('Flagged 1/2 · peak 0.90')).toBeTruthy();
  expect(within(timeline).getAllByText('Flag line 0.5 (development)').length).toBeGreaterThan(0);
  // A legend-free spectrogram is fetched once and drawn under the forensic checks.
  expect(getForensicArtifact).toHaveBeenCalledWith('case-1', 'spectrogram-track.png', 'token');
  expect(await within(timeline).findByText('Spectrogram')).toBeTruthy();
  await vi.waitFor(() => expect(timeline.querySelector('img.wb-spectrogram')?.getAttribute('src')).toBe('blob:audio'));
  // Forensic evidence has no keyframe or spectrogram tools.
  fireEvent.click(screen.getByRole('tab', {name: /Forensic evidence/}));
  expect(screen.queryByRole('heading', {name: 'Keyframes'})).toBeNull();
  expect(screen.queryByRole('button', {name: 'Show spectrogram'})).toBeNull();
});

it('follows the model chosen in the Models nav in the playback bar readout; the timeline has no lane selection', async () => {
  getAnalysis.mockResolvedValue(videoWorkbenchAnalysis());
  render(<AnalysisWorkspace id="case-1"/>);
  fireEvent.click(await screen.findByRole('tab', {name: 'Technical details'}));
  const inspector = within(screen.getByRole('complementary', {name: 'Inspector'}));
  const row = (name: RegExp) => inspector.getAllByRole('button', {name}).find(button => button.classList.contains('mx-row-head')) as HTMLElement;
  const timeline = within(screen.getByRole('region', {name: 'Evidence timeline'}));
  // The first flagged model starts selected.
  const faceRow = row(/^Face manipulation/);
  expect(faceRow.getAttribute('aria-pressed')).toBe('true');
  // The selected model's reading at the playhead sits in the playback bar, next to its Explain button.
  const stage = within(screen.getByRole('toolbar', {name: 'Playback'}));
  expect(stage.getByText('Face manipulation')).toBeTruthy();
  expect(stage.getByText('Model score 0.20')).toBeTruthy();
  // Lanes are not selectable and never highlighted or dimmed.
  expect(timeline.queryByRole('button', {name: /^Synthetic video/})).toBeNull();
  expect(document.querySelector('.wb-row-selected, .wb-row-dim')).toBeNull();
  // Choosing another model in the nav moves the readout with it.
  fireEvent.click(row(/^Synthetic video/));
  expect(row(/^Synthetic video/).getAttribute('aria-pressed')).toBe('true');
  expect(faceRow.getAttribute('aria-pressed')).toBe('false');
  expect(stage.getByText('No stored score for this frame')).toBeTruthy();
});
