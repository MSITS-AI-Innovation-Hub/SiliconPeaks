'use client';
import {MEDIA_ICON} from './media-icons';
import {useEffect, useRef, useState} from 'react';
import {useRouter} from 'next/navigation';
import {analyze, formatBytes, type MediaTab, type Report, type ScreeningTask} from '../lib/api';
import {cardLabel, cardsForTab, defaultDetectors, fileKind, TABS, TASK_QUESTION, tasksForDetectors, type DetectorCard, type DetectorId} from '../lib/screening-tasks';
import {getModelInfo} from '../lib/workflow';
import {useAuth} from './auth';
import {useAccount} from './account-context';
import {usePageControls} from './dashboard-shell';
import {analysisMethods, type AnalysisMethod, type ModelInformationData} from './model-information';
import {ReportView} from './report';
import {ModelConvergence} from './model-convergence';
import {ScanCore} from './scan-core';

const MODEL_NAMES: Record<string, string> = {
  efficientnetb4: 'EfficientNet-B4',
  effort: 'Effort',
  community_forensics: 'Community Forensics',
  aasist: 'AASIST',
  'aasist-l': 'AASIST-L',
  nes2net: 'NES2Net',
  'cnndetection resnet-50': 'CNNDetection',
  'lfcc-lcnn (asvspoof df)': 'LFCC-LCNN',
  'softnet (casme micro s1)': 'SOFTNet',
};

/** The backend's report of one model (identifier and whether it is configured), if loaded. */
function methodFor(info: ModelInformationData | null, card: DetectorCard): AnalysisMethod | undefined {
  return info ? analysisMethods(info).find(method => method.task === card.method) : undefined;
}

const KIND_ARTICLE: Record<MediaTab, string> = {audio: 'an audio', video: 'a video', image: 'an image'};
const PREVIEW_PLAY_GUARD_MS = 1000;

const modelName = (info: ModelInformationData | null, card: DetectorCard) => {
  const model = methodFor(info, card)?.model;
  return model ? MODEL_NAMES[model.toLowerCase()] ?? model : card.fallbackName;
};


export function Screening() {
  const auth = useAuth();
  const pageControls = usePageControls();
  const {preferences, synced} = useAccount();
  const [tab, setTab] = useState<MediaTab>('audio');
  const router = useRouter();
  const [selected, setSelected] = useState<DetectorId[]>(defaultDetectors('audio'));
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState('');
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const [error, setError] = useState('');
  // Open on the tab chosen in Settings, once, before the user has picked a file or another tab.
  const appliedDefault = useRef(false);
  useEffect(() => {
    if (!synced || appliedDefault.current) return;
    appliedDefault.current = true;
    const preferred = preferences.default_media_tab;
    if (file || busy || preferred === tab || !(preferred in TABS)) return;
    setTab(preferred);
    setSelected(defaultDetectors(preferred));
  }, [synced, preferences.default_media_tab, file, busy, tab]);
  const [report, setReport] = useState<Report | null>(null);
  const [modelInfo, setModelInfo] = useState<ModelInformationData | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const lock = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const chosenAt = useRef(0);

  useEffect(() => {
    if (!file) {
      setPreview('');
      return;
    }
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  // Configured models, so the analysis state can name what the backend is running. Optional: if this
  // fails, the plain animation is shown.
  useEffect(() => {
    if (!auth.ready || (auth.config.enabled && !auth.token)) return;
    let active = true;
    getModelInfo(auth.token).then(info => { if (active) setModelInfo(info); }).catch(() => { if (active) setModelInfo(null); });
    return () => { active = false; };
  }, [auth.ready, auth.config.enabled, auth.token]);

  useEffect(() => {
    if (!busy) return;
    setElapsed(0);
    const started = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);

  const cards = cardsForTab(tab);
  // Unknown (model information not loaded) counts as available; the backend reports what actually ran.
  const available = (card: DetectorCard) => methodFor(modelInfo, card)?.configured !== false;
  const chosen = cards.filter(card => selected.includes(card.id) && available(card));
  const tasks: ScreeningTask[] = tasksForDetectors(chosen.map(card => card.id));
  const runningModels = busy ? chosen.map(card => ({id: card.id, name: modelName(modelInfo, card), method: cardLabel(card, tab)})) : [];
  const config = TABS[tab];
  // The tab's own wording where it differs (an image is not a "scene"); otherwise the shared question.
  const answers = (task: ScreeningTask) =>
    (tab === 'image' ? config.questions.find(question => question.task === task)?.label : undefined) ?? TASK_QUESTION[task];

  const choose = (next: File | null) => {
    if (lock.current) return;
    if (input.current) input.current.value = '';
    const kind = next ? fileKind(next) : null;
    if (next && kind !== tab) {
      setError(kind ? `This is ${KIND_ARTICLE[kind]} file. Use the ${TABS[kind].label} tab.`
        : `Choose a ${config.formats} file.`);
      return;
    }
    chosenAt.current = performance.now();
    setFile(next);
    setError('');
  };
  // macOS can pass the file dialog's closing double-click through to the page, where the preview player
  // now sits. Playback that starts right after choosing a file was not asked for, so stop it.
  const holdPreview = (event: React.SyntheticEvent<HTMLMediaElement>) => {
    if (performance.now() - chosenAt.current < PREVIEW_PLAY_GUARD_MS) event.currentTarget.pause();
  };

  const switchTab = (next: MediaTab) => {
    if (lock.current || next === tab) return;
    appliedDefault.current = true;
    setTab(next);
    setSelected(defaultDetectors(next));
    setFile(null);
    setError('');
    if (input.current) input.current.value = '';
  };

  const toggleDetector = (id: DetectorId, checked: boolean) =>
    setSelected(current => checked ? [...current.filter(item => item !== id), id] : current.filter(item => item !== id));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!file || !tasks.length || lock.current || !auth.ready || (auth.config.enabled && !auth.token)) return;
    if (file.size > 100 * 1024 * 1024) {
      setError('This file exceeds the 100 MB PoC limit.');
      return;
    }
    lock.current = true;
    setBusy(true);
    setError('');
    setReport(null);
    try {
      const nextReport = await analyze(file, auth.token, {mediaTab: tab, tasks, detectors: chosen.map(card => card.id)});
      // The case workspace is the result view; the inline report remains only if no case was recorded.
      if (nextReport.analysis_id) router.push(`/analyses/${nextReport.analysis_id}/`);
      else setReport(nextReport);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Analysis failed. Please try again.';
      if (message === 'SESSION_EXPIRED') {
        auth.expire();
        setError('Your session has expired. Please sign in again.');
      } else setError(message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  // Progress: one flowing lane per running model, meeting at human review, with status above.
  const progress = busy ? <div className="scan-progress" role="status" aria-live="polite">
    {/* With lanes drawn, the counter sits in the node where they meet; the heading stays for screen readers. */}
    {/* The compact head is always present; over a preview too short for the lanes it is the visible status. */}
    <div className={`scan-progress-head${runningModels.length > 0 ? ' scan-progress-compact' : ''}`}>
      <strong>Analyzing file</strong>
      <span className="running-elapsed">{elapsed}s</span>
    </div>
    {runningModels.length > 0 && <ModelConvergence models={runningModels} elapsed={elapsed}/>}
  </div> : null;

  return (
    <>
      <section className="intake-experience">
        <form className="detector-panel" id="detector-panel" onSubmit={submit} aria-busy={busy}>
        <div className="screening-top">
        <div className="report-view-control screening-tabs" role="radiogroup" aria-label="Media type">
          {(Object.keys(TABS) as MediaTab[]).map(key => <label key={key}>
            <input type="radio" name="screening-tab" value={key} checked={tab === key} disabled={busy} onChange={() => switchTab(key)}/>
            <span>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d={MEDIA_ICON[key]}/></svg>
              {TABS[key].label}
            </span>
          </label>)}
        </div>
        {pageControls}
        </div>
        <fieldset className="model-picker" disabled={busy}>
          <legend className="visually-hidden">Models to run</legend>
          <div className="model-picker-grid">
            {cards.map(card => {
              const ready = available(card);
              const on = ready && selected.includes(card.id);
              // The details sit outside the label so opening them never toggles the model.
              return <div key={card.id} className={`model-pick${on ? ' on' : ''}${ready ? '' : ' unavailable'}`}>
                <label className="model-pick-main">
                  <input type="checkbox" checked={on} disabled={!ready} onChange={e => toggleDetector(card.id, e.target.checked)} aria-describedby={`model-pick-${card.id}`}/>
                  <span className="model-pick-head"><b>{cardLabel(card, tab)}</b><span>{modelName(modelInfo, card)}</span>{!ready && <small>Not configured</small>}</span>
                </label>
                <details className="model-pick-more">
                  <summary>More info</summary>
                  <p id={`model-pick-${card.id}`}>{card.purpose}</p>
                  <p className="model-pick-question">Answers: {answers(card.task)}</p>
                </details>
              </div>;
            })}
          </div>
          {!chosen.length && <p className="screening-questions-hint">Select at least one model.</p>}
        </fieldset>
        {/* One fixed-height stage for both the drop zone and the chosen file, so Analyze never moves. */}
        <div className="intake-stage">
        <label
          className={`drop-zone ${drag ? 'dragging' : ''}`}
          hidden={!!file}
          onDragOver={(e) => {
            e.preventDefault();
            setDrag(true);
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDrag(false);
            choose(e.dataTransfer.files[0] ?? null);
          }}
        >
          <input
            ref={input}
            type="file"
            aria-label="Choose media file"
            accept={config.accept}
            disabled={busy}
            onChange={(e) => choose(e.target.files?.[0] ?? null)}
          />
          <span className="upload-icon" aria-hidden="true">↑</span>
          <strong>Choose or drop {KIND_ARTICLE[tab]} file</strong>
          <span>{config.formats}</span>
          <small>Maximum file size: 100 MB</small>
        </label>

        {file && (
          <div className="intake-file">
            <div className="selected-file">
              <div className="file-type">{tab === 'video' ? 'VID' : tab === 'image' ? 'IMG' : 'AUD'}</div>
              <div className="file-copy">
                <strong>{file.name}</strong>
                <span>{file.type || 'Unknown type'} · {formatBytes(file.size)}</span>
              </div>
              <button type="button" className="text-button" disabled={busy} onClick={() => choose(null)}>
                Remove
              </button>
            </div>
            {preview && (
              <div className={`media-preview ${busy ? 'is-scanning' : ''}`}>
                {tab === 'image'
                  ? <img src={preview} alt={`Preview of ${file.name}`}/>
                  : tab === 'video'
                  ? <video src={preview} controls={!busy} preload="metadata" onPlay={holdPreview} />
                  : <audio src={preview} controls preload="metadata" onPlay={holdPreview} />}
                {busy && (tab !== 'audio'
                  ? <div className="trace-scope scan-visual scan-overlay">{!runningModels.length && <ScanCore models={0}/>}{progress}</div>
                  : <div className="audio-scan-stage"><div className="trace-scope scan-visual scan-overlay">{!runningModels.length && <ScanCore models={0}/>}{progress}</div></div>)}
              </div>
            )}
          </div>
        )}
        </div>

        <p className="detector-checks">Public or synthesized media only. Advisory screening requires human review.</p>
        <button
          className="primary-button"
          disabled={!file || !tasks.length || busy || !auth.ready || (auth.config.enabled && !auth.token)}
        >
          {busy ? 'Analyzing…' : 'Analyze file'}
        </button>
        {(error || auth.error) && (
          <p className="form-error" role="alert">{error || auth.error}</p>
        )}
      </form>
      </section>

      {/* Progress is drawn in the preview (over a video, under the audio player); this is the fallback when there is no preview. */}
      {busy && !preview && <section className="loading-panel intake-loading">{progress}</section>}

      {report && (
        <ReportView
          report={report}
          onReset={() => {
            setReport(null);
            choose(null);
            document.getElementById('detector-panel')?.scrollIntoView({behavior: 'smooth'});
          }}
        />
      )}
    </>
  );
}
