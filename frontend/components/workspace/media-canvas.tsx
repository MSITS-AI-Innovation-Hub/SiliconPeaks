import {useEffect, useRef, useState, type ReactNode, type RefObject} from 'react';
import {BookmarkRail} from './bookmark-rail';
import type {FrameBookmark} from './frame-bookmarks';

const MAX_ZOOM = 8;

/**
 * The media element is always rendered at the same place in the tree so playback survives switching
 * between the officer summary and the technical workbench. In the workbench the video fills the stage,
 * native controls give way to the timeline transport, and the frame can be zoomed and panned.
 * A still image has no timeline: it is shown alone (zoomable in the workbench), without seek or bookmarks.
 */
export function MediaCanvas({
  technical = false,
  mediaKind,
  mediaUrl,
  mediaRef,
  currentTime,
  onTime,
  onSeek,
  onPlaying,
  bookmarks,
  onBookmark,
  onOpenBookmark,
  onRemoveBookmark,
  bookmarkMessage,
  bookmarking,
  fullscreen = false,
  onFullscreen,
  stageBadge,
  stageOverlay,
  frameOverlay,
}: {
  technical?: boolean;
  mediaKind: string;
  mediaUrl: string;
  mediaRef: RefObject<(HTMLVideoElement & HTMLAudioElement) | null>;
  currentTime: number;
  onTime: (time: number) => void;
  onSeek: (time: number) => void;
  onPlaying?: (playing: boolean) => void;
  bookmarks: FrameBookmark[];
  onBookmark: () => void;
  onOpenBookmark: (time: number) => void;
  onRemoveBookmark: (id: string) => void;
  bookmarkMessage: string;
  bookmarking: boolean;
  fullscreen?: boolean;
  onFullscreen?: () => void;
  /** Workbench: what the selected model says about this moment, pinned to the stage corner. */
  stageBadge?: ReactNode;
  /** Workbench: covers the whole viewport, e.g. while a score is being explained. */
  stageOverlay?: ReactNode;
  /** Workbench: drawn over the visible frame itself, following zoom and pan. */
  frameOverlay?: ReactNode;
}) {
  const [view, setView] = useState({zoom: 1, x: 0, y: 0});
  const drag = useRef<{x: number; y: number; startX: number; startY: number} | null>(null);
  const still = mediaKind === 'image';
  const zoomable = technical && (mediaKind === 'video' || still);
  const frameBox = useContentBox(mediaRef, technical && mediaKind === 'video' && !!frameOverlay);
  useEffect(() => { if (!zoomable) setView({zoom: 1, x: 0, y: 0}); }, [zoomable]);

  function zoomTo(next: number, originX = 0, originY = 0) {
    setView(current => {
      const zoom = Math.min(MAX_ZOOM, Math.max(1, next));
      if (zoom === 1) return {zoom: 1, x: 0, y: 0};
      // Keep the point under the cursor fixed while zooming.
      const scale = zoom / current.zoom;
      return {zoom, x: originX - (originX - current.x) * scale, y: originY - (originY - current.y) * scale};
    });
  }

  const handlers = zoomable ? {
    onWheel: (event: React.WheelEvent<HTMLDivElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      zoomTo(view.zoom * (event.deltaY < 0 ? 1.15 : 1 / 1.15), event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
    },
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
      if (view.zoom === 1) return;
      drag.current = {x: view.x, y: view.y, startX: event.clientX, startY: event.clientY};
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
      const start = drag.current;
      if (!start) return;
      setView(current => ({...current, x: start.x + event.clientX - start.startX, y: start.y + event.clientY - start.startY}));
    },
    onPointerUp: () => { drag.current = null; },
    onDoubleClick: () => setView({zoom: 1, x: 0, y: 0}),
  } : {};
  const mediaEvents = {
    onTimeUpdate: (event: React.SyntheticEvent<HTMLMediaElement>) => onTime(event.currentTarget.currentTime),
    onPlay: () => onPlaying?.(true),
    onPause: () => onPlaying?.(false),
  };

  return <section className={`media-stage${technical ? ' media-stage-workbench' : ''}`} aria-label="Media viewer" data-tour="media">
    <div className={`media-viewport${view.zoom > 1 ? ' zoomed' : ''}`} {...handlers}>
      {still
        ? <img src={mediaUrl} alt="Screened image" draggable={false} style={zoomable ? {transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`} : undefined}/>
        : mediaKind === 'video'
        ? <video ref={mediaRef} src={mediaUrl} controls={!technical} tabIndex={technical ? -1 : undefined} style={zoomable ? {transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`} : undefined} {...mediaEvents}/>
        : <audio ref={mediaRef} src={mediaUrl} controls={!technical} {...mediaEvents}/>}
      {frameOverlay && frameBox && <div className="stage-layer" style={{transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`}}>
        <div className="stage-frame" style={frameBox}>{frameOverlay}</div>
      </div>}
      {technical && stageBadge && <div className="stage-badge">{stageBadge}</div>}
      {stageOverlay}
      {zoomable && <div className="viewport-zoom" role="group" aria-label="Zoom">
        <button type="button" onClick={() => zoomTo(view.zoom / 1.5)} disabled={view.zoom === 1} aria-label="Zoom out">−</button>
        <span aria-live="polite">{Math.round(view.zoom * 100)}%</span>
        <button type="button" onClick={() => zoomTo(view.zoom * 1.5)} disabled={view.zoom >= MAX_ZOOM} aria-label="Zoom in">+</button>
        {onFullscreen && <button type="button" className="viewport-fullscreen" onClick={onFullscreen} aria-pressed={fullscreen} title="F">{fullscreen ? 'Exit full screen' : 'Full screen'}</button>}
      </div>}
    </div>
    {mediaKind === 'audio' && <Waveform url={mediaUrl}/>}
    {!technical && !still && <>
      <div className="media-tools">
        {mediaKind === 'video' && <div className="media-frame-actions" role="group" aria-label="Frame navigation">
          <button type="button" className="secondary-button media-frame-step" onClick={() => onSeek(currentTime - 1 / 30)} aria-label="Previous frame" title="Previous frame">&lt;</button>
          <button type="button" className="secondary-button media-frame-step" onClick={() => onSeek(currentTime + 1 / 30)} aria-label="Next frame" title="Next frame">&gt;</button>
        </div>}
        <button type="button" className="secondary-button media-bookmark" onClick={onBookmark} disabled={bookmarking}><BookmarkIcon/>{bookmarking ? 'Saving frame…' : 'Bookmark frame'}</button>
      </div>
      {bookmarkMessage && <p className="bookmark-status" aria-live="polite">{bookmarkMessage}</p>}
      <BookmarkRail bookmarks={bookmarks} onOpen={onOpenBookmark} onRemove={onRemoveBookmark}/>
    </>}
  </section>;
}

/** Where an object-fit: contain video actually draws its picture inside the element, in CSS pixels. */
function useContentBox(ref: RefObject<HTMLVideoElement | null>, enabled: boolean) {
  const [box, setBox] = useState<{left: number; top: number; width: number; height: number} | null>(null);
  useEffect(() => {
    const node = ref.current;
    if (!enabled || !node) { setBox(null); return; }
    const measure = () => {
      const width = node.clientWidth, height = node.clientHeight;
      const intrinsicW = node.videoWidth, intrinsicH = node.videoHeight;
      if (!width || !height || !intrinsicW || !intrinsicH) { setBox(null); return; }
      const scale = Math.min(width / intrinsicW, height / intrinsicH);
      const drawnW = intrinsicW * scale, drawnH = intrinsicH * scale;
      setBox({left: node.offsetLeft + (width - drawnW) / 2, top: node.offsetTop + (height - drawnH) / 2, width: drawnW, height: drawnH});
    };
    measure();
    node.addEventListener('loadedmetadata', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(node);
    return () => { node.removeEventListener('loadedmetadata', measure); observer?.disconnect(); };
  }, [ref, enabled]);
  return box;
}

function BookmarkIcon() {
  return <svg className="bookmark-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.5h12a1 1 0 0 1 1 1v16l-7-4.5-7 4.5v-16a1 1 0 0 1 1-1Z"/></svg>;
}

function Waveform({url}: {url: string}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let cancelled = false;
    const Ctx = window.AudioContext;
    if (!Ctx || !canvas.current) return;
    const context = new Ctx();
    let channel: Float32Array | null = null;
    function draw() {
      const node = canvas.current;
      if (cancelled || !node || !channel) return;
      const rect = node.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width || 640));
      const height = Math.max(1, Math.round(rect.height || 72));
      const ratio = window.devicePixelRatio || 1;
      node.width = Math.round(width * ratio);
      node.height = Math.round(height * ratio);
      const ctx = node.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent-deep').trim() || '#3d4fd6';
      const step = Math.ceil(channel.length / width);
      for (let x = 0; x < width; x += 1) {
        let peak = 0;
        for (let i = 0; i < step; i += 1) peak = Math.max(peak, Math.abs(channel[x * step + i] || 0));
        const barHeight = peak * height;
        ctx.fillRect(x, (height - barHeight) / 2, 1, barHeight);
      }
    }
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(draw);
    resize?.observe(canvas.current);
    const theme = new MutationObserver(draw);
    theme.observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']});
    window.addEventListener('resize', draw);
    fetch(url).then(response => response.arrayBuffer()).then(buffer => context.decodeAudioData(buffer)).then(audio => {
      if (cancelled || !canvas.current) return;
      channel = audio.getChannelData(0);
      draw();
    }).catch(() => undefined);
    return () => { cancelled = true; resize?.disconnect(); theme.disconnect(); window.removeEventListener('resize', draw); void context.close(); };
  }, [url]);
  return <canvas ref={canvas} className="waveform" width={640} height={72} aria-label="Waveform"/>;
}
