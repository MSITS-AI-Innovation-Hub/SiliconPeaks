import {API_BASE} from './api';

export type ThemeChoice = 'light' | 'dark' | 'system';
export type MediaTabChoice = 'audio' | 'video' | 'image';

export interface Preferences {
  theme: ThemeChoice;
  sidebar_collapsed: boolean;
  assistant_open: boolean;
  default_media_tab: MediaTabChoice;
  email_notifications: boolean;
}

export const DEFAULT_PREFERENCES: Preferences = {
  theme: 'system', sidebar_collapsed: false, assistant_open: false, default_media_tab: 'audio', email_notifications: true,
};

export interface AccountEvent {
  id: string; action: string; entity_type: string;
  analysis_id: string | null; analysis_title: string | null; timestamp: string;
}

export interface AccountOverview {
  username: string;
  role: string;
  auth_mode: string;
  member_since: string | null;
  activity: {
    open_cases: number; reported_cases: number; comments: number; finding_reviews: number;
    report_edits: number; media_files: number; storage_bytes: number;
  };
  recent_events: AccountEvent[];
  limits: {
    max_upload_mb: number; max_frames: number; session_minutes: number | null;
    assistant_metered: boolean; assistant_provider: string; assistant_messages_per_minute: number | null;
    email_enabled: boolean;
  };
  deployment: {
    auth_mode: string; deployment_mode: string; email_backend: string;
    assistant_global_daily_tokens: number | null; assistant_tokens_used_24h: number;
    assistant_messages_24h: number; assistant_active_users_24h: number; known_users: number;
  } | null;
}

export interface UsageDay {date: string; messages: number; tokens: number}

async function call<T>(path: string, token: string | null, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init?.body) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${API_BASE}${path}`, {...init, headers});
  if (response.status === 401) throw new Error('SESSION_EXPIRED');
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data?.detail === 'string' ? data.detail : 'Request failed.');
  return data as T;
}

export const getAccountOverview = (token: string | null) => call<AccountOverview>('/v1/me/overview', token);
export const getUsageHistory = (token: string | null, days = 14) => call<UsageDay[]>(`/v1/me/usage?days=${days}`, token);
export const getPreferences = (token: string | null) => call<Preferences>('/v1/me/preferences', token);
export const savePreferences = (update: Partial<Preferences>, token: string | null) =>
  call<Preferences>('/v1/me/preferences', token, {method: 'PATCH', body: JSON.stringify(update)});

export const ACTION_LABEL: Record<string, string> = {
  MEDIA_UPLOADED: 'Uploaded media',
  ANALYSIS_STARTED: 'Started analysis',
  ANALYSIS_COMPLETED: 'Analysis completed',
  MODELS_ADDED: 'Ran more detectors',
  FINDING_REVIEWED: 'Reviewed a finding',
  COMMENT_CREATED: 'Commented',
  REPORT_GENERATED: 'Report drafted',
  REPORT_EDITED: 'Edited report',
  REPORT_CREATED: 'Created report',
  REPORT_REOPENED: 'Reopened report',
  REPORT_DELETED: 'Deleted report',
  ANALYSIS_DELETED: 'Deleted case',
};
