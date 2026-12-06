'use client';
import {formatScore} from '../lib/api';
import Link from 'next/link';
import {ForensicEvidence, forensicLeadCount} from './forensic-evidence';
import {useAssistant, useAssistantCase, useAssistantPlayhead} from './assistant/assistant-context';
import {caseFacts} from './assistant/case-context';
import {AssistantToggle} from './assistant/assistant-sidebar';
import {useCallback, useEffect, useRef, useState} from 'react';
import {TraceLoadingMark} from './trace/trace-mark';
import {usePageControls} from './dashboard-shell';
import {ThemeToggle} from './theme';
import {
  addCaseComment, getAnalysis, getAnalysisMedia, getCaseReport, resolveCaseComment, runMoreModels, SCREENING_STATUS,
  clock, type AnalysisDetail, type CaseReport, type Finding, type ScoreExplanation,
} from '../lib/workflow';
import {useAuth} from './auth';
import {ActivityNotes} from './workspace/activity-notes';
import {
  BOOKMARK_BODY, bookmarksFor, captureFrame, forgetBookmark, rememberBookmark, type FrameBookmark,
} from './workspace/frame-bookmarks';
import {MediaCanvas} from './workspace/media-canvas';
import {buildTracks, EvidenceTracks, type InspectorTab} from './workspace/evidence-tracks';
import {BookmarkRail} from './workspace/bookmark-rail';
import {ModelsDashboard, dashboardFrameTimes, flaggedSummary} from './workspace/models-dashboard';
import {timeKey, useFrameThumbs} from './workspace/frame-thumbs';
import {ModelList, scoreAt} from './workspace/model-list';
import {ModelsNotRun} from './workspace/models-not-run';
import {ReviewChecks, supplementaryChecks} from './review-checks';
import {canExplain, ExplainButton, ExplainProgress, OcclusionOverlay, onExplainedFrame, useScoreExplain, vizTint} from './workspace/score-explain';
import {detectorTask} from './workspace/findings-inspector';
import {screeningResult} from './workspace/officer-summary';

/** Where the workbench opens: a time and the model to follow. Keep the object's identity stable. */
export interface WorkspaceEntry {time?: number; runId?: string}

/**
 * `entry` + `onSummary` let a separate summary page own the Summary view: the workspace opens straight
 * into Technical details at `entry`, and "Summary" / Back / Esc call `onSummary` instead of switching views.
 */
export function AnalysisWorkspace({id, entry, onSummary}: {
  id: string; entry?: WorkspaceEntry; onSummary?: () => void;
}) {
  const auth = useAuth();
  const pageControls = usePageControls();
  const mediaRef = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [view, setViewState] = useState<'summary' | 'technical'>(onSummary ? 'technical' : 'summary');
  const setView = (next: 'summary' | 'technical') => { if (next === 'summary' && onSummary) onSummary(); else setViewState(next); };
  const technical = view === 'technical';
  const [analysis, setAnalysis] = useState<AnalysisDetail | null>(null);
  const assistant = useAssistant();
  // The assistant sidebar tailors its suggested questions to this case.
  useAssistantCase(analysis ? caseFacts(analysis) : null);
  const [report, setReport] = useState<CaseReport | null>(null);
  const [mediaUrl, setMediaUrl] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [comment, setComment] = useState('');
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [overlay, setOverlay] = useState(false);
  const [opacity, setOpacity] = useState(0.55);
  const [currentTime, setCurrentTime] = useState(0);
  const [windowIndex, setWindowIndex] = useState(0);
  const [bookmarks, setBookmarks] = useState<FrameBookmark[]>([]);
  const [bookmarkMessage, setBookmarkMessage] = useState('');
  const [bookmarking, setBookmarking] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('models');
  const [fullscreen, setFullscreen] = useState(false);
  // Technical view: the one model the inspector, the video and the timeline follow.
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [explanations, setExplanations] = useState<Record<string, ScoreExplanation>>({});
  const [showMap, setShowMap] = useState(true);
  // Explaining a score pauses playback (the map is for one frame) and draws the scan animation over the media.
  const explainer = useScoreExplain({
    analysis,
    onStart: () => { if (mediaRef.current && !mediaRef.current.paused) mediaRef.current.pause(); },
    onResult: result => setExplanations(current => ({...current, [result.run_id]: result})),
    onShowMap: setShowMap,
    onSeek: seconds => seek(seconds),
  });
  // A moment chosen in Summary (no player there), applied once Technical details mounts the video.
  const pendingSeek = useRef<number | null>(null);
  const benchRef = useRef<HTMLDivElement>(null);
  // Width of the right-hand inspector in the workbench, set by dragging the divider; null = CSS default.
  const [inspectorWidth, setInspectorWidth] = useState<number | null>(null);
  const still = analysis?.media.media_kind === 'image';
  // The assistant reads this when a question is sent: "this frame" means the player's current time.
  useAssistantPlayhead(analysis && !still ? analysis.id : null, analysis && !still ? currentTime : null);
  const frameTimes = analysis ? dashboardFrameTimes(analysis) : [];
  const videoThumbs = useFrameThumbs(mediaUrl, frameTimes, analysis?.media.media_kind === 'video');
  // A still image is its own (only) frame: every highlighted "frame" shows the image itself.
  const thumbs = still && mediaUrl ? Object.fromEntries(frameTimes.map(time => [timeKey(time), mediaUrl])) : videoThumbs;
  const selected = analysis?.findings.find(item => item.id === selectedId) ?? analysis?.findings[0] ?? null;
  const expire = useRef(auth.expire);
  expire.current = auth.expire;

  useEffect(() => {
    if (!auth.token) return;
    let active = true;
    let url = '';
    setLoading(true);
    Promise.all([getAnalysis(id, auth.token), getCaseReport(id, auth.token), getAnalysisMedia(id, auth.token)])
      .then(([next, draft, blob]) => {
        if (!active) return;
        url = URL.createObjectURL(blob);
        setAnalysis(next);
        setReport(draft);
        setMediaUrl(url);
        const run = entry?.runId ?? defaultRun(next);
        setSelectedRunId(run);
        setSelectedId(firstFindingOf(next, run)?.id ?? null);
        setBookmarks(bookmarksFor(id, next.comments));
        setError('');
      })
      .catch(reason => {
        if (!active) return;
        if (reason instanceof Error && reason.message === 'SESSION_EXPIRED') expire.current();
        else setError(reason instanceof Error ? reason.message : 'The analysis could not be loaded.');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [auth.token, id, entry]);

  // Open at the entry time once the media can seek.
  useEffect(() => {
    const time = entry?.time;
    const node = mediaRef.current;
    if (time == null || !node || !mediaUrl) return;
    const go = () => { node.currentTime = Math.max(0, time); setCurrentTime(node.currentTime); };
    if (node.readyState >= 1) { go(); return; }
    node.addEventListener('loadedmetadata', go, {once: true});
    return () => node.removeEventListener('loadedmetadata', go);
  }, [entry, mediaUrl, loading]);

  useEffect(() => {
    const sync = () => setFullscreen(Boolean(document.fullscreenElement) && document.fullscreenElement === benchRef.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const node = benchRef.current;
    if (!node) return;
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else if (node.requestFullscreen) void node.requestFullscreen().catch(() => setFullscreen(value => !value));
    else setFullscreen(value => !value); // No Fullscreen API: fill the window instead.
  }, []);

  const keyHandler = useRef<(event: KeyboardEvent) => void>(() => undefined);
  useEffect(() => {
    if (!technical) return;
    // The workbench covers the window; stop the page behind it from scrolling.
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, [technical]);
  useEffect(() => {
    const node = mediaRef.current;
    if (!technical || !node || pendingSeek.current == null) return;
    node.currentTime = pendingSeek.current;
    pendingSeek.current = null;
  }, [technical]);
  useEffect(() => {
    if (!technical) return;
    const listener = (event: KeyboardEvent) => keyHandler.current(event);
    document.addEventListener('keydown', listener);
    return () => document.removeEventListener('keydown', listener);
  }, [technical]);

  useEffect(() => {
    try {
      const saved = Number(window.localStorage.getItem(INSPECTOR_WIDTH_KEY));
      if (saved > 0) setInspectorWidth(saved);
    } catch { /* storage unavailable: keep the default width */ }
  }, []);

  function resizeInspector(width: number) {
    const bench = benchRef.current?.getBoundingClientRect().width ?? window.innerWidth;
    const next = Math.round(Math.min(Math.max(width, INSPECTOR_MIN), Math.max(INSPECTOR_MIN, bench - STAGE_MIN)));
    setInspectorWidth(next);
    try { window.localStorage.setItem(INSPECTOR_WIDTH_KEY, String(next)); } catch { /* not persisted */ }
  }

  function startResize(event: React.PointerEvent<HTMLDivElement>) {
    const bench = benchRef.current;
    if (!bench) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture?.(event.pointerId);
    const right = bench.getBoundingClientRect().right;
    const move = (e: PointerEvent) => resizeInspector(right - e.clientX);
    const stop = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', stop);
      handle.removeEventListener('pointercancel', stop);
      bench.classList.remove('resizing');
    };
    bench.classList.add('resizing');
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
  }

  function currentInspectorWidth() {
    return benchRef.current?.querySelector<HTMLElement>('.wb-inspector')?.getBoundingClientRect().width ?? inspectorWidth ?? INSPECTOR_MIN;
  }

  function togglePlay() {
    const node = mediaRef.current;
    if (!node) return;
    if (node.paused) void node.play?.()?.catch?.(() => undefined);
    else node.pause();
  }

  function changeSpeed(value: number) {
    setSpeed(value);
    if (mediaRef.current) mediaRef.current.playbackRate = value;
  }

  function seek(seconds: number) {
    const node = mediaRef.current;
    if (!node) {
      // Summary has no video player: open Technical details at that moment instead.
      if (!technical && analysis?.media.media_kind === 'video') {
        pendingSeek.current = Math.max(0, seconds);
        setCurrentTime(pendingSeek.current);
        setView('technical');
      }
      return;
    }
    node.currentTime = Math.max(0, seconds);
    setCurrentTime(node.currentTime);
  }

  function selectFinding(finding: Finding) {
    setSelectedId(finding.id);
    if (analysis) setSelectedRunId(runFor(analysis, finding)?.id ?? null);
    seek(finding.start_time);
    setOverlay(Boolean(finding.attribution?.available));
    const stored = finding.attribution?.metadata?.windows;
    if (Array.isArray(stored) && stored.length) {
      let best = 0;
      stored.forEach((item, index) => {
        const delta = typeof item === 'object' && item && 'score_delta' in item ? Number(item.score_delta) : 0;
        const current = typeof stored[best] === 'object' && stored[best] && 'score_delta' in stored[best] ? Number(stored[best].score_delta) : 0;
        if (delta > current) best = index;
      });
      setWindowIndex(best);
    }
  }

  /** Runs models the case has not run; their results and the refreshed AI draft join this case. */
  async function runModels(detectors: string[]) {
    if (!auth.token) return;
    try {
      const updated = await runMoreModels(id, detectors, auth.token);
      setAnalysis(updated);
      setReport(await getCaseReport(id, auth.token));
    } catch (reason) {
      if (reason instanceof Error && reason.message === 'SESSION_EXPIRED') { auth.expire(); return; }
      throw reason;
    }
  }

  async function postComment(event: React.FormEvent) {
    event.preventDefault();
    if (!auth.token || !comment.trim()) return;
    try {
      const created = await addCaseComment(id, {
        body: comment.trim(), finding_id: selected?.id, parent_id: replyTo, timestamp_seconds: currentTime,
      }, auth.token);
      setAnalysis(current => current ? {...current, comments: [...current.comments, created]} : current);
      setComment('');
      setReplyTo(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not add comment.');
    }
  }

  async function bookmark() {
    if (!auth.token || bookmarking) return;
    const time = mediaRef.current?.currentTime ?? currentTime;
    const image = captureFrame(mediaRef.current);
    setBookmarking(true);
    setBookmarkMessage('Saving frame…');
    try {
      const created = await addCaseComment(id, {
        body: BOOKMARK_BODY, timestamp_seconds: time, finding_id: selected?.id,
      }, auth.token);
      const entry = {id: created.id, time: created.timestamp_seconds ?? time, image};
      rememberBookmark(id, entry);
      setBookmarks(current => [...current.filter(item => item.id !== entry.id), entry].sort((a, b) => a.time - b.time));
      setAnalysis(current => current ? {...current, comments: [...current.comments, created]} : current);
      setBookmarkMessage(image ? 'Frame bookmarked.' : analysis?.media.media_kind === 'video' ? 'Timestamp saved. A picture is stored when the video frame can be read.' : 'Timestamp bookmarked.');
    } catch (reason) {
      setBookmarkMessage(reason instanceof Error ? reason.message : 'Could not bookmark this frame.');
    } finally {
      setBookmarking(false);
    }
  }

  function removeBookmark(bookmarkId: string) {
    forgetBookmark(id, bookmarkId);
    setBookmarks(current => current.filter(item => item.id !== bookmarkId));
    setBookmarkMessage('Removed from the frame strip. The case note remains.');
  }

  function resolve(commentId: string) {
    if (!auth.token) return;
    resolveCaseComment(id, commentId, auth.token).then(updated => {
      setAnalysis(current => current ? {...current, comments: current.comments.map(entry => entry.id === updated.id ? updated : entry)} : current);
    }).catch(reason => setError(reason instanceof Error ? reason.message : 'Could not update the note.'));
  }

  if (loading) return <>{pageControls}<section className="empty-panel" aria-live="polite"><TraceLoadingMark/> <h2>Loading analysis</h2><p>Fetching media, findings, and the draft report.</p></section></>;
  if (error && !analysis) return <>{pageControls}<section className="empty-panel"><h2>Analysis unavailable</h2><p>{error}</p></section></>;
  if (!analysis || !report) return null;
  const duration = analysis.media.duration_seconds ?? Math.max(1, ...analysis.findings.map(item => item.end_time ?? item.start_time));
  const heatmap = Array.isArray(selected?.attribution?.metadata?.heatmap) ? selected.attribution.metadata.heatmap as number[][] : null;
  const cropJpeg = typeof selected?.attribution?.metadata?.crop_jpeg_base64 === 'string' ? selected.attribution.metadata.crop_jpeg_base64 : null;
  const temporal = Array.isArray((selected?.attribution?.metadata?.views as {temporal_importance?: number[]})?.temporal_importance)
    ? (selected?.attribution?.metadata?.views as {temporal_importance: number[]}).temporal_importance : null;
  const explainedFrames = analysis.findings.filter(finding => finding.modality === 'video' && Array.isArray(finding.attribution?.metadata?.heatmap));
  const explainedIndex = explainedFrames.findIndex(finding => finding.id === selected?.id);
  const videoRun = analysis.model_runs.find(run => run.modality === 'video' && run.model_name === selected?.model_name);
  const audioRun = analysis.model_runs.find(run => run.modality === 'audio' && run.model_name === selected?.model_name);
  const rawWindows = selected?.attribution?.metadata?.windows;
  const parsedWindows = Array.isArray(rawWindows) ? rawWindows.flatMap(item => {
    if (!item || typeof item !== 'object' || !('score_delta' in item) || !('start' in item) || !('end' in item)) return [];
    return [{
      start: Number(item.start), end: Number(item.end), score_delta: Number(item.score_delta),
      fill: 'fill' in item && typeof item.fill === 'string' ? item.fill : undefined,
    }];
  }) : [];
  const windows = parsedWindows.length ? parsedWindows : null;
  const activeWindow = windows?.length ? windows[Math.min(windowIndex, windows.length - 1)] : null;
  const displayedFill = typeof selected?.attribution?.metadata?.displayed_fill === 'string' ? selected.attribution.metadata.displayed_fill : activeWindow?.fill;
  const rankingsAgree = selected?.attribution?.metadata?.fill_rankings_agree;
  const igRecord = recordOrNull(selected?.attribution?.metadata?.integrated_gradients);
  const attentionRecord = recordOrNull(selected?.attribution?.metadata?.attention);

  const attributionPanel = selected?.attribution?.available ? <div className="attribution-panel">
    <p>{selected.attribution.summary || 'Highlighted areas had greater influence on this model output.'}</p>
    {windows
      ? <p>Masking a span changes the spoof screening score. That change is model sensitivity, not proof the span was synthesized.</p>
      : <p>This visualization indicates model sensitivity, not proof that those pixels were manipulated.</p>}
    {heatmap && cropJpeg && <FaceCompare cropJpeg={cropJpeg} heatmap={heatmap} opacity={overlay ? opacity : 0}/>}
    {heatmap && !cropJpeg && <div className="heatmap" style={{opacity: overlay ? opacity : 1}}>{heatmap.map((row, y) => <div key={y}>{row.map((value, x) => <i key={x} style={{background: vizTint('up', value)}}/>)}</div>)}</div>}
    {windows && activeWindow && <>
      <OcclusionChart windows={windows} active={Math.min(windowIndex, windows.length - 1)} opacity={overlay ? opacity : 0.25} onSelect={index => { setWindowIndex(index); seek(windows[index].start); }}/>
      <p>Masking this 500 ms segment changed the model screening score by {activeWindow.score_delta.toFixed(3)}. Fill: {displayedFill ?? 'stored fill'}.</p>
      {selected.attribution.metadata.repeat_padded === true && <p>Part of the analyzed 4.0375 s input repeats the start of this recording.</p>}
      {selected.attribution.metadata.truncated === true && <p>Attribution covers 0–4.0375 s. Later audio was outside the model input.</p>}
      {rankingsAgree === false && <p>Zeros, local mean, and low-level noise do not rank these windows the same way. The disagreement is stored with the finding.</p>}
    </>}
    {temporal && !windows && <div className="temporal-bars" aria-label="Temporal importance">{temporal.map((value, index) => <i key={index} style={{height: `${Math.max(8, value * 100)}%`}}/>)}</div>}
    {windows && igRecord && <details><summary>Integrated gradients, secondary experiment</summary><p>These bins are not the investigator timeline. {igComparison(igRecord)}</p></details>}
    {windows && attentionRecord && <details><summary>Internal model attention</summary><AttentionNote attention={attentionRecord}/></details>}
    <dl className="attribution-facts">
      {windows
        ? <>
          <div><dt>File screening score</dt><dd>{audioRun?.raw_score == null ? selected.raw_score.toFixed(2) : audioRun.raw_score.toFixed(2)}</dd></div>
          <div><dt>Displayed fill</dt><dd>{displayedFill ?? 'stored fill'}</dd></div>
        </>
        : <>
          <div><dt>Frame screening score</dt><dd>{selected.raw_score.toFixed(2)}</dd></div>
          <div><dt>Video screening score</dt><dd>{videoRun?.raw_score == null ? 'Not available' : videoRun.raw_score.toFixed(2)}</dd></div>
        </>}
      <div><dt>Attribution method</dt><dd>{selected.attribution.method}</dd></div>
      <div><dt>Model version</dt><dd>{selected.model_name} {selected.model_version}</dd></div>
    </dl>
  </div> : null;
  const fileFacts = analysis.forensics?.find(check => check.check_id === 'file_facts')?.facts;
  const frameRate = typeof fileFacts?.frame_rate === 'number' && fileFacts.frame_rate > 0 ? fileFacts.frame_rate : 30;
  const orderedFindings = [...analysis.findings].sort((a, b) => a.start_time - b.start_time);
  keyHandler.current = event => {
    const target = event.target as HTMLElement | null;
    if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
    const key = event.key.toLowerCase();
    const isVideo = analysis.media.media_kind === 'video';
    const step = event.shiftKey || !isVideo ? 1 : 1 / frameRate;
    let handled = true;
    if (key === ' ' || key === 'k') {
      if (key === ' ' && target?.closest('button, summary, a')) return;
      togglePlay();
    } else if (key === 'arrowleft') seek(currentTime - step);
    else if (key === 'arrowright') seek(currentTime + step);
    else if (key === 'n') { const next = orderedFindings.find(item => item.start_time > currentTime + 0.01); if (next) selectFinding(next); }
    else if (key === 'p') { const previous = [...orderedFindings].reverse().find(item => item.start_time < currentTime - 0.01); if (previous) selectFinding(previous); }
    else if (key === 'b' && !still) void bookmark();
    else if (key === 'f') toggleFullscreen();
    else if (key === 'a' && auth.token) assistant.toggle();
    else if (key === 'escape' && !document.fullscreenElement) setView('summary');
    else handled = false;
    if (handled) event.preventDefault();
  };

  // Model-backed checks (micro-expression spotting) are listed under Models instead.
  const reviewChecks = supplementaryChecks(analysis.review_checks);
  const tabs = INSPECTOR_TABS.filter(tab => tab.id === 'supplementary' ? technical && reviewChecks.length > 0 : true);
  const activeTab = tabs.some(tab => tab.id === inspectorTab) ? inspectorTab : 'models';
  function openTab(next: InspectorTab) {
    setInspectorTab(next);
    // Every tab opens at the top, so the summary line and sub-nav sit in the same place on each.
    const panel = document.getElementById('wb-inspector-panel');
    if (panel) panel.scrollTop = 0;
  }
  // Summary is the officer overview: the video itself is watched in Technical details.
  const summaryHidesMedia = analysis.media.media_kind === 'video';
  const modelFlags = flaggedSummary(analysis);
  const screeningState = screeningResult(analysis).state;
  const flagDescription = screeningState === 'flagged' ? 'analysis-flag-description' : undefined;
  const selectedRun = analysis.model_runs.find(run => run.id === selectedRunId) ?? null;
  const selectedExplanation = selectedRun ? explanations[selectedRun.id] : undefined;
  const mapOnFrame = showMap && onExplainedFrame(selectedExplanation, currentTime, frameRate);
  const stageScore = selectedRun && analysis.media.media_kind !== 'audio' ? scoreAt(selectedRun.samples, still ? 0 : currentTime) : null;
  const stageOver = stageScore != null && stageScore.raw_score >= selectedRun!.threshold;
  const stageBadge = selectedRun && selectedRun.modality === 'video' && (!still || showMap) ? <>
    <b>{detectorTask(selectedRun.model_name, analysis.media.media_kind)}</b>
    <span className={stageOver ? 'over' : undefined}>{stageScore ? <>Model score {formatScore(stageScore.raw_score, selectedRun!.threshold)}</> : `No stored score for this ${still ? 'image' : 'frame'}`}</span>
    {mapOnFrame && <span className="stage-badge-map">Map: red raised · blue lowered</span>}
    {selectedExplanation?.grid && showMap && !mapOnFrame && selectedExplanation.time_seconds != null && <button type="button" onClick={() => seek(selectedExplanation.time_seconds as number)}>
      Map is for {clock(selectedExplanation.time_seconds)}. Go there</button>}
  </> : null;
  function selectRun(runId: string | null) {
    setSelectedRunId(runId);
    if (runId && activeTab !== 'models') setInspectorTab('models');
  }
  const leadCount = forensicLeadCount(analysis.forensics);
  const reviewLeads = reviewChecks.reduce((total, check) => total + check.intervals.length, 0);

  return <div className="case-workspace">
    {analysis.development_mock && <p className="mock-banner">Development mock adapter. These values are not model predictions.</p>}
    <div className="workspace-case-controls">
      <div className="analysis-view-picker">
        <div className="analysis-tabs" role="tablist" aria-label="Analysis views" onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === 'Home' ? 'summary' : event.key === 'End' ? 'technical' : technical ? 'summary' : 'technical';
          setView(next);
          document.getElementById(`analysis-tab-${next}`)?.focus();
        }}>
          <button type="button" role="tab" id="analysis-tab-summary" aria-selected={!technical} aria-controls="analysis-view-panel" tabIndex={technical ? -1 : 0} onClick={() => setView('summary')}>Summary</button>
          <button type="button" role="tab" id="analysis-tab-technical" aria-selected={technical} aria-controls="analysis-view-panel" aria-describedby={flagDescription} tabIndex={technical ? 0 : -1} onClick={() => setView('technical')}>Technical details</button>
        </div>
        {flagDescription && <span id={flagDescription} className="analysis-review-badge">Flagged for review</span>}
      </div>
      <div className="workspace-case-actions">
        {!technical && screeningState === 'incomplete' && <span className="workspace-incomplete">Screening incomplete</span>}
        {!technical && <CreateReportLink caseId={analysis.id} className="primary-button"/>}
        {pageControls}
      </div>
    </div>
    <section className="analysis-view" role="tabpanel" id="analysis-view-panel" aria-labelledby={`analysis-tab-${view}`} tabIndex={0}>
    <div ref={benchRef} className={technical ? `case-grid workbench${fullscreen ? ' workbench-full' : ''}` : `case-grid${summaryHidesMedia ? ' case-grid-solo' : ''}`}
      style={technical && inspectorWidth ? {'--wb-inspector-w': `${inspectorWidth}px`} as React.CSSProperties : undefined}>
      {technical && <header className="wb-head">
        <button type="button" className="secondary-button wb-back" onClick={() => setView('summary')} title="Back to Summary (Esc)">
          <span className="wb-back-chevron" aria-hidden="true"/> Back
        </button>
        <span className="wb-title"><b>{analysis.media.filename}</b><small>{analysis.media.media_kind}{analysis.media.duration_seconds ? ` · ${analysis.media.duration_seconds.toFixed(1)} s` : ''}</small></span>
        <CreateReportLink caseId={analysis.id} className="primary-button wb-head-link"/>
        <ThemeToggle/>
        {auth.token && <AssistantToggle variant="labeled" className="wb-head-assistant"/>}
      </header>}
      {(technical || !summaryHidesMedia) && <MediaCanvas
        technical={technical}
        mediaKind={analysis.media.media_kind}
        mediaUrl={mediaUrl}
        mediaRef={mediaRef}
        currentTime={currentTime}
        onTime={setCurrentTime}
        onSeek={seek}
        onPlaying={setPlaying}
        bookmarks={bookmarks}
        onBookmark={() => void bookmark()}
        onOpenBookmark={seek}
        onRemoveBookmark={removeBookmark}
        bookmarkMessage={bookmarkMessage}
        bookmarking={bookmarking}
        fullscreen={fullscreen}
        onFullscreen={toggleFullscreen}
        stageBadge={technical && still ? stageBadge : null}
        stageOverlay={technical && explainer.running ? <ExplainProgress analysis={analysis} run={explainer.running.run} time={explainer.running.time}/> : null}
        frameOverlay={technical && mapOnFrame && selectedExplanation?.grid ? <OcclusionOverlay grid={selectedExplanation.grid}/> : null}
      />}
      {technical && <div className="wb-splitter" role="separator" aria-orientation="vertical" aria-label="Resize inspector" tabIndex={0}
        aria-valuenow={inspectorWidth ?? undefined} title="Drag to resize · double-click to reset"
        onPointerDown={startResize}
        onDoubleClick={() => { setInspectorWidth(null); try { window.localStorage.removeItem(INSPECTOR_WIDTH_KEY); } catch { /* ignore */ } }}
        onKeyDown={event => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          event.stopPropagation(); // arrows here resize; they must not step the video
          resizeInspector(currentInspectorWidth() + (event.key === 'ArrowLeft' ? 24 : -24));
        }}/>}
      <aside className={technical ? 'wb-inspector' : 'case-dashboard'} aria-label={technical ? 'Inspector' : 'Case dashboard'}>
        <div className="wb-inspector-tabs" role="tablist" aria-label={technical ? 'Inspector sections' : 'Dashboard sections'}>
          {tabs.map(tab => <button key={tab.id} type="button" role="tab" id={`wb-tab-${tab.id}`} aria-selected={activeTab === tab.id} aria-controls="wb-inspector-panel" onClick={() => openTab(tab.id)}>{tab.label}{tab.id === 'models' && modelFlags.detectors > 0 && <span className="tab-lead-count tab-flag-count" aria-label={`${modelFlags.detectors} models flagged`}>{modelFlags.detectors}</span>}{tab.id === 'forensics' && leadCount > 0 && <span className="tab-lead-count" aria-label={`${leadCount} leads`}>{leadCount}</span>}{tab.id === 'supplementary' && reviewLeads > 0 && <span className="tab-lead-count" aria-label={`${reviewLeads} intervals to review`}>{reviewLeads}</span>}</button>)}
        </div>
        <div className="wb-inspector-body" role="tabpanel" id="wb-inspector-panel" aria-labelledby={`wb-tab-${activeTab}`}>
          {activeTab === 'models' && technical && <ModelList
            analysis={analysis} thumbs={thumbs} currentTime={currentTime} frameRate={frameRate}
            selectedRunId={selectedRunId} selectedFindingId={selected?.id ?? null}
            explanations={explanations} showMap={showMap}
            explainStates={explainer.states} onExplain={explainer.explain} explainInTransport={!still}
            onSelectRun={selectRun} onSelectFinding={selectFinding} onSeek={seek}
            onShowMap={setShowMap}/>}
          {activeTab === 'models' && <>
            {!technical && <ModelsDashboard analysis={analysis} technical={technical} thumbs={thumbs}
              selectedId={selected?.id ?? null} onSeek={seek} onSelectFinding={selectFinding}/>}
            {technical && <>
              {selected?.attribution?.available && <section className="findings-pane wb-attribution" aria-label="Attribution">
                <header className="pane-head"><h2>Attribution</h2></header>
                <div className="compare-row">
                  <div className="attribution-toggle" role="group" aria-label="Attribution overlay">
                    <button type="button" className={!overlay ? 'active' : ''} aria-pressed={!overlay} onClick={() => setOverlay(false)}>Off</button>
                    <button type="button" className={overlay ? 'active' : ''} aria-pressed={overlay} onClick={() => setOverlay(true)} disabled={!(selected.attribution.available || heatmap)}>On</button>
                  </div>
                  <label>Opacity<input type="range" min={0.15} max={0.9} step={0.05} value={opacity} onChange={event => setOpacity(Number(event.target.value))} disabled={!overlay} aria-valuetext={`${Math.round(opacity * 100)} percent`}/></label>
                  {explainedFrames.length > 1 && <div className="explained-frame-actions" role="group" aria-label="Explained frame navigation">
                    <button type="button" className="secondary-button" disabled={explainedIndex <= 0} onClick={() => { const finding = explainedFrames[explainedIndex - 1]; if (finding) selectFinding(finding); }}>Previous explained frame</button>
                    <button type="button" className="secondary-button" disabled={explainedIndex < 0 || explainedIndex >= explainedFrames.length - 1} onClick={() => { const finding = explainedFrames[explainedIndex + 1]; if (finding) selectFinding(finding); }}>Next explained frame</button>
                  </div>}
                </div>
                {attributionPanel}
              </section>}
            </>}
          </>}
          <div hidden={activeTab !== 'models'}>
            <ModelsNotRun key={analysis.id} analysis={analysis}
              canRun={(auth.role === 'investigator' || auth.role === 'analyst') && analysis.status === SCREENING_STATUS}
              onRun={runModels}/>
          </div>
          {activeTab === 'forensics' && <ForensicEvidence checks={analysis.forensics} mediaKind={analysis.media.media_kind} onSeek={seek} thumbs={thumbs} tabs/>}
          {activeTab === 'supplementary' && <ReviewChecks checks={reviewChecks} tabs embedded onSeek={seek}/>}
          {activeTab === 'notes' && <>
            {technical && <BookmarkRail bookmarks={bookmarks} onOpen={seek} onRemove={removeBookmark}/>}
            <ActivityNotes showTitle={technical} comments={analysis.comments} comment={comment} replyTo={replyTo} currentTime={currentTime} onComment={setComment} onReply={setReplyTo} onSeek={seek} onResolve={resolve} onSubmit={event => void postComment(event)}/>
          </>}
        </div>
      </aside>
      {/* A still image has no timeline, so the workbench has no transport or tracks for it. */}
      {technical && !still && <EvidenceTracks
        analysis={analysis} duration={duration} currentTime={currentTime} playing={playing} speed={speed}
        selectedId={selected?.id ?? null} bookmarks={bookmarks} bookmarkMessage={bookmarkMessage}
        frameRate={frameRate} fullscreen={fullscreen}
        onSeek={seek} onTogglePlay={togglePlay} onSpeed={changeSpeed} onSelectFinding={selectFinding}
        onOpenTab={setInspectorTab} onFullscreen={toggleFullscreen}
        selectedRunId={selectedRunId} explanation={selectedExplanation}
        transportExtra={<>
          {stageBadge && <span className="wb-stage-readout" aria-live="polite">{stageBadge}</span>}
          {canExplain(analysis, selectedRun) && <ExplainButton analysis={analysis} run={selectedRun} currentTime={currentTime}
            state={explainer.states[selectedRun.id]} onExplain={explainer.explain} className="wb-explain"/>}
        </>}
      />}
    </div>
    </section>
    {error && <p role="alert">{error}</p>}
  </div>;
}

/** The detector run a finding came from (findings carry no run id; match on model and modality). */
/** The model the workspace opens on: the first flagged one (tracks list flagged first), else the first run. */
function defaultRun(analysis: AnalysisDetail) {
  const ids = new Set(analysis.model_runs.map(run => run.id));
  return buildTracks(analysis).find(track => ids.has(track.key))?.key ?? null;
}

function firstFindingOf(analysis: AnalysisDetail, runId: string | null) {
  const run = analysis.model_runs.find(item => item.id === runId);
  const own = run ? analysis.findings.filter(item => item.model_name === run.model_name && item.modality === run.modality) : [];
  return [...own].sort((a, b) => a.start_time - b.start_time)[0] ?? analysis.findings[0];
}

function runFor(analysis: AnalysisDetail, finding: Finding | undefined) {
  if (!finding) return undefined;
  return analysis.model_runs.find(run => run.model_name === finding.model_name && run.modality === finding.modality);
}

const INSPECTOR_WIDTH_KEY = 'deeptrace.workbench.inspectorWidth';
const INSPECTOR_MIN = 320;
const STAGE_MIN = 320;

/** Opens the report generated from this screening, with every section editable. */
function CreateReportLink({caseId, className}: {caseId: string; className: string}) {
  return <Link className={className} data-tour="review-report" href={`/analyses/${caseId}/review`}>Create report</Link>;
}

const INSPECTOR_TABS: {id: InspectorTab; label: string}[] = [
  {id: 'models', label: 'Models'},
  {id: 'forensics', label: 'Forensic evidence'},
  {id: 'supplementary', label: 'Supplementary analysis'},
  {id: 'notes', label: 'Notes'},
];

function recordOrNull(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return null;
}

function OcclusionChart({windows, active, opacity, onSelect}: {windows: {score_delta: number}[]; active: number; opacity: number; onSelect: (index: number) => void}) {
  const peak = Math.max(...windows.map(item => Math.abs(item.score_delta)), 1e-6);
  return <div className="occlusion-chart" style={{opacity}} aria-label="Temporal occlusion">{windows.map((item, index) => <button type="button" key={index} className={index === active ? 'selected' : ''} aria-pressed={index === active} onClick={() => onSelect(index)} aria-label={`Masking this 500 ms segment changed the model screening score by ${item.score_delta.toFixed(3)}`}><i style={{height: `${Math.max(8, Math.abs(item.score_delta) / peak * 100)}%`, background: item.score_delta >= 0 ? 'var(--teal)' : 'var(--amber)'}}/></button>)}</div>;
}

function igComparison(record: Record<string, unknown>) {
  const comparison = 'occlusion_comparison' in record && Array.isArray(record.occlusion_comparison) ? record.occlusion_comparison : [];
  const matched = comparison.filter(item => Boolean(item) && typeof item === 'object' && 'top_sets_match' in item && item.top_sets_match === true).length;
  if (!comparison.length) return 'No comparison with occlusion was stored.';
  return `${matched} of ${comparison.length} top-window comparisons match occlusion. Disagreements stay in the artifact.`;
}

function AttentionNote({attention}: {attention: Record<string, unknown>}) {
  const maps = 'maps' in attention && Array.isArray(attention.maps) ? attention.maps : [];
  const pools = 'pools' in attention && Array.isArray(attention.pools) ? attention.pools : [];
  return <>
    <p>Internal model attention. These weights are not a causal explanation of the screening score, and they are not a timeline.</p>
    <ul>{maps.map((item, index) => {
      if (!item || typeof item !== 'object' || !('name' in item)) return null;
      const role = 'role' in item && typeof item.role === 'string' ? item.role : '';
      return <li key={index}>{String(item.name)}. {role}</li>;
    })}</ul>
    {!!pools.length && <p>{pools.length} graph pools recorded gather indices. After pooling, node 0 is not encoder time 0.</p>}
  </>;
}

function FaceCompare({cropJpeg, heatmap, opacity}: {cropJpeg: string; heatmap: number[][]; opacity: number}) {
  const source = `data:image/jpeg;base64,${cropJpeg}`;
  return <div className="face-compare">
    <figure><figcaption>Original</figcaption><img src={source} alt="Analyzed face crop"/></figure>
    <figure><figcaption>Attribution</figcaption><div className="face-stack"><img src={source} alt="Face crop with model attribution"/><div className="heatmap heatmap-overlay" style={{opacity, gridTemplateRows: `repeat(${heatmap.length}, 1fr)`}}>{heatmap.map((row, y) => <div key={y} style={{gridTemplateColumns: `repeat(${row.length}, 1fr)`}}>{row.map((value, x) => <i key={x} style={{background: vizTint('up', value)}}/>)}</div>)}</div></div></figure>
  </div>;
}
