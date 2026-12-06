import {API_BASE, waitForJob, type DetectorCoverage, type ForensicCheck, type ReviewCheck, type ScoreCalibration, type ScreeningScope} from './api';

export const LIMITATION = 'DeepTrace provides automated screening assistance. Model outputs and attribution visualizations are advisory and require qualified human interpretation.';

export const ROLE_LABEL: Record<string, string> = {
  analyst: 'Analyst',
  investigator: 'Investigator',
  administrator: 'Administrator',
};

export const STATUS_LABEL: Record<string, string> = {
  UPLOADED: 'Uploaded',
  PROCESSING: 'Processing',
  AI_SCREENING_COMPLETE: 'Screening',
  FINALIZED: 'Report created',
};

/** A case is open for edits while in screening; once its report is created it is listed under Reports. */
export const SCREENING_STATUS = 'AI_SCREENING_COMPLETE';
export const REPORTED_STATUS = 'FINALIZED';

export type Disposition = 'agree'|'disagree'|'uncertain'|'needs_expert_review';

export interface AnalysisSummary {
  id: string;
  title: string;
  status: string;
  owner: string;
  media_kind: 'audio'|'video'|'image'|string;
  created_at: string;
  finding_count: number;
  legacy_report_id: string | null;
}

export interface Finding {
  id: string;
  modality: 'audio'|'video';
  start_time: number;
  end_time: number | null;
  model_name: string;
  model_version: string;
  preprocessing_version: string;
  raw_logits: number[] | null;
  raw_score: number;
  normalized_score: number | null;
  calibrated_probability: number | null;
  threshold: number;
  predicted_class: string;
  attribution_method: string | null;
  score_scope: string;
  human_disposition: string | null;
  attribution: {method: string; available: boolean; summary: string; metadata: Record<string, unknown>} | null;
  reviews: {id: string; actor_id: string; previous_value: string | null; new_value: string; comment: string; created_at: string}[];
}

/** One per-frame or per-window detector score, including those below the threshold. */
export interface ModelRunSample {start_time: number; end_time: number | null; raw_score: number}

export interface AnalysisDetail extends AnalysisSummary {
  media: {filename: string; media_kind: 'audio'|'video'|'image'; content_type: string; size_bytes: number; sha256: string; duration_seconds: number | null; container: string | null};
  model_runs: {id: string; modality: string; model_name: string; model_version: string; status: string; threshold: number; raw_score: number | null; calibrated_probability: number | null; calibration_version: string | null; calibration?: ScoreCalibration | null; preprocessing_version: string; notes: string[]; development_mock: boolean; coverage?:DetectorCoverage|null; coverage_limited?:boolean; samples?:ModelRunSample[]; detector_id?:string|null; task?:string|null; threshold_source?:string|null}[];
  findings: Finding[];
  comments: CaseComment[];
  limitation: string;
  development_mock: boolean;
  review_checks?:ReviewCheck[];
  screening?:ScreeningScope|null;
  forensics?:ForensicCheck[]|null;
  /** Selectable models (screening-tasks DetectorId) this case has not run and can still run. */
  detectors_not_run?:string[];
}

export interface CaseComment {
  id: string;
  author: string;
  author_role: string;
  body: string;
  finding_id: string | null;
  parent_id: string | null;
  timestamp_seconds: number | null;
  mentions: string[];
  resolved: boolean;
  created_at: string;
}

export interface ReportSection {text: string; origin: 'ai'|'human'}
export interface CaseReport {
  id: string;
  analysis_id: string;
  status: string;
  ai_original: Record<string, ReportSection>;
  current: Record<string, ReportSection>;
  revisions: {id: string; author: string; kind: string; created_at: string}[];
}

export interface DashboardData {
  screening: AnalysisSummary[];
  recently_reported: AnalysisSummary[];
}

/** Case-report sections in reading order; labels mirror backend workflow/service.py SECTIONS. Numbering: lib/report-outline.ts. */
export const REPORT_SECTIONS: {key: string; label: string}[] = [
  ['analysis_information', 'Requested examination'],
  ['media_information', 'Evidence submitted'],
  ['models_used', 'Examination and processing methodology'],
  ['automated_screening_results', 'Detector results'],
  ['video_findings', 'Video findings'],
  ['audio_findings', 'Audio findings'],
  ['investigator_assessment', 'Opinions and conclusions'],
  ['items_requiring_additional_review', 'Items requiring additional review'],
  ['limitations', 'Limitations'],
  ['reviewer_notes', 'Additional notes'],
  // Administrative facts the investigator records (SWGDE 18-Q-002 §5.1-5.2); backend ADMIN_SECTIONS.
  ['examining_organization', 'Examining organization'],
  ['agency_case_number', 'Submitting agency case number'],
  ['requesting_organization', 'Requesting organization'],
  ['request_date', 'Request date'],
  ['request_authority', 'Authority for request'],
].map(([key, label]) => ({key, label}));

export function clock(value: number | null | undefined) {
  if (value == null || Number.isNaN(value)) return '—';
  const minutes = Math.floor(Math.max(value, 0) / 60);
  const seconds = Math.max(value, 0) % 60;
  return `${String(minutes).padStart(2, '0')}:${seconds.toFixed(1).padStart(4, '0')}`;
}

async function send<T>(path: string, token: string | null, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init?.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${API_BASE}${path}`, {...init, headers});
  if (response.status === 401) throw new Error('SESSION_EXPIRED');
  const data = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data && typeof data === 'object' && 'detail' in data ? String(data.detail) : 'Request failed.';
    throw new Error(detail);
  }
  return data as T;
}

export const getDashboard = (token: string | null) => send<DashboardData>('/v1/dashboard', token);
export const getQueue = (token: string | null) => send<AnalysisSummary[]>('/v1/queue', token);
export const searchAnalyses = (query: string, token: string | null) => send<AnalysisSummary[]>(`/v1/search?q=${encodeURIComponent(query)}`, token);
export const getAnalysis = (id: string, token: string | null) => send<AnalysisDetail>(`/v1/analyses/${id}`, token);
export const getCaseReport = (id: string, token: string | null) => send<CaseReport>(`/v1/analyses/${id}/report`, token);
export const getAudit = (token: string | null) => send<{id: string; actor_id: string; action: string; entity_type: string; entity_id: string; timestamp: string; metadata: Record<string, unknown>}[]>('/v1/audit', token);
export const getModelInfo = (token: string | null) => send<{
  supplementary_methods?: {task:string;model:string;configured:boolean;kind:'detector'|'interval_spotter'}[];
  video_model: string; video_configured: boolean; audio_model: string; audio_configured: boolean;
  scene_model?: string; scene_configured?: boolean;
  decision_threshold: number; calibration_version: string | null; preprocessing: Record<string, string>; limitation: string; note: string;
  face_decision_rule?: string; face_decision_threshold?: number;
  tab_voice_detectors?: Partial<Record<'audio'|'video', string[]>>;
}>('/v1/settings/models', token);

export async function getAnalysisMedia(id: string, token: string | null) {
  const response = await fetch(`${API_BASE}/v1/analyses/${id}/media`, {headers: token ? {Authorization: `Bearer ${token}`} : {}});
  if (response.status === 401) throw new Error('SESSION_EXPIRED');
  if (!response.ok) throw new Error('Could not load media.');
  return response.blob();
}

/** On-demand forensic artifact (keyframes ZIP or spectrogram PNG), fetched with the bearer token like media. */
export async function getForensicArtifact(id: string, artifact: 'keyframes.zip'|'spectrogram.png'|'spectrogram-track.png', token: string | null) {
  const response = await fetch(`${API_BASE}/v1/analyses/${id}/forensics/${artifact}`, {headers: token ? {Authorization: `Bearer ${token}`} : {}});
  if (response.status === 401) throw new Error('SESSION_EXPIRED');
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(typeof data.detail === 'string' ? data.detail : 'The file could not be generated.');
  }
  return response.blob();
}

/** Mirrors backend ExplanationOut: occlusion (plus Grad-CAM for EfficientNet-B4), regenerated on request, never stored. */
export interface ScoreExplanation {
  run_id: string;
  model_name: string;
  modality: string;
  method: 'occlusion';
  threshold: number | null;
  time_seconds: number | null;
  baseline_score: number;
  /** baseline score minus masked score per cell; null where the model returned no score. */
  grid: {rows: number; cols: number; deltas: (number | null)[][]} | null;
  frame_jpeg_base64: string | null;
  windows: {start_time: number; end_time: number; masked_score: number; delta: number}[] | null;
  gradcam: {heatmap: number[][]; crop_jpeg_base64: string; target: string; limitations: string[]} | null;
  model_calls: number;
  limitations: string[];
  caveat: string;
}

export function explainModelRun(id: string, runId: string, timeSeconds: number | null, token: string | null) {
  return send<ScoreExplanation>(`/v1/analyses/${id}/model-runs/${runId}/explain`, token, {method: 'POST', body: JSON.stringify({time_seconds: timeSeconds})});
}

export function reviewFinding(id: string, findingId: string, disposition: Disposition, comment: string, token: string | null) {
  return send<Finding>(`/v1/analyses/${id}/findings/${findingId}/reviews`, token, {method: 'POST', body: JSON.stringify({disposition, comment})});
}

export function addCaseComment(id: string, body: {body: string; finding_id?: string | null; parent_id?: string | null; timestamp_seconds?: number | null}, token: string | null) {
  return send<CaseComment>(`/v1/analyses/${id}/comments`, token, {method: 'POST', body: JSON.stringify(body)});
}

export function resolveCaseComment(id: string, commentId: string, token: string | null) {
  return send<CaseComment>(`/v1/analyses/${id}/comments/${commentId}/resolve`, token, {method: 'POST'});
}

export function saveCaseReport(id: string, sections: Record<string, ReportSection>, token: string | null) {
  return send<CaseReport>(`/v1/analyses/${id}/report`, token, {method: 'PUT', body: JSON.stringify({sections})});
}

export function reportDiff(id: string, token: string | null) {
  return send<{section: string; label: string; ai_text: string; current_text: string; changed: boolean; current_origin: 'ai'|'human'}[]>(`/v1/analyses/${id}/report/diff`, token);
}

export function restoreRevision(id: string, revisionId: string, token: string | null) {
  return send<CaseReport>(`/v1/analyses/${id}/report/restore`, token, {method: 'POST', body: JSON.stringify({revision_id: revisionId})});
}

/** Run models the case has not run yet on its retained media; returns the updated case.
 *  Submitted as a background job and polled, because it can outlast the proxy's request timeout. */
export async function runMoreModels(id: string, detectors: string[], token: string | null) {
  const job = await send<{job_id: string}>(`/v1/analyses/${id}/runs/jobs`, token, {method: 'POST', body: JSON.stringify({detectors})});
  return waitForJob<AnalysisDetail>(job.job_id, token, 'The models could not be run.');
}

/** The case investigator creates the report from the current draft; it then appears under Reports. */
export const createCaseReport = (id: string, token: string | null) => send<AnalysisDetail>(`/v1/analyses/${id}/report/create`, token, {method: 'POST'});
/** Reopen a created report's case for edits so the report can be created again. */
export const reopenCaseReport = (id: string, token: string | null) => send<AnalysisDetail>(`/v1/analyses/${id}/report/reopen`, token, {method: 'POST'});

/** Delete a case from the workspace, with its media, findings and draft report. */
export const deleteAnalysis = (id: string, token: string | null) => send<null>(`/v1/analyses/${id}`, token, {method: 'DELETE'});

/** Mirrors backend `AssistantUsageOut`: the caller's assistant use over a rolling 24 hours. */
export interface AssistantUsage {
  /** False for the free rules assistant, which has no caps. */
  limited: boolean;
  exhausted: boolean;
  /** Share of the tighter cap used, 0–100. */
  percent_used: number;
  messages_used: number;
  messages_limit: number | null;
  tokens_used: number;
  tokens_limit: number | null;
  /** When enough usage ages out to ask again; set only while exhausted. */
  resets_at: string | null;
}

export function askAssistant(id: string, question: string, token: string | null, history: {role: 'user'|'assistant'; text: string}[] = [], signal?: AbortSignal, mediaTime?: number | null) {
  const body = {question, history, ...(mediaTime != null && Number.isFinite(mediaTime) ? {media_time: Math.max(0, mediaTime)} : {})};
  return send<{answer: string; citations: {finding_id: string; start_time?: number}[]; advisory_only: boolean; provider: string; usage?: AssistantUsage | null}>(`/v1/analyses/${id}/assistant`, token, {method: 'POST', body: JSON.stringify(body), signal});
}
export const getAssistantUsage = (token: string | null) => send<AssistantUsage>('/v1/assistant/usage', token);

/** An assistant conversation saved to the user's account (private to them; deleted with its case). */
export interface SavedConversation {
  id: string;
  case_id: string;
  case_title: string;
  title: string;
  messages: {id: string; role: 'user'|'assistant'; text: string; status: 'streaming'|'done'|'stopped'|'error';
    citations?: {finding_id: string; start_time?: number | null}[]; error?: string | null}[];
  draft: string;
  updated_at: string;
}
export const listAssistantConversations = (token: string | null) => send<SavedConversation[]>('/v1/assistant/conversations', token);
export const saveAssistantConversation = (id: string, body: Omit<SavedConversation, 'id' | 'case_title' | 'updated_at'>, token: string | null) =>
  send<SavedConversation>(`/v1/assistant/conversations/${encodeURIComponent(id)}`, token, {method: 'PUT', body: JSON.stringify(body)});
export const deleteAssistantConversation = (id: string, token: string | null) =>
  send<null>(`/v1/assistant/conversations/${encodeURIComponent(id)}`, token, {method: 'DELETE'});

export const listUsers = (token: string | null) => send<{username: string; display_name: string; role: string; active: boolean}[]>('/v1/users', token);
export function createUser(user: {username: string; password: string; role: string; display_name: string}, token: string | null) {
  return send<{username: string; display_name: string; role: string; active: boolean}>('/v1/users', token, {method: 'POST', body: JSON.stringify(user)});
}
