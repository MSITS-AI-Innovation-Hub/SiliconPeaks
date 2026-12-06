import type {getModelInfo} from '../lib/workflow';
import {Terms} from './terms';

export type ModelInformationData = Awaited<ReturnType<typeof getModelInfo>>;
export type AnalysisMethod = {task: string; model: string; configured?: boolean};

// Methods that need video frames. Everything else (synthetic audio, vocoder artifacts) runs on audio,
// including the audio track extracted from a video.
const VIDEO_ONLY = new Set(['Face manipulation', 'Synthetic video', 'GAN artifacts (video)', 'Micro-expression intervals']);

export function analysisMethods(data: ModelInformationData): AnalysisMethod[] {
  return [
    {task: 'Face manipulation', model: data.video_model, configured: data.video_configured},
    {task: 'Synthetic video', model: data.scene_model ?? 'community_forensics', configured: data.scene_configured},
    {task: 'Synthetic audio', model: data.audio_model, configured: data.audio_configured},
    ...(data.supplementary_methods ?? []),
  ];
}

/** Configured methods the backend will run for a file of this media kind. */
export function methodsForMedia(data: ModelInformationData, kind: 'audio' | 'video'): AnalysisMethod[] {
  return analysisMethods(data).filter(method => method.configured && (kind === 'video' || !VIDEO_ONLY.has(method.task)));
}

export function ModelInformation({data, controls}: {data: ModelInformationData; controls?: React.ReactNode}) {
  const detectors = analysisMethods(data);

  return <div className="model-page">
    {/* Only the mobile Menu button: the theme and assistant toggles are hidden on this page. */}
    {controls && <div className="page-menu-only">{controls}</div>}
    {/* The detector table stays; its "Analysis methods" heading was removed on request. */}
    <section className="model-panel" aria-label="Analysis methods">
      <div className="model-detector-columns" aria-hidden="true"><span>Screening task</span><span>Model identifier</span><span>Configuration</span></div>
      <ul className="model-detector-list">
        {detectors.map(detector => <li key={detector.task}>
          <h3>{detector.task}</h3>
          <code>{detector.model}</code>
          <span className={`model-configuration${detector.configured ? ' configured' : ''}`}>
            {detector.configured == null ? 'Not reported' : detector.configured ? 'Configured' : 'Not configured'}
          </span>
        </li>)}
      </ul>
    </section>
    <section className="model-panel" aria-labelledby="model-preprocessing-title">
      <header className="model-panel-heading"><h2 id="model-preprocessing-title">Media preprocessing</h2></header>
      <dl className="model-facts">
        <div><dt>Video</dt><dd>{data.preprocessing.video}</dd></div>
        <div><dt>Audio</dt><dd>{data.preprocessing.audio}</dd></div>
      </dl>
    </section>
    <aside className="model-guidance" aria-label="Model limitations and terminology">
      <Terms/>
    </aside>
  </div>;
}
