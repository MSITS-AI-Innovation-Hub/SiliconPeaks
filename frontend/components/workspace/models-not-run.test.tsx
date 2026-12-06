import {afterEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {AnalysisDetail} from '../../lib/workflow';
import {ModelsNotRun} from './models-not-run';

function analysis(notRun?: string[]): AnalysisDetail {
  return {
    id: 'case-1', title: 'clip.mp4', status: 'AI_SCREENING_COMPLETE', owner: 'officer',
    media_kind: 'video', created_at: '', finding_count: 0, legacy_report_id: null,
    media: {filename: 'clip.mp4', media_kind: 'video', content_type: 'video/mp4', size_bytes: 1, sha256: 'abc', duration_seconds: 60, container: 'mp4'},
    model_runs: [], findings: [], comments: [], limitation: 'Advisory only.', development_mock: false,
    screening: {media_tab: 'video', tasks_requested: ['face_manipulation'], tasks_not_screened: ['synthetic_video', 'audio_spoof'], detectors_by_task: {}},
    detectors_not_run: notRun,
  };
}

afterEach(cleanup);

it('runs the chosen models that the case has not run', async () => {
  const onRun = vi.fn().mockResolvedValue(undefined);
  render(<ModelsNotRun analysis={analysis(['scene', 'speech'])} canRun onRun={onRun}/>);
  const button = screen.getByRole('button', {name: 'Run model'}) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', {name: /Community Forensics/}));
  fireEvent.click(button);
  await waitFor(() => expect(onRun).toHaveBeenCalledWith(['scene']));
  expect(screen.queryByText('EfficientNet-B4')).toBeNull(); // already ran: not offered
});

it('shows why a run failed', async () => {
  render(<ModelsNotRun analysis={analysis(['scene'])} canRun onRun={vi.fn().mockRejectedValue(new Error('Media not found'))}/>);
  fireEvent.click(screen.getByRole('checkbox', {name: /Community Forensics/}));
  fireEvent.click(screen.getByRole('button', {name: 'Run model'}));
  expect((await screen.findByRole('alert')).textContent).toBe('Media not found');
});

it('lists the models without a run action for viewers who cannot edit the case', () => {
  render(<ModelsNotRun analysis={analysis(['scene'])} canRun={false} onRun={vi.fn()}/>);
  expect(screen.getByText('Community Forensics')).toBeTruthy();
  expect(screen.queryByRole('button', {name: /Run/})).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('renders nothing once every model has run', () => {
  const {container} = render(<ModelsNotRun analysis={analysis([])} canRun onRun={vi.fn()}/>);
  expect(container.textContent).toBe('');
});
