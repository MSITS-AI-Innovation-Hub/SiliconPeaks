import {afterEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react';
import type {ForensicCheck} from '../lib/api';
import {ForensicEvidence, INTERPRETATION_NOTE} from './forensic-evidence';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const base = {tool: 'tool 1.0', facts: {}, findings: [], limitations: [], version: 'forensics-v1', validated: false};
const checks: ForensicCheck[] = [
  {...base, check_id: 'audio_continuity', title: 'Audio continuity', status: 'not_applicable', limitations: ['No audio track.']},
  {...base, check_id: 'provenance', title: 'Provenance (Content Credentials)', status: 'measured', facts: {credentials: 'present', signature_valid: true},
    findings: [{code: 'c2pa_ai_declared', level: 'notice', text: 'Content Credentials declare generated or composited content.'}]},
  {...base, check_id: 'file_facts', title: 'File facts', status: 'unavailable', facts: {audio_streams: 1},
    findings: [{code: 'camera_metadata_missing', level: 'notice', text: 'No camera metadata was found.'}]},
  {...base, check_id: 'structure', title: 'File structure', status: 'error'},
  {...base, check_id: 'integrity', title: 'Integrity (chain of custody)', status: 'measured', facts: {sha256: 'a'.repeat(64), size_bytes: 10}},
];

it('renders each check in panel order with its status and the interpretation note', () => {
  render(<ForensicEvidence checks={checks} mediaKind="video"/>);
  const headings = screen.getAllByRole('heading', {level: 3}).map(item => item.textContent);
  expect(headings).toEqual(['Provenance (Content Credentials)', 'File facts', 'File structure', 'Integrity (chain of custody)',
    'Audio continuity']);
  for (const status of ['Measured', 'Tool unavailable', 'Check failed', 'Not applicable']) expect(screen.getAllByText(status).length).toBeGreaterThan(0);
  expect(screen.queryByText(INTERPRETATION_NOTE)).toBeNull();
  expect(screen.getByText('Yes')).toBeTruthy();
  expect(screen.getByText('a'.repeat(64))).toBeTruthy();
});

it('shows findings as neutral notices, never as flags or scores', () => {
  const {container} = render(<ForensicEvidence checks={checks} mediaKind="video"/>);
  const notices = within(screen.getByRole('list', {name: 'Provenance (Content Credentials) notices'}));
  expect(notices.getByText(/declare generated/).className).toBe('forensic-chip');
  expect(container.querySelector('.flagged, .screening-flag, .severity')).toBeNull();
  expect(container.textContent).not.toMatch(/probability|confidence|authentic/i);
});

it('renders nothing for reports stored before the panel existed', () => {
  const {container} = render(<ForensicEvidence checks={undefined} mediaKind="video"/>);
  expect(container.innerHTML).toBe('');
});

it('keeps notices inside their own check, highlighted but collapsed, and seeks to timed notices', () => {
  const onSeek = vi.fn();
  const timed: ForensicCheck[] = [...checks.filter(check => check.check_id !== 'audio_continuity'),
    {...base, check_id: 'audio_continuity', title: 'Audio continuity', status: 'measured', facts: {abrupt_changes: 1, analyzed_seconds: 10},
      findings: [{code: 'noise_floor_change', level: 'notice', text: 'Background level changes abruptly at 0:05.0 (+16.7 dB).', time_seconds: 5}]}];
  const {container} = render(<ForensicEvidence checks={timed} mediaKind="video" onSeek={onSeek}/>);
  expect(screen.queryByRole('region', {name: 'Leads to check'})).toBeNull();
  expect(screen.getByText('2 leads to check')).toBeTruthy();
  expect(screen.getByText('No camera metadata was found.').closest('details')?.classList.contains('fx-has-leads')).toBe(false);
  const highlighted = [...container.querySelectorAll('details.fx-has-leads')];
  expect(highlighted.map(item => item.querySelector('h3')?.textContent)).toEqual(['Provenance (Content Credentials)', 'Audio continuity']);
  expect([...container.querySelectorAll('details.fx-check')].some(item => (item as HTMLDetailsElement).open)).toBe(false);
  expect(screen.getByText('Credentials present · signature valid')).toBeTruthy();
  expect(screen.getByText('1 abrupt noise-floor change · 10 s analysed')).toBeTruthy();
  const moments = within(screen.getByRole('list', {name: 'Audio continuity moments'}));
  expect(moments.getByText('+16.7 dB')).toBeTruthy();
  fireEvent.click(moments.getByRole('button', {name: /Audio continuity notice at 00:05.0/}));
  expect(onSeek).toHaveBeenCalledWith(5);
});

it('in tabs mode opens the first check with leads as a card and highlights lead checks in the sub-navbar', () => {
  const {container} = render(<ForensicEvidence checks={checks} mediaKind="video" tabs/>);
  const nav = within(screen.getByRole('navigation', {name: 'Choose a forensic check'}));
  const provenance = nav.getByRole('button', {name: /Provenance/});
  expect(provenance.getAttribute('aria-pressed')).toBe('true');
  expect(provenance.className).toContain('tone-lead');
  expect(nav.getByRole('button', {name: /File facts/}).className).not.toContain('tone-lead');
  expect(container.querySelector('article.fx-card h3')?.textContent).toBe('Provenance (Content Credentials)');
  fireEvent.click(nav.getByRole('button', {name: /Integrity/}));
  expect(container.querySelector('article.fx-card h3')?.textContent).toBe('Integrity (chain of custody)');
  expect(container.querySelectorAll('article.fx-card')).toHaveLength(1);
});
