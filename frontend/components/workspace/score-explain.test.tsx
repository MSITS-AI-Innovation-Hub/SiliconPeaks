import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {useState} from 'react';
import {afterEach, expect, it, vi} from 'vitest';
import type {AnalysisDetail, ScoreExplanation} from '../../lib/workflow';

const explainModelRun = vi.fn();
const expire = vi.fn();
vi.mock('../../lib/workflow', async importOriginal => ({...await importOriginal<object>(), explainModelRun: (...args: unknown[]) => explainModelRun(...args)}));
vi.mock('../auth', () => ({useAuth: () => ({token: 'token', expire})}));

const {ScoreExplain, OcclusionOverlay, onExplainedFrame, useScoreExplain, ExplainProgress} = await import('./score-explain');

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const run = (modality: string) => ({
  id: 'run-1', modality, model_name: 'Community Forensics', model_version: 'v', status: 'functional', threshold: 0.5,
  raw_score: 0.8, calibrated_probability: null, calibration_version: null, preprocessing_version: 'p', notes: [],
  development_mock: false, samples: [{start_time: 0, end_time: 1, raw_score: 0.2}, {start_time: 3, end_time: 4, raw_score: 0.95}],
});
const analysis = (kind: string) => ({id: 'case-1', media: {media_kind: kind}} as unknown as AnalysisDetail);
const base: ScoreExplanation = {
  run_id: 'run-1', model_name: 'Community Forensics', modality: 'video', method: 'occlusion', threshold: 0.5,
  time_seconds: 3.5, baseline_score: 0.95, grid: null, frame_jpeg_base64: null, windows: null, gradcam: null,
  model_calls: 17, limitations: ['A gray patch is unlike real image content.'], caveat: 'It is not forensic localization of manipulation.',
};

function Harness({modality, time = 3.5, onSeek = vi.fn()}: {modality: string; time?: number; onSeek?: (time: number) => void}) {
  const [result, setResult] = useState<ScoreExplanation>();
  const [show, setShow] = useState(false);
  const media = analysis('video');
  const explainer = useScoreExplain({analysis: media, onResult: setResult, onShowMap: setShow, onSeek});
  const item = run(modality);
  return <ScoreExplain analysis={media} run={item} currentTime={time} frameRate={24} result={result}
    state={explainer.states[item.id]} onExplain={explainer.explain} showMap={show} onShowMap={setShow} onSeek={onSeek}/>;
}

it('explains the frame under the playhead, turns the video map on and names the regions that moved the score', async () => {
  const onSeek = vi.fn();
  explainModelRun.mockResolvedValue({...base, grid: {rows: 4, cols: 4, deltas: [
    [0.42, null, 0, 0], [0, -0.1, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0.005],
  ]}});
  render(<Harness modality="video" onSeek={onSeek}/>);
  fireEvent.click(screen.getByRole('button', {name: 'Explain frame at 00:03.5'}));
  expect(explainModelRun).toHaveBeenCalledWith('case-1', 'run-1', 3.5, 'token');
  expect(await screen.findByText(/Model score without masking at 00:03.5/)).toBeTruthy();
  expect(onSeek).toHaveBeenCalledWith(3.5);
  expect((screen.getByLabelText('Show map on video') as HTMLInputElement).checked).toBe(true);
  const top = [...document.querySelectorAll('ul.score-explain-top li')].map(item => item.textContent);
  expect(top).toEqual([
    'Masking the top left region lowered the score by 0.42.',
    'Masking the upper-middle center-left region raised the score by 0.10.',
  ]);
  expect(screen.getByText('No score with this region masked')).toBeTruthy();
  expect(screen.getByText('It is not forensic localization of manipulation.')).toBeTruthy();
});

it('offers to go back to the explained frame once the playhead has moved', async () => {
  const onSeek = vi.fn();
  explainModelRun.mockResolvedValue({...base, grid: {rows: 1, cols: 1, deltas: [[0.3]]}});
  const {rerender} = render(<Harness modality="video" onSeek={onSeek}/>);
  fireEvent.click(screen.getByRole('button', {name: 'Explain frame at 00:03.5'}));
  await screen.findByText(/Model score without masking/);
  expect(screen.queryByRole('button', {name: /Go to explained frame/})).toBeNull();
  rerender(<Harness modality="video" time={6} onSeek={onSeek}/>);
  fireEvent.click(screen.getByRole('button', {name: 'Go to explained frame 00:03.5'}));
  expect(onSeek).toHaveBeenLastCalledWith(3.5);
});

it('explains audio by silenced spans without a frame time', async () => {
  explainModelRun.mockResolvedValue({...base, modality: 'audio', time_seconds: null, windows: [
    {start_time: 0, end_time: 0.5, masked_score: 0.3, delta: 0.65}, {start_time: 0.5, end_time: 1, masked_score: 0.95, delta: 0},
  ]});
  render(<Harness modality="audio"/>);
  fireEvent.click(screen.getByRole('button', {name: 'Explain audio'}));
  expect(explainModelRun).toHaveBeenCalledWith('case-1', 'run-1', null, 'token');
  expect(await screen.findByText(/lowered the score by 0.65/)).toBeTruthy();
  expect(screen.queryByLabelText('Show map on video')).toBeNull();
});

it('shows the server reason when the model cannot be re-run', async () => {
  explainModelRun.mockRejectedValue(new Error('Community Forensics is not configured on this server.'));
  render(<Harness modality="video"/>);
  fireEvent.click(screen.getByRole('button', {name: 'Explain frame at 00:03.5'}));
  expect((await screen.findByRole('alert')).textContent).toBe('Community Forensics is not configured on this server.');
});

it('draws the grid with signed changes and knows which frame it belongs to', () => {
  render(<OcclusionOverlay grid={{rows: 1, cols: 2, deltas: [[0.42, null]]}}/>);
  expect(screen.getByRole('img', {name: /Occlusion map/}).textContent).toBe('+0.42');
  const result = {...base, grid: {rows: 1, cols: 1, deltas: [[0.1]]}};
  expect(onExplainedFrame(result, 3.52, 24)).toBe(true);
  expect(onExplainedFrame(result, 4, 24)).toBe(false);
});

it('names the model and frame being explained, with an elapsed timer, while it runs', () => {
  vi.useFakeTimers();
  render(<ExplainProgress analysis={analysis('video')} run={{...run('video'), model_name: 'DeepfakeBench EfficientNet-B4'}} time={10}/>);
  const status = screen.getByRole('status');
  expect(status.textContent).toContain('DeepfakeBench EfficientNet-B4 · frame at 00:10.0');
  expect(status.textContent).toContain('0s');
  act(() => { vi.advanceTimersByTime(3000); });
  expect(status.textContent).toContain('3s');
  vi.useRealTimers();
});
