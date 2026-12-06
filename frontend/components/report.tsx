'use client';
import {useEffect,useRef,useState} from 'react';
import Link from 'next/link';
import {useRouter} from 'next/navigation';
import {
  addComment,formatBytes,getNotebook,
  listComments,saveNotebook,type Report,type ReviewComment,
} from '../lib/api';
import {getCaseReport, reopenCaseReport} from '../lib/workflow';
import {useAuth} from './auth';
import {createReportPdf} from '../lib/report-pdf';
import {ReportPdfDownload} from './report-pdf-download';
import {REPORT_STATUS_LABELS} from '../lib/report-presentation';
import {ReportOverview, ReportTechnical} from './report-content';
import {ForensicEvidence} from './forensic-evidence';
import {usePageControls} from './dashboard-shell';

/**
 * `pdf`: show the report as the exact PDF the download produces (saved report page). Without it the
 * overview/technical web view is shown (inline screening result).
 */
export function ReportView({report:r,onReset,pdf=false}:{report:Report;onReset:()=>void;pdf?:boolean}) {
  const auth=useAuth();
  const router=useRouter();
  const heading=useRef<HTMLElement>(null);
  const pdfViewer=useRef<HTMLElement>(null);
  const pageControls=usePageControls();
  const [pdfFull,setPdfFull]=useState(false);
  const [reportView,setReportView]=useState<'overview'|'technical'>('overview');
  const [workflow,setWorkflow]=useState(r.workflow_status??'draft');
  const [reviewMessage,setReviewMessage]=useState('');
  const [comments,setComments]=useState<ReviewComment[]>([]);
  const [comment,setComment]=useState('');
  const [notebook,setNotebook]=useState('');
  const [notebookMessage,setNotebookMessage]=useState('');
  const [pdfUrl,setPdfUrl]=useState<string|null>(null);
  const [pdfMessage,setPdfMessage]=useState('');
  useEffect(()=>{heading.current?.focus({preventScroll:true});heading.current?.scrollIntoView({block:'start'});setReportView('overview');setWorkflow(r.workflow_status??'draft');},[r]);
  useEffect(()=>{if(!auth.token)return;let active=true;Promise.all([listComments(r.report_id,auth.token),getNotebook(r.report_id,auth.token)]).then(([nextComments,note])=>{if(active){setComments(nextComments);setNotebook(note.body);}}).catch(()=>{if(active)setNotebookMessage('Workspace unavailable.');});return()=>{active=false;};},[auth.token,r.report_id]);
  /** The PDF carries the investigator's sections (assessment, items for review, notes) from the linked case report. */
  async function buildPdf():Promise<Blob>{
    let caseReport=null;
    if(r.analysis_id){try{caseReport=await getCaseReport(r.analysis_id,auth.token);}catch(e){if(e instanceof Error&&e.message==='SESSION_EXPIRED')auth.expire();throw new Error('The investigator assessment could not be loaded; the PDF was not generated.');}}
    return createReportPdf({...r,workflow_status:workflow},caseReport?.current);
  }
  // PDF view: the same bytes the download produces, shown in the browser's PDF viewer.
  useEffect(()=>{
    if(!pdf)return;
    let active=true;let url='';
    setPdfMessage('');
    buildPdf().then(blob=>{if(!active)return;url=URL.createObjectURL(blob);setPdfUrl(url);})
      .catch(e=>{if(active)setPdfMessage(e instanceof Error?e.message:'The PDF could not be generated.');});
    return()=>{active=false;if(url)URL.revokeObjectURL(url);};
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[pdf,auth.token,r,workflow]);
  useEffect(()=>{const sync=()=>setPdfFull(document.fullscreenElement===pdfViewer.current&&!!pdfViewer.current);document.addEventListener('fullscreenchange',sync);return()=>document.removeEventListener('fullscreenchange',sync);},[]);
  function togglePdfFull(){const el=pdfViewer.current;if(!el)return;if(document.fullscreenElement)void document.exitFullscreen?.();else void el.requestFullscreen?.()?.catch?.(()=>undefined);}
  const investigator=auth.role==='analyst'||auth.role==='investigator';
  /** Reopen the case and go to its report editor, where the report can be edited and created again. */
  async function recreate(){if(!r.analysis_id)return;setReviewMessage('Reopening…');try{await reopenCaseReport(r.analysis_id,auth.token);router.push(`/analyses/${r.analysis_id}/review`);}catch(e){if(e instanceof Error&&e.message==='SESSION_EXPIRED')auth.expire();else setReviewMessage(e instanceof Error?e.message:'Could not reopen the report.');}}
  async function postComment(e:React.FormEvent){e.preventDefault();if(!auth.token||!comment.trim())return;try{const next=await addComment(r.report_id,comment.trim(),auth.token);setComments(items=>[...items,next]);setComment('');}catch(e){setReviewMessage(e instanceof Error?e.message:'Could not add comment.');}}
  async function storeNotebook(){if(!auth.token)return;setNotebookMessage('Saving…');try{await saveNotebook(r.report_id,notebook,auth.token);setNotebookMessage('Saved.');}catch(e){setNotebookMessage(e instanceof Error?e.message:'Could not save notebook.');}}
  return <section className={`report screening-report report-${reportView}`} ref={heading} tabIndex={-1} aria-label="Screening report">
    {/* The saved report page shows only the PDF: its title, status and actions are in the PDF itself. */}
    {!pdf&&<>
    <header className="screening-report-heading">
      <div>
        <p className="screening-report-reference">Screening report{r.owner && <span> · {r.owner}</span>}</p>
        <h1>{r.media.filename}</h1>
        <p className="screening-report-meta">{r.media.media_kind === 'video' ? 'Video' : r.media.media_kind === 'image' ? 'Image' : 'Audio'} · {formatBytes(r.media.size_bytes)}{r.media.duration_seconds != null && ` · ${r.media.duration_seconds.toFixed(2)} seconds`}</p>
      </div>
      <span className={`workflow-badge ${workflow}`}>{REPORT_STATUS_LABELS[workflow]}</span>
    </header>
    <div className="report-actions">
      {investigator&&workflow!=='reviewed'&&r.analysis_id&&<Link className="primary-button review-button" href={`/analyses/${r.analysis_id}/review`}>Create report</Link>}
      {investigator&&workflow==='reviewed'&&r.analysis_id&&<button className="secondary-button review-button" onClick={()=>void recreate()}>Recreate report</button>}
      {/* The PDF is the created report: it exists once the investigator creates it. */}
      {workflow==='reviewed' && (pdf
        ? pdfUrl && !pdfMessage && <a className="secondary-button" href={pdfUrl} download={`deeptrace-screening-${r.report_id}.pdf`}>Download PDF</a>
        : <ReportPdfDownload key={r.report_id} reportId={r.report_id} report={r}/>)}
      {r.analysis_id&&<Link className="secondary-button review-button" data-tour="open-case" href={`/analyses/${r.analysis_id}`}>Open workspace</Link>}
      <button className="text-button" onClick={onReset}>New screening</button>
    </div>
    </>}
    {!!reviewMessage && <p className="report-review-message" aria-live="polite">{reviewMessage}</p>}
    {pdf ? <section className={`report-pdf-viewer${pdfFull?' is-full':''}`} aria-label="Report PDF" ref={pdfViewer}>
      <h1 className="visually-hidden">{r.media.filename}</h1>
      <div className="report-pdf-bar">
        <button className="text-button report-pdf-new" onClick={onReset}>New screening</button>
        {pdfUrl&&!pdfMessage&&<>
          <button type="button" className="secondary-button" onClick={togglePdfFull} aria-pressed={pdfFull}>{pdfFull?'Exit full screen':'Full screen'}</button>
          <a className="secondary-button" href={pdfUrl} target="_blank" rel="noopener noreferrer">Open in new tab</a>
        </>}
        {pageControls}
      </div>
      {workflow!=='reviewed'&&<p className="report-pdf-draft">Draft preview. The report has not been created yet; this is what the PDF would contain now.</p>}
      {pdfMessage ? <p className="form-error">{pdfMessage}</p>
        : pdfUrl ? <iframe className="report-pdf-frame" src={`${pdfUrl}#zoom=100&pagemode=none`} title={`Report PDF · ${r.media.filename}`}/>
        : <p className="report-pdf-loading">Generating PDF…</p>}
    </section> : <>
    <div className="report-view-control" role="radiogroup" aria-label="Report detail level">
      <label><input type="radio" name={`report-view-${r.report_id}`} value="overview" checked={reportView==='overview'} onChange={()=>setReportView('overview')}/><span>Overview</span></label>
      <label><input type="radio" name={`report-view-${r.report_id}`} value="technical" checked={reportView==='technical'} onChange={()=>setReportView('technical')}/><span>Technical details</span></label>
    </div>
    {reportView === 'overview' ? <ReportOverview report={r}/> : <ReportTechnical report={r}/>}
    <ForensicEvidence checks={r.forensics} mediaKind={r.media.media_kind}/>
    </>}
    {auth.token&&<section className="report-review-workspace" aria-labelledby="report-review-title">
      <header className="report-section-heading"><h2 id="report-review-title">Review notes</h2></header>
      <div className="report-notes-grid">
        <article className="report-panel">
          <header className="report-panel-heading"><h3>Comments</h3><span>Shared</span></header>
          <div className="report-panel-body">
            <ul className="report-comment-list">{comments.length ? comments.map(item=><li key={item.comment_id}>
              <header><strong>{item.author}</strong><span>{item.author_role} · {new Date(item.created_at).toLocaleString()}</span></header><p>{item.body}</p>
            </li>) : <li className="report-empty">No comments yet.</li>}</ul>
            <form className="report-comment-form" onSubmit={postComment}>
              <label className="stack">Comment<textarea value={comment} onChange={e=>setComment(e.target.value)} maxLength={2000} aria-label="Add a review comment"/></label>
              <button className="secondary-button" disabled={!comment.trim()}>Post</button>
            </form>
          </div>
        </article>
        <article className="report-panel">
          <header className="report-panel-heading"><h3>Analysis notebook</h3><span>Private</span></header>
          <div className="report-panel-body report-private-notes">
            <label className="stack">Notes<textarea value={notebook} onChange={e=>{setNotebook(e.target.value);setNotebookMessage('');}} maxLength={10000} aria-label="Private analysis notebook"/></label>
            <div className="report-notebook-actions"><span aria-live="polite">{notebookMessage}</span><button className="secondary-button" onClick={storeNotebook}>Save notes</button></div>
          </div>
        </article>
      </div>
    </section>}
  </section>;
}
