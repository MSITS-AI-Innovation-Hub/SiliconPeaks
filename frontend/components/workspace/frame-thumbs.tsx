'use client';

import {useEffect, useState} from 'react';
import {clock} from '../../lib/workflow';

const THUMB_WIDTH = 192;
const cache = new Map<string, string>();
export const timeKey = (time: number) => time.toFixed(2);

/**
 * Grabs still frames from the case's own media blob in the browser (nothing leaves the page).
 * One hidden video element seeks through every requested time in turn; results are cached per URL.
 */
export function useFrameThumbs(url: string | undefined, times: number[], enabled: boolean): Record<string, string> {
  const wanted = [...new Set(times.filter(Number.isFinite).map(timeKey))].sort();
  const signature = wanted.join(',');
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!url || !enabled || !wanted.length || typeof document === 'undefined') return;
    let cancelled = false;
    const publish = () => {
      if (cancelled) return;
      const next: Record<string, string> = {};
      for (const key of wanted) { const image = cache.get(`${url}|${key}`); if (image) next[key] = image; }
      setThumbs(next);
    };
    publish();
    const queue = wanted.filter(key => !cache.has(`${url}|${key}`));
    if (!queue.length) return () => { cancelled = true; };
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'auto';
    let index = 0;
    const seekNext = () => {
      if (cancelled || index >= queue.length) return;
      video.currentTime = Math.max(0, Math.min(Number(queue[index]), (video.duration || Infinity) - 0.05));
    };
    const onSeeked = () => {
      if (cancelled) return;
      const key = queue[index];
      if (video.videoWidth && video.videoHeight) {
        const canvas = document.createElement('canvas');
        canvas.width = THUMB_WIDTH;
        canvas.height = Math.max(1, Math.round(video.videoHeight * (THUMB_WIDTH / video.videoWidth)));
        const context = canvas.getContext('2d');
        if (context) {
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          try { cache.set(`${url}|${key}`, canvas.toDataURL('image/jpeg', 0.7)); } catch { /* unreadable frame */ }
        }
      }
      index += 1;
      publish();
      seekNext();
    };
    video.addEventListener('loadeddata', seekNext, {once: true});
    video.addEventListener('seeked', onSeeked);
    video.src = url;
    return () => {
      cancelled = true;
      video.removeEventListener('seeked', onSeeked);
      video.removeAttribute('src');
    };
    // `signature` captures the requested times.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, enabled, signature]);
  return thumbs;
}

export type FrameItem = {
  key: string;
  time: number;
  /** Detector screening score, or a forensic measurement such as "+16.7 dB". */
  value: string;
  tone?: 'flag' | 'lead' | 'plain';
  label: string;
  current?: boolean;
  onOpen: () => void;
};

/**
 * A row of highlighted moments: thumbnail (video only), time and the value that marked it.
 * `still`: the media is one image, so a card has no time to show.
 */
export function FrameStrip({items, thumbs, video, still = false, more = 0, ariaLabel}: {
  items: FrameItem[]; thumbs: Record<string, string>; video: boolean; still?: boolean; more?: number; ariaLabel: string;
}) {
  if (!items.length) return null;
  return <ol className="frame-strip" aria-label={ariaLabel}>
    {items.map(item => {
      const image = video ? thumbs[timeKey(item.time)] : undefined;
      return <li key={item.key}>
        <button type="button" className={`frame-card ${item.tone ?? 'plain'}${item.current ? ' current' : ''}`} onClick={item.onOpen} aria-pressed={item.current} aria-label={item.label}>
          {video && <span className="frame-thumb">{image ? <img src={image} alt=""/> : <i aria-hidden="true"/>}</span>}
          <span className="frame-meta"><b>{item.value}</b>{!still && <small>{clock(item.time)}</small>}</span>
        </button>
      </li>;
    })}
    {more > 0 && <li className="frame-more">+{more} more</li>}
  </ol>;
}
