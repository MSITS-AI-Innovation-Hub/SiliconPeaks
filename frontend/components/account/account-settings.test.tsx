import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {AccountOverview} from '../../lib/account';

const {authState, getAccountOverview, getUsageHistory, getAssistantUsage, updatePreferences, account} = vi.hoisted(() => ({
  authState: {ready: true, config: {enabled: true, mode: 'employee'} as {enabled: boolean; mode: string}, token: 'token' as string | null,
    role: 'analyst', error: '', expire: vi.fn(), signOut: vi.fn()},
  getAccountOverview: vi.fn(), getUsageHistory: vi.fn(), getAssistantUsage: vi.fn(), updatePreferences: vi.fn(),
  account: {} as Record<string, unknown>,
}));
vi.mock('../auth', () => ({useAuth: () => authState}));
vi.mock('../dashboard-shell', () => ({usePageControls: () => null}));
vi.mock('../../lib/account', async importOriginal => ({...await importOriginal<object>(), getAccountOverview, getUsageHistory}));
vi.mock('../../lib/workflow', async importOriginal => ({...await importOriginal<object>(), getAssistantUsage}));
vi.mock('../account-context', () => ({useAccount: () => account}));

import {AccountSettings} from './account-settings';
import {DEFAULT_PREFERENCES} from '../../lib/account';

const overview = (extra: Partial<AccountOverview> = {}): AccountOverview => ({
  username: 'dps.employee', role: 'analyst', auth_mode: 'employee', member_since: '2026-10-01T00:00:00Z',
  activity: {open_cases: 3, reported_cases: 1, comments: 4, finding_reviews: 2, report_edits: 5, media_files: 4, storage_bytes: 2048},
  recent_events: [{id: 'e1', action: 'COMMENT_CREATED', entity_type: 'comment', analysis_id: 'case-1', analysis_title: 'clip.wav', timestamp: new Date().toISOString()}],
  limits: {max_upload_mb: 100, max_frames: 120, session_minutes: 480, assistant_metered: true, assistant_provider: 'bedrock', assistant_messages_per_minute: 6, email_enabled: true},
  deployment: null, ...extra,
});

beforeEach(() => {
  Object.assign(account, {
    preferences: {...DEFAULT_PREFERENCES}, synced: true, updatePreferences, profileFailed: false, reloadProfile: vi.fn(), setProfile: vi.fn(),
    profile: {username: 'dps.employee', role: 'analyst', display_name: 'Media Analyst', title: 'Investigator'},
  });
  updatePreferences.mockResolvedValue(undefined);
  getAssistantUsage.mockResolvedValue({limited: true, exhausted: false, percent_used: 40, messages_used: 20, messages_limit: 50, tokens_used: 1000, tokens_limit: 400000, resets_at: null});
  getUsageHistory.mockResolvedValue([{date: '2026-11-30', messages: 1, tokens: 400}, {date: '2026-12-01', messages: 2, tokens: 600}]);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); authState.config = {enabled: true, mode: 'employee'}; });

it('shows profile, usage, activity and preferences without the admin section for investigators', async () => {
  getAccountOverview.mockResolvedValue(overview());
  render(<AccountSettings/>);
  await screen.findByRole('heading', {name: 'Usage & limits'});
  expect((screen.getByLabelText('Display name') as HTMLInputElement).value).toBe('Media Analyst');
  expect(await screen.findByRole('meter', {name: 'Questions'})).toBeTruthy();
  expect(screen.getByText('Assistant tokens per day, last 2 days')).toBeTruthy();
  expect(screen.getByRole('link', {name: 'clip.wav'}).getAttribute('href')).toMatch(/^\/analyses\/case-1\/?$/);
  expect(screen.getByText(/password is set in the deployment configuration/)).toBeTruthy();
  expect(screen.queryByRole('heading', {name: 'Deployment'})).toBeNull();
});

it('saves a preference as soon as it changes', async () => {
  getAccountOverview.mockResolvedValue(overview());
  render(<AccountSettings/>);
  fireEvent.click(await screen.findByLabelText('Dark'));
  expect(updatePreferences).toHaveBeenCalledWith({theme: 'dark'});
  fireEvent.change(screen.getByLabelText(/New analysis opens on/), {target: {value: 'video'}});
  expect(updatePreferences).toHaveBeenCalledWith({default_media_tab: 'video'});
  await screen.findByText('Preferences saved to your account');
});

it('asks Cognito users without the account scope to sign in again before changing passwords', async () => {
  authState.config = {enabled: true, mode: 'cognito'};
  getAccountOverview.mockResolvedValue(overview({auth_mode: 'cognito'}));
  render(<AccountSettings/>);
  await screen.findByText(/Sign out and sign in again to change your password/);
  expect(screen.queryByLabelText('Current password')).toBeNull();
});

it('leaves deployment details to the admin console and retries when loading fails', async () => {
  getAccountOverview.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(overview({
    deployment: {auth_mode: 'cognito', deployment_mode: 'sandbox', email_backend: 'ses', assistant_global_daily_tokens: 2_000_000,
      assistant_tokens_used_24h: 50_000, assistant_messages_24h: 12, assistant_active_users_24h: 3, known_users: 9},
  }));
  render(<AccountSettings/>);
  fireEvent.click(await screen.findByRole('button', {name: 'Try again'}));
  await screen.findByRole('heading', {name: 'Profile'});
  expect(screen.queryByRole('heading', {name: 'Deployment'})).toBeNull();
  await waitFor(() => expect(getAccountOverview).toHaveBeenCalledTimes(2));
});
