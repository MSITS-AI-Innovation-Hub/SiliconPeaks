import {API_BASE} from './api';

export type PeriodDays = 7 | 30 | 90;

export interface AdminOverview {
  days: number;
  kpis: {
    cases_total: number; cases_open: number; cases_reported: number;
    cases_opened: number; cases_opened_previous: number;
    reports_created: number; reports_created_previous: number;
    reviews: number; reviews_previous: number;
    active_users: number; active_users_previous: number;
    findings_total: number; findings_unreviewed_open: number;
    storage_bytes: number; media_files: number;
    assistant_tokens_24h: number; assistant_global_daily_tokens: number | null;
  };
  daily: {date: string; opened: number; reports: number; reviews: number}[];
  media_mix: Record<string, number>;
  review_decisions: Record<string, number>;
  attention: {id: string; title: string; owner: string; age_days: number; unreviewed: number; reasons: string[]}[];
}

export interface AdminPerson {
  username: string; display_name: string; email: string | null; email_verified: boolean;
  role: 'administrator' | 'investigator'; enabled: boolean; status: string | null; created_at: string | null;
  managed: boolean; is_self: boolean;
  open_cases: number; reported_cases: number; reviews: number; comments: number;
  assistant_tokens_30d: number; storage_bytes: number; last_active: string | null;
}
export interface AdminPeople {source: 'cognito' | 'directory'; manage_error: string | null; people: AdminPerson[]}

export interface AdminCase {
  id: string; title: string; status: string; owner: string; media_kind: string; size_bytes: number;
  created_at: string; updated_at: string; age_days: number; finding_count: number; reviewed_count: number;
}

export interface AdminDetector {
  model_name: string; modality: string; versions: string[]; runs: number; functional: number; unavailable: number; errors: number;
  last_run: string | null; findings: number; reviewed: number; agree: number; disagree: number; uncertain: number;
  needs_expert_review: number; disagreement_rate: number | null;
}

export interface AdminAssistant {
  days: number; provider: string; metered: boolean;
  per_user_daily_messages: number | null; per_user_daily_tokens: number | null; global_daily_tokens: number | null;
  messages_per_minute: number | null;
  daily: {date: string; messages: number; tokens: number}[];
  people: {username: string; messages: number; input_tokens: number; output_tokens: number; tokens: number;
    last_used: string | null; percent_of_cap_24h: number; exhausted: boolean}[];
}

export interface AdminAuditEvent {
  id: string; actor_id: string; action: string; entity_type: string; entity_id: string; timestamp: string;
  metadata: Record<string, unknown>; analysis_id: string | null; analysis_title: string | null;
}
export interface AdminAuditPage {total: number; offset: number; limit: number; events: AdminAuditEvent[]; actions: string[]; actors: string[]}
export interface AuditFilters {actor?: string; action?: string; since?: string; until?: string; q?: string}

async function call<T>(path: string, token: string | null, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init?.body) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${API_BASE}${path}`, {...init, headers});
  if (response.status === 401) throw new Error('SESSION_EXPIRED');
  if (response.status === 204) return null as T;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data?.detail === 'string' ? data.detail : 'Request failed.');
  return data as T;
}

const query = (filters: Record<string, string | number | undefined>) => {
  const params = new URLSearchParams();
  Object.entries(filters).forEach(([key, value]) => { if (value !== undefined && value !== '') params.set(key, String(value)); });
  const text = params.toString();
  return text ? `?${text}` : '';
};
const user = (username: string) => `/v1/admin/people/${encodeURIComponent(username)}`;

export const getAdminOverview = (token: string | null, days: PeriodDays) => call<AdminOverview>(`/v1/admin/overview?days=${days}`, token);
export const getAdminPeople = (token: string | null) => call<AdminPeople>('/v1/admin/people', token);
export const setPersonRole = (token: string | null, username: string, role: AdminPerson['role']) =>
  call<null>(`${user(username)}/role`, token, {method: 'PUT', body: JSON.stringify({role})});
export const setPersonEnabled = (token: string | null, username: string, enabled: boolean) =>
  call<null>(`${user(username)}/enabled`, token, {method: 'PUT', body: JSON.stringify({enabled})});
export const signOutPerson = (token: string | null, username: string) => call<null>(`${user(username)}/sign-out`, token, {method: 'POST'});
export const invitePerson = (token: string | null, body: {email: string; role: AdminPerson['role']; username?: string; name?: string}) =>
  call<AdminPerson>('/v1/admin/people', token, {method: 'POST', body: JSON.stringify(body)});
export const getAdminCases = (token: string | null) => call<AdminCase[]>('/v1/admin/cases', token);
export const reassignCase = (token: string | null, id: string, username: string) =>
  call<{id: string; owner: string}>(`/v1/admin/cases/${encodeURIComponent(id)}/reassign`, token, {method: 'POST', body: JSON.stringify({username})});
export const getAdminDetectors = (token: string | null) => call<AdminDetector[]>('/v1/admin/detectors', token);
export const getAdminAssistant = (token: string | null, days: PeriodDays) => call<AdminAssistant>(`/v1/admin/assistant?days=${days}`, token);
export const getAdminAudit = (token: string | null, filters: AuditFilters, offset = 0, limit = 50) =>
  call<AdminAuditPage>(`/v1/admin/audit${query({...filters, offset, limit})}`, token);

export async function downloadAuditCsv(token: string | null, filters: AuditFilters) {
  const response = await fetch(`${API_BASE}/v1/admin/audit.csv${query({...filters})}`, {headers: token ? {Authorization: `Bearer ${token}`} : {}});
  if (response.status === 401) throw new Error('SESSION_EXPIRED');
  if (!response.ok) throw new Error('Could not export the audit log.');
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = `deeptrace-audit-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
