export const API_BASE = (process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:8000').replace(/\/$/, '');
export type Role = 'analyst'|'investigator'|'administrator';
export interface AuthConfig { enabled:boolean; mode?:'employee'|'cognito'; domain?:string; client_id?:string; redirect_uri?:string; logout_uri?:string; local_auto_login?:boolean }
export interface AudioCoverage {mode:'first'|'full'; analyzed_seconds:number; duration_seconds:number; windows:number; complete:boolean}
export interface FaceCoverage {
  mode:'face_alignment_v1'; frames_sampled:number; frames_with_detected_face:number;
  frames_without_detected_face:number; frames_with_unalignable_face:number; frames_scored:number; complete:boolean;
}
export type DetectorCoverage = AudioCoverage|FaceCoverage;
export interface ReviewCheck {
  technique:string; title:string; modality:'audio'|'video'; status:'measured'|'unavailable'|'error'|'not_applicable';
  method:string; summary:string; measurements:Record<string,number|string>; intervals:Record<string,unknown>[];
  limitations:string[]; version:string; validated:boolean;
}
export type ScreeningTask = 'face_manipulation'|'synthetic_video'|'audio_spoof';
export type MediaTab = 'audio'|'video'|'image';
/** What the investigator asked to screen for (backend ScreeningScope). Absent on older reports. */
export interface ScreeningScope {
  media_tab:MediaTab|null; tasks_requested:ScreeningTask[]; tasks_not_screened:ScreeningTask[];
  detectors_by_task:Partial<Record<ScreeningTask,string[]>>;
}
export interface ForensicFinding {code:string; level:'info'|'notice'; text:string; time_seconds?:number|null}
/** Non-AI file and signal facts (backend ForensicCheck). Never a score or a verdict. */
export interface ForensicCheck {
  check_id:'provenance'|'file_facts'|'structure'|'integrity'|'audio_continuity'|'keyframes'|'spectrogram';
  title:string; status:'measured'|'unavailable'|'error'|'not_applicable'; tool:string;
  facts:Record<string,string|number|boolean|null>; findings:ForensicFinding[]; limitations:string[];
  version:string; validated:boolean;
}
export interface ComponentResult {
  component:'audio'|'video'; status:'functional'|'stub'|'not_applicable'|'unavailable'|'error';
  model_name:string; model_version:string; checkpoint?:string|null; synthetic_confidence:number|null;
  anomalies?:{component:'audio'|'video';code:string;description:string;severity:string}[];
  detector_id?:string|null; detector_name?:string|null;
  task?:'face_manipulation'|'synthetic_video'|'audio_spoof'|null;
  raw_score?:number|null; display_score?:number|null; calibrated_probability?:number|null; calibration?:ScoreCalibration|null;
  threshold?:number|null; threshold_source?:string|null; threshold_validated?:boolean;
  detector_status?:'score_only'|'not_available'|'error'; aggregation_method?:string|null;
  thresholds?:{review:number|null;flag:number|null};
  threshold_validation?:{validated:boolean;dataset:string|null;target_fpr:number|null};
  operational_status?:string;
  num_samples?:number; limitations?:string[];
  coverage?:DetectorCoverage|null;
  samples?:{start_time:number;end_time?:number|null;raw_score:number;raw_logits?:number[]|null}[];
  timestamps_seconds:number[]; notes:string[];
}
export interface Report {
  report_id:string; generated_at:string; disclaimer:string; summary:string; recommended_action:string;
  examination_scope:string; review_status:string; overall_synthetic_confidence:number|null;
  evidence_summary?:Record<string,unknown>[];
  media:{filename:string;media_kind:string;size_bytes:number;duration_seconds?:number|null;container?:string|null;sha256:string};
  components:ComponentResult[]; anomalies:{code:string;description:string;severity:string;component:string}[];
  integrity:Record<string,string>; methods:string[]; limitations:string[];
  references:{organization:string;title:string;url:string;version:string;application:string}[];
  owner?:string|null; reviewer?:string|null; workflow_status?:'draft'|'submitted'|'in_review'|'reviewed';
  analysis_id?:string|null;
  review_checks?:ReviewCheck[];
  processing?:{status:string; elapsed_seconds:number; media_storage:string; workflow_storage:string; report_storage:string};
  screening?:ScreeningScope|null;
  forensics?:ForensicCheck[]|null;
}
export interface ReportSummary {
  report_id:string;generated_at:string;filename:string;media_kind:string;
  overall_synthetic_confidence:number|null;owner:string;reviewer:string|null;
  workflow_status:'draft'|'submitted'|'in_review'|'reviewed';
  /** The report's case, for reopening it to recreate the report. */
  analysis_id:string|null;
}
export interface Profile {username:string;role:Role;display_name:string;title:string}
export interface ReviewComment {
  comment_id:number;report_id:string;author:string;author_role:Role;body:string;created_at:string;
}
export interface Notebook {report_id:string;author:string;body:string;updated_at:string}
export function formatBytes(bytes:number) {
  if (!bytes) return '0 B';
  const i=Math.min(Math.floor(Math.log(bytes)/Math.log(1024)),3);
  return `${(bytes/1024**i).toFixed(i?1:0)} ${['B','KB','MB','GB'][i]}`;
}
export function formatConfidence(value:number|null|undefined) {
  if(value==null)return '—';
  const percent=value*100;
  if(percent>0&&percent<0.1)return '<0.1%';
  return `${percent.toFixed(1)}%`;
}
export const formatModelScore=formatConfidence;

/** A decision threshold to four significant figures: 0.990304 -> "0.9903". */
export function formatThreshold(value:number):string {
  return String(Number(value.toPrecision(4)));
}

/** A 0-1 model score to two decimals, with more where two would mislead: a score below 1 never shows
 *  as "1.00", and a score never rounds across its threshold (0.9991 against 0.9993 shows "0.999"). */
export function formatScore(score:number, threshold?:number|null):string {
  for (let digits=2; digits<6; digits++) {
    const text=score.toFixed(digits), shown=Number(text);
    const crosses=threshold!=null && (score>=threshold)!==(shown>=threshold);
    if (!crosses && !(score<1 && shown>=1) && !(score>0 && shown<=0)) return text;
  }
  return score.toFixed(6);
}

/** Versioned score calibration applied by the backend (deeptrace/ml/calibration.py). */
export interface ScoreCalibration {
  status:'applied'|'not_applied'; version:string; probability?:number; interval?:[number,number]; interval_level?:number;
  reference_prior?:number; dataset?:string; outside_calibration_range?:boolean; limitations?:string[]; reason?:string;
  evidence?:{label:'weak'|'moderate'|'moderately strong'|'strong'|'very strong'|'inconclusive'; supports:'manipulated'|'genuine'|null;
    likelihood_ratio_at_least:number|null; scale:string};
}

const percent=(value:number)=>`${Math.round(value*100)}%`;

/** "93% (95% range 91–95%)", or why no calibrated probability is shown. */
export function formatCalibrated(probability:number|null|undefined, calibration?:ScoreCalibration|null):string {
  if (probability==null) return calibration?.status==='not_applied' ? `Not available (${(calibration.reason ?? 'model differs from the calibrated one').replace(/\.$/,'')})` : 'Not available';
  const range=calibration?.interval ? ` (95% range ${percent(calibration.interval[0])}–${percent(calibration.interval[1])})` : '';
  return percent(probability)+range+(calibration?.outside_calibration_range ? ', beyond the calibration data' : '');
}

/** "Moderate support for manipulated media (likelihood ratio ≥ 19)", from the cautious end of the 95% range. */
export function formatEvidence(calibration?:ScoreCalibration|null):string|null {
  const evidence=calibration?.status==='applied' ? calibration.evidence : undefined;
  if (!evidence) return null;
  if (!evidence.supports) return 'Inconclusive (the 95% range spans the prior)';
  const ratio=evidence.likelihood_ratio_at_least;
  const label=evidence.label[0].toUpperCase()+evidence.label.slice(1);
  return `${label} support for ${evidence.supports} media`+(ratio==null ? '' : ` (likelihood ratio ≥ ${ratio>=100 ? Math.floor(ratio).toLocaleString('en-US') : Number(ratio.toPrecision(2))})`);
}

/** Short tag for a decision threshold, the same on every page: "calibrated, efficientnet_b4-v2", "validated" or "development". */
export function decisionRuleTag(source?:string|null, validated=false):string {
  if (source?.startsWith('calibrated_separate:')) return 'calibrated';
  if (source?.startsWith('calibrated_fpr_cap_0_05:')) return `calibrated, ${source.split(':')[1]}`;
  return validated ? 'validated' : 'development';
}

/** Sentence form of decisionRuleTag, for a note beside the threshold. */
export function decisionRuleNote(source?:string|null, validated=false):string {
  if (source?.startsWith('calibrated_separate:')) return 'Calibrated threshold';
  if (source?.startsWith('calibrated_fpr_cap_0_05:')) return `Calibrated: 5% false alarms on benchmark data (${source.split(':')[1]})`;
  return validated ? 'Validation recorded' : 'Development rule';
}

/** Human label for a decision-threshold source. */
export function formatThresholdSource(source?:string|null):string {
  if (!source) return 'Not reported';
  if (source.startsWith('calibrated_separate:')) return 'Calibrated threshold';
  if (source.startsWith('calibrated_fpr_cap_0_05:')) return `Calibrated: 5% false-alarm cap on benchmark data (${source.split(':')[1]})`;
  if (source==='default_model_decision_rule') return 'Default 0.5 rule';
  return source;
}

/** "ASVspoof 2019 LA dev; assumes a 50% prior" for the calibration basis row. */
export function calibrationBasis(calibration?:ScoreCalibration|null):string|null {
  if (calibration?.status!=='applied') return null;
  return `${calibration.dataset ?? 'Benchmark data'}; assumes a ${percent(calibration.reference_prior ?? .5)} prior`;
}
/** Screen one file. Without options the backend screens every applicable question (legacy behaviour). */
export async function analyze(file:File,token:string|null,options?:{mediaTab:MediaTab;tasks:ScreeningTask[];detectors?:string[]}):Promise<Report> {
  const body=new FormData(); body.append('file',file);
  if(options){
    body.append('media_tab',options.mediaTab);
    for(const task of options.tasks)body.append('tasks',task);
    // Chosen models; the backend checks that they match the questions above.
    for(const detector of options.detectors??[])body.append('detectors',detector);
  }
  // Submitted as a job and polled: screening can outlast the proxy's request timeout (CloudFront).
  const response=await fetch(`${API_BASE}/v1/analyze/jobs`,{method:'POST',body,headers:token?{Authorization:`Bearer ${token}`}:{}});
  if(response.status===401) throw new Error('SESSION_EXPIRED');
  const data=await readJson(response);
  if(!response.ok) throw new Error(errorDetail(data,response.status===413?'This file exceeds the upload size limit.':'The file could not be analyzed.'));
  return waitForJob<Report>(String((data as {job_id:string}).job_id),token,'The file could not be analyzed.');
}
/** Parses a JSON body; a proxy's HTML error page (502/504) yields null instead of a SyntaxError. */
async function readJson(response:Response):Promise<unknown>{
  return response.json().catch(()=>null);
}
function errorDetail(data:unknown,fallback:string):string{
  return data&&typeof data==='object'&&typeof (data as {detail?:unknown}).detail==='string'?(data as {detail:string}).detail:fallback;
}
const JOB_POLL_MS=2000;
const JOB_MAX_TRANSIENT_FAILURES=5;
/** Polls a background job (backend deeptrace/jobs.py) until it finishes; returns its result. */
export async function waitForJob<T>(jobId:string,token:string|null,fallback:string):Promise<T>{
  let failures=0;
  for(;;){
    await new Promise(resolve=>setTimeout(resolve,JOB_POLL_MS));
    let response:Response;
    try{
      response=await fetch(`${API_BASE}/v1/jobs/${encodeURIComponent(jobId)}`,{headers:token?{Authorization:`Bearer ${token}`}:{}});
    }catch{
      if(++failures>JOB_MAX_TRANSIENT_FAILURES)throw new Error('Lost contact with the server while waiting for results.');
      continue;
    }
    if(response.status===401)throw new Error('SESSION_EXPIRED');
    const data=await readJson(response) as {status?:string;result?:T;detail?:string}|null;
    if(response.status===404)throw new Error(errorDetail(data,'The job was not found; please try again.'));
    if(!response.ok||!data){
      if(++failures>JOB_MAX_TRANSIENT_FAILURES)throw new Error('Lost contact with the server while waiting for results.');
      continue;
    }
    failures=0;
    if(data.status==='done')return data.result as T;
    if(data.status==='error')throw new Error(errorDetail(data,fallback));
  }
}
async function authorizedJson<T>(path:string,token:string|null):Promise<T>{
  const response=await fetch(`${API_BASE}${path}`,{headers:token?{Authorization:`Bearer ${token}`}:{}});
  if(response.status===401) throw new Error('SESSION_EXPIRED');
  if(!response.ok) throw new Error('Unable to load saved reports.');
  return response.json();
}
export const listReports=(token:string|null)=>authorizedJson<ReportSummary[]>('/v1/reports',token);
export async function deleteReport(id:string,token:string|null){
  const response=await fetch(`${API_BASE}/v1/reports/${encodeURIComponent(id)}`,{method:'DELETE',headers:token?{Authorization:`Bearer ${token}`}:{}});
  if(response.status===401)throw new Error('SESSION_EXPIRED');
  if(!response.ok){const data=await response.json().catch(()=>({}));throw new Error(typeof data.detail==='string'?data.detail:'Could not delete report.');}
}
export const getReport=(id:string,token:string|null)=>authorizedJson<Report>(`/v1/reports/${encodeURIComponent(id)}`,token);
export const listComments=(id:string,token:string|null)=>authorizedJson<ReviewComment[]>(`/v1/reports/${encodeURIComponent(id)}/comments`,token);
export async function addComment(id:string,body:string,token:string|null){
  const response=await fetch(`${API_BASE}/v1/reports/${encodeURIComponent(id)}/comments`,{
    method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},
    body:JSON.stringify({body}),
  });
  if(response.status===401)throw new Error('SESSION_EXPIRED');
  const data=await response.json();
  if(!response.ok)throw new Error(data.detail||'Could not add comment.');
  return data as ReviewComment;
}
export const getNotebook=(id:string,token:string|null)=>authorizedJson<Notebook>(`/v1/reports/${encodeURIComponent(id)}/notebook`,token);
export async function saveNotebook(id:string,body:string,token:string|null){
  const response=await fetch(`${API_BASE}/v1/reports/${encodeURIComponent(id)}/notebook`,{
    method:'PUT',headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},
    body:JSON.stringify({body}),
  });
  if(response.status===401)throw new Error('SESSION_EXPIRED');
  const data=await response.json();
  if(!response.ok)throw new Error(data.detail||'Could not save notebook.');
  return data as Notebook;
}
export async function getReportMedia(id:string,token:string|null){
  const response=await fetch(`${API_BASE}/v1/reports/${encodeURIComponent(id)}/media`,{
    headers:token?{Authorization:`Bearer ${token}`}:{},
  });
  if(response.status===401)throw new Error('SESSION_EXPIRED');
  if(!response.ok)throw new Error('Could not load media.');
  return response.blob();
}
export const getProfile=(token:string|null)=>authorizedJson<Profile>('/v1/profile',token);
export async function updateProfile(profile:Pick<Profile,'display_name'|'title'>,token:string|null){
  const response=await fetch(`${API_BASE}/v1/profile`,{
    method:'PATCH',
    headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},
    body:JSON.stringify(profile),
  });
  if(response.status===401)throw new Error('SESSION_EXPIRED');
  const data=await response.json();
  if(!response.ok)throw new Error(data.detail||'Could not save profile.');
  return data as Profile;
}
