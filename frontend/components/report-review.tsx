'use client';
import Link from 'next/link';
import {useEffect, useMemo, useRef, useState} from 'react';
import {TraceLoadingMark} from './trace/trace-mark';
import {
  createCaseReport, getAnalysis, getAnalysisMedia, getCaseReport, reopenCaseReport, REPORT_SECTIONS,
  REPORTED_STATUS, restoreRevision, saveCaseReport, SCREENING_STATUS,
  type AnalysisDetail, type CaseReport, type Finding,
} from '../lib/workflow';
import type {Report} from '../lib/api';
import {useAuth} from './auth';
import {usePageControls} from './dashboard-shell';
import {GuidedTour} from './guide/guided-tour';
import {EMPTY_FINDINGS, guideForSurface, userKeyFromToken} from './guide/tour-copy';
import {getReport} from '../lib/api';
import {ReportPdfDownload} from './report-pdf-download';
import {detectorTask, FindingPicker, isStill} from './workspace/findings-inspector';
import {Terms} from './terms';
import {buildReportDocument, type Block, type DocSection} from '../lib/report-document';
import {ReportDocumentView} from './report-document';
import {screeningResult} from './workspace/officer-summary';

/** Sections the reviewer must write before the report can be created. */
const ASSESSMENT_KEY = 'investigator_assessment';
const ASSESSMENT_INPUT = 'investigator-assessment-input';
const REVISION_LABEL: Record<string, string> = {
  ai_generated: 'Draft generated', ai_merged: 'Draft refreshed', human_edit: 'Edited', restore: 'Restored',
};
const SECTION_LABEL = Object.fromEntries(REPORT_SECTIONS.map(section => [section.key, section.label]));
const PLACEHOLDER: Record<string, string> = {
  items_requiring_additional_review: 'Add a follow-up…',
  reviewer_notes: 'Add a note…',
};

/**
 * Investigator text in the report. It reads as the PDF prints it (plain paragraphs) and turns into a textarea
 * when clicked.
 */
function DocText({label, value, editable, placeholder, onChange}: {
  label: string; value: string; editable: boolean; placeholder: string; onChange: (text: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  if (editable && editing) {
    return <textarea className="report-doc-input" aria-label={label} autoFocus value={value} placeholder={placeholder}
      onChange={event => onChange(event.target.value)} onBlur={() => setEditing(false)}/>;
  }
  if (!value.trim()) {
    return editable ? <button type="button" className="report-doc-placeholder" onClick={() => setEditing(true)}>{placeholder}</button> : null;
  }
  if (!editable) return <p className="report-doc-para report-doc-written">{value.trim()}</p>;
  return <button type="button" className="report-doc-text editable" aria-label={`Edit ${label}`}
    onClick={() => setEditing(true)}>{value.trim()}</button>;
}

export function ReportReview({id}: {id: string}) {
  const auth = useAuth();
  const pageControls = usePageControls();
  const mediaRef = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [analysis, setAnalysis] = useState<AnalysisDetail | null>(null);
  const [report, setReport] = useState<CaseReport | null>(null);
  /** The screening record the PDF is built from. */
  const [record, setRecord] = useState<Report | null>(null);
  const [mediaUrl, setMediaUrl] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [saveState, setSaveState] = useState('');
  const [busy, setBusy] = useState(false);
  const saveTimer = useRef<number | null>(null);
  const saveInFlight = useRef<Promise<CaseReport> | null>(null);
  const assessmentInput = useRef<HTMLTextAreaElement>(null);
  const expire = useRef(auth.expire);
  expire.current = auth.expire;
  const selected = analysis?.findings.find(item => item.id === selectedId) ?? analysis?.findings[0] ?? null;

  /** Create the report, or reopen a created one so it can be edited and created again. */
  async function changeReportState(action: typeof createCaseReport, failure: string) {
    if (!auth.token || busy) return;
    setBusy(true);
    setError('');
    try {
      if (action === createCaseReport && report) {
        if (saveTimer.current !== null) {
          window.clearTimeout(saveTimer.current);
          saveTimer.current = null;
        }
        const saved = await saveDraft(report.current, auth.token);
        setReport(saved);
        setSaveState('Draft saved');
      }
      const next = await action(id, auth.token);
      setAnalysis(next);
      if (next.legacy_report_id) setRecord(await getReport(next.legacy_report_id, auth.token));
    } catch (reason) {
      if (reason instanceof Error && reason.message === 'SESSION_EXPIRED') auth.expire();
      else setError(reason instanceof Error ? reason.message : failure);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!auth.token) return;
    let active = true;
    let url = '';
    setLoading(true);
    Promise.all([getAnalysis(id, auth.token), getCaseReport(id, auth.token), getAnalysisMedia(id, auth.token)])
      .then(async ([next, draft, blob]) => {
        const screening = next.legacy_report_id ? await getReport(next.legacy_report_id, auth.token) : null;
        if (!active) return;
        setRecord(screening);
        url = URL.createObjectURL(blob);
        setAnalysis(next);
        setReport(draft);
        setMediaUrl(url);
        setSelectedId(next.findings[0]?.id ?? null);
      })
      .catch(reason => {
        if (!active) return;
        if (reason instanceof Error && reason.message === 'SESSION_EXPIRED') expire.current();
        else setError(reason instanceof Error ? reason.message : 'The review page could not be loaded.');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    };
  }, [auth.token, id]);

  const model = useMemo(() => record ? buildReportDocument(record, report) : null, [record, report]);

  function selectFinding(finding: Finding) {
    setSelectedId(finding.id);
    const node = mediaRef.current;
    if (node) node.currentTime = Math.max(0, finding.start_time);
  }

  function saveDraft(current: CaseReport['current'], token: string) {
    const previous = saveInFlight.current;
    const save = (previous ? previous.catch(() => null) : Promise.resolve()).then(() => saveCaseReport(id, current, token));
    saveInFlight.current = save;
    return save;
  }

  function scheduleSave(next: CaseReport['current']) {
    const token = auth.token;
    if (!token) return;
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      setSaveState('Saving draft…');
      void saveDraft(next, token).then(saved => {
        setReport(current => current?.current === next ? saved : current);
        if (saveTimer.current === null) setSaveState('Draft saved');
      }).catch(reason => setSaveState(reason instanceof Error ? reason.message : 'Could not save draft.'));
    }, 800);
  }

  function focusAssessment() {
    assessmentInput.current?.focus({preventScroll:true});
    assessmentInput.current?.scrollIntoView?.({block:'center'});
  }

  function editSection(key: string, text: string) {
    if (!report || busy) return;
    const origin = text === report.ai_original[key]?.text ? report.ai_original[key].origin : 'human';
    const current = {...report.current, [key]: {text, origin}};
    setReport({...report, current});
    scheduleSave(current);
  }

  if (loading) return <>{pageControls}<section className="empty-panel" aria-live="polite"><TraceLoadingMark/> <h2>Loading report review</h2><p>Fetching the media and the draft.</p></section></>;
  if (error && !analysis) return <>{pageControls}<section className="empty-panel"><h2>Review unavailable</h2><p>{error}</p></section></>;
  if (!analysis || !report) return null;
  const investigator = auth.role === 'analyst' || auth.role === 'investigator';
  const guide = guideForSurface(auth.role, 'review', analysis.status);
  const userKey = userKeyFromToken(auth.token);
  const editable = analysis.status === SCREENING_STATUS && investigator;
  const created = analysis.status === REPORTED_STATUS;
  const media = analysis.media;
  const text = (key: string) => report.current[key]?.text ?? '';
  const assessmentMissing = !text(ASSESSMENT_KEY).trim();

  const result = screeningResult(analysis);
  const flaggedTasks = [...new Set(result.flaggedModels.map(model => {
    const task = detectorTask(model);
    return task === 'Synthetic video' ? 'AI-generated video' : task;
  }))];
  const outcome = {
    flagged: 'Flagged for review', unflagged: 'No flags in checked material',
    incomplete: 'Screening incomplete', demo: 'Demonstration results only',
  }[result.state];
  const still = isStill(media.media_kind);
  const findingsSection = analysis.findings[0]?.modality === 'video' ? 'video_findings'
    : analysis.findings.length ? 'audio_findings' : 'automated_screening_results';

  function seek(time: number) {
    const node = mediaRef.current;
    if (node) node.currentTime = Math.max(0, time);
    const finding = analysis!.findings.find(item => time >= item.start_time && time <= (item.end_time ?? item.start_time));
    if (finding) setSelectedId(finding.id);
  }

  /** Editor-only guidance under a numbered heading; the PDF does not print it. */
  function sectionExtra(section: DocSection) {
    const entry = section.outline;
    if (!entry || !editable) return null;
    const required = entry.key === ASSESSMENT_KEY && assessmentMissing;
    return required ? <i className="origin-required">Required</i> : null;
  }

  /** Investigator text, shown exactly where and as the PDF prints it. */
  function renderSlot(slot: Extract<Block, {kind: 'slot'}>) {
    const sectionLabel = still && slot.key === 'video_findings' ? 'Image findings' : SECTION_LABEL[slot.key] ?? slot.key;
    const current = report!.current[slot.key];
    if (slot.mode === 'field') {
      const value = current?.origin === 'human' ? current.text : '';
      return <dl className="report-doc-facts"><dt>{slot.label}</dt><dd>{editable
        ? <input className="report-doc-input is-line" aria-label={slot.label} value={value} maxLength={300}
            placeholder="Not recorded" readOnly={busy} onChange={event => editSection(slot.key, event.target.value)}/>
        : value.trim() || slot.empty}</dd></dl>;
    }
    if (slot.mode === 'notes') {
      const value = current?.origin === 'human' ? current.text : '';
      return <div className="report-doc-slot">
        {value.trim() && <p className="report-doc-slot-label">Investigator text</p>}
        <DocText label={sectionLabel} value={value} editable={editable} placeholder="Add investigator text (optional)" onChange={next => editSection(slot.key, next)}/>
      </div>;
    }
    const value = current?.text ?? '';
    if (editable && slot.key === ASSESSMENT_KEY) {
      return <div className="report-assessment-editor">
        <label htmlFor={ASSESSMENT_INPUT}>Investigator assessment</label>
        <p id="investigator-assessment-help">Describe what you reviewed and what you observed. Include relevant timestamps and any uncertainties.</p>
        <textarea id={ASSESSMENT_INPUT} ref={assessmentInput} className="report-doc-input" value={value} required
          aria-describedby="investigator-assessment-help" readOnly={busy} placeholder="Write your assessment…"
          onChange={event => editSection(ASSESSMENT_KEY, event.target.value)}/>
      </div>;
    }
    return <div className="report-doc-slot">
      {!value.trim() && !editable && <p className="report-doc-para muted">{slot.empty}</p>}
      <DocText label={sectionLabel} value={value} editable={editable} placeholder={PLACEHOLDER[slot.key] ?? 'Add text'} onChange={next => editSection(slot.key, next)}/>
    </div>;
  }

  return <div className="report-doc-page">
    <div className="report-doc-toolbar" data-tour="review-submit">
      <div className="report-doc-toolbar-status">
        <span className={`workflow-badge ${analysis.status}`}>{created ? 'Report created' : 'Draft'}</span>
        <span className="report-doc-save" aria-live="polite">{editable ? saveState : created ? 'Read only' : 'View only'}</span>
      </div>
      <div className="report-doc-toolbar-actions">
        {created && analysis.legacy_report_id && <ReportPdfDownload key={analysis.legacy_report_id}
          reportId={analysis.legacy_report_id} report={record ?? undefined} sections={report.current}/>}
        {editable && assessmentMissing && model && <button type="button" className="primary-button" onClick={focusAssessment}>Write required assessment</button>}
        {editable && <button type="button" className={assessmentMissing ? 'secondary-button' : 'primary-button'} disabled={busy || assessmentMissing} onClick={() => void changeReportState(createCaseReport, 'The report could not be created.')}>Create report</button>}
        {created && investigator && <button type="button" className="secondary-button" disabled={busy} onClick={() => void changeReportState(reopenCaseReport, 'The report could not be reopened.')}>Recreate report</button>}
        {pageControls}
      </div>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}

    <div className="report-doc-layout">
      <article className={`report-doc-paper${editable ? ' is-editing' : ''}`} aria-label="Report">
        {model
          ? <ReportDocumentView model={model} editable={editable} renderSlot={renderSlot} sectionExtra={sectionExtra} onSeek={seek}
              cover={<header className="report-doc-title">
                <h2>Media screening report</h2>
                <p className="report-doc-filename">{media.filename}</p>
                <div className="report-screening-outcome">
                  <div>
                    <strong className={result.state === 'flagged' ? 'is-flagged' : undefined}>
                      {result.state === 'flagged' && <span aria-hidden="true">⚑ </span>}{outcome}
                    </strong>
                    {result.state === 'flagged' && <p>{flaggedTasks.join(' · ')}{analysis.findings.length > 0 && <> · {analysis.findings.length} {analysis.findings.length === 1 ? 'finding' : 'findings'}</>}</p>}
                  </div>
                  <div className="report-screening-actions">
                    {result.state === 'flagged' && <a className="secondary-button" href={`#report-section-${findingsSection}`}>View findings</a>}
                    {editable
                      ? <button type="button" className="secondary-button" onClick={focusAssessment}>Investigator assessment</button>
                      : <a className="secondary-button" href="#report-section-investigator_assessment">Investigator conclusion</a>}
                  </div>
                </div>
                <span>Screening results require qualified review.</span>
              </header>}/>
          : <p className="form-error">The screening record for this case could not be loaded, so the report cannot be shown.</p>}
        <Terms/>
      </article>

      <aside className="report-doc-evidence" aria-label="Evidence" data-tour="review-evidence">
        <div className="report-doc-evidence-head"><h2>Evidence</h2><Link className="text-button" href={`/analyses/${id}`}>Back to screening</Link></div>
        <figure className="evidence-viewer">
          {media.media_kind === 'image'
            ? <img className="review-still" src={mediaUrl} alt={`Screened image ${media.filename}`}/>
            : media.media_kind === 'video'
            ? <video ref={mediaRef} src={mediaUrl} controls/>
            : <audio ref={mediaRef} src={mediaUrl} controls/>}
          {analysis.findings.length
            ? <FindingPicker findings={analysis.findings} selected={selected} onSelect={selectFinding} mediaKind={media.media_kind}/>
            : <figcaption className="evidence-viewer-empty">{EMPTY_FINDINGS}</figcaption>}
        </figure>

        <details className="report-doc-side-card">
          <summary>Version history ({report.revisions.length})</summary>
          <ul className="report-doc-history">{report.revisions.map(revision => <li key={revision.id}>
            <span>{REVISION_LABEL[revision.kind] ?? revision.kind.replaceAll('_', ' ')} · {revision.author}</span>
            {editable && <button type="button" className="text-button" onClick={() => auth.token && restoreRevision(id, revision.id, auth.token).then(setReport)}>Restore</button>}
          </li>)}</ul>
        </details>
      </aside>
    </div>
    <GuidedTour tourId={guide.tourId} userKey={userKey} autoStart={guide.autoStart}/>
  </div>;
}
