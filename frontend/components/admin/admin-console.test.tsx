import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {AdminOverview, AdminPeople} from '../../lib/admin';

const {authState, api} = vi.hoisted(() => ({
  authState: {ready: true, config: {enabled: true}, token: 'token' as string | null, role: 'administrator' as string, expire: vi.fn()},
  api: {getAdminOverview: vi.fn(), getAdminPeople: vi.fn(), setPersonRole: vi.fn(), setPersonEnabled: vi.fn(), signOutPerson: vi.fn(),
    getAdminCases: vi.fn(), reassignCase: vi.fn(), getAdminAudit: vi.fn(), downloadAuditCsv: vi.fn()},
}));
vi.mock('../auth', () => ({useAuth: () => authState}));
vi.mock('../dashboard-shell', () => ({usePageControls: () => null}));
vi.mock('../../lib/admin', async importOriginal => ({...await importOriginal<object>(), ...api}));

import {AdminConsole} from './admin-console';

const overview: AdminOverview = {
  days: 30,
  kpis: {cases_total: 5, cases_open: 3, cases_reported: 2, cases_opened: 4, cases_opened_previous: 2, reports_created: 2,
    reports_created_previous: 0, reviews: 6, reviews_previous: 6, active_users: 2, active_users_previous: 3, findings_total: 9,
    findings_unreviewed_open: 3, storage_bytes: 4096, media_files: 5, assistant_tokens_24h: 1200, assistant_global_daily_tokens: null},
  daily: [{date: '2026-11-30', opened: 1, reports: 0, reviews: 2}, {date: '2026-12-01', opened: 3, reports: 2, reviews: 4}],
  media_mix: {audio: 3, video: 2},
  review_decisions: {agree: 4, disagree: 2},
  attention: [{id: 'c1', title: 'old-call.wav', owner: 'alice', age_days: 12, unreviewed: 2, reasons: ['Open 12 days', '2 unreviewed findings']}],
};
const people: AdminPeople = {source: 'cognito', manage_error: null, people: [
  {username: 'me', display_name: 'Me Admin', email: 'me@x.gov', email_verified: true, role: 'administrator', enabled: true, status: 'CONFIRMED',
    created_at: null, managed: true, is_self: true, open_cases: 0, reported_cases: 0, reviews: 0, comments: 0, assistant_tokens_30d: 0, storage_bytes: 0, last_active: null},
  {username: 'alice', display_name: 'Alice Ng', email: 'alice@x.gov', email_verified: true, role: 'investigator', enabled: true, status: 'CONFIRMED',
    created_at: null, managed: true, is_self: false, open_cases: 2, reported_cases: 1, reviews: 5, comments: 1, assistant_tokens_30d: 3000, storage_bytes: 10, last_active: new Date().toISOString()},
]};

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/');
  api.getAdminOverview.mockResolvedValue(overview);
  api.getAdminPeople.mockResolvedValue(people);
  api.setPersonRole.mockResolvedValue(null);
  api.setPersonEnabled.mockResolvedValue(null);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); authState.role = 'administrator'; });

it('keeps investigators out', () => {
  authState.role = 'investigator';
  render(<AdminConsole/>);
  expect(screen.getByRole('heading', {name: 'Administrators only'})).toBeTruthy();
  expect(api.getAdminOverview).not.toHaveBeenCalled();
});

it('shows KPIs with period comparison and the cases needing attention', async () => {
  render(<AdminConsole/>);
  await screen.findByText('Cases opened', {selector: 'button span'});
  expect(screen.getByText(/100% vs previous 30 days/)).toBeTruthy();
  expect(screen.getByRole('link', {name: 'old-call.wav'})).toBeTruthy();
  expect(screen.getByText('Agreed with model')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name: 'Last 7 days'}));
  await waitFor(() => expect(api.getAdminOverview).toHaveBeenLastCalledWith('token', 7));
});

it('changes a role and needs a second click to disable someone, but never offers it on your own account', async () => {
  window.history.replaceState(null, '', '/admin/?tab=people');
  render(<AdminConsole/>);
  await screen.findByText('Alice Ng');
  expect(screen.queryByLabelText('Role for Me Admin')).toBeNull();
  expect(screen.getByText('You')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Role for Alice Ng'), {target: {value: 'administrator'}});
  await screen.findByText('Alice Ng is now administrator.');
  expect(api.setPersonRole).toHaveBeenCalledWith('token', 'alice', 'administrator');
  fireEvent.click(screen.getByRole('button', {name: 'Disable'}));
  expect(api.setPersonEnabled).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', {name: 'Confirm disable'}));
  await screen.findByText('Alice Ng can no longer sign in.');
  expect(api.setPersonEnabled).toHaveBeenCalledWith('token', 'alice', false);
});

it('switches tabs through the URL', async () => {
  api.getAdminAudit.mockResolvedValue({total: 0, offset: 0, limit: 50, events: [], actions: [], actors: []});
  render(<AdminConsole/>);
  fireEvent.click(screen.getByRole('link', {name: 'Audit log'}));
  expect(window.location.search).toBe('?tab=audit');
  await screen.findByRole('heading', {name: 'No audit events'});
});
