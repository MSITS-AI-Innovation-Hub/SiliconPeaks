export type TourId = 'detector' | 'case' | 'review';

export type TourStep = {
  anchor: string;
  action: string;
  meaning: string;
};

export const EMPTY_FINDINGS = 'This file was screened. No sample reached a decision threshold. That does not establish authenticity.';
export const EMPTY_QUEUE = 'Start a scan to open your first case. It stays here until you create its report.';

export const TOURS: Record<TourId, TourStep[]> = {
  detector: [
    {
      anchor: 'drop',
      action: 'Drop a file to start.',
      meaning: 'Select or drag audio or video. A person still reviews the result.',
    },
    {
      anchor: 'checks',
      action: 'Three checks run, and none of them decide the case.',
      meaning: 'Face manipulation, synthetic video, and synthetic audio are separate scores.',
    },
    {
      anchor: 'open-case',
      action: 'When screening finishes, open the case.',
      meaning: 'Review the recording and findings in the workspace, then prepare your report.',
    },
  ],
  case: [
    {
      anchor: 'media',
      action: 'Play the recording and use the timeline.',
      meaning: 'Findings are marks on the recording, not a conclusion.',
    },
    {
      anchor: 'review-report',
      action: 'Choose Create report when the write-up is next.',
      meaning: 'The draft stays read-only here. Your words go on the next page.',
    },
  ],
  review: [
    {
      anchor: 'review-evidence',
      action: 'The left side is the recording and findings.',
      meaning: 'Use it while you write. A quiet screen does not mean the file is authentic.',
    },
    {
      anchor: 'review-submit',
      action: 'The right side is your words. The draft stays.',
      meaning: 'Create report publishes it to Reports and enables its PDF. Recreate report reopens it for edits.',
    },
  ],
};

const STORAGE = 'deeptrace.tour.seen';

export function tourSeenKey(userKey: string, tourId: TourId) {
  return `${STORAGE}.${userKey}.${tourId}`;
}

export function isTourSeen(userKey: string, tourId: TourId) {
  try {
    return localStorage.getItem(tourSeenKey(userKey, tourId)) === 'seen';
  } catch {
    return false;
  }
}

export function markTourSeen(userKey: string, tourId: TourId) {
  localStorage.setItem(tourSeenKey(userKey, tourId), 'seen');
}

export function clearTourSeen(userKey: string, tourId: TourId) {
  localStorage.removeItem(tourSeenKey(userKey, tourId));
}

export function userKeyFromToken(token: string | null) {
  if (!token) return 'local';
  try {
    const encoded = token.split('.')[1];
    if (!encoded) return 'local';
    const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='))) as {sub?: unknown; username?: unknown};
    const sub = payload.sub ?? payload.username;
    return typeof sub === 'string' && sub ? sub : 'local';
  } catch {
    return 'local';
  }
}

export function guideForSurface(role: string | null, surface: 'detector' | 'case' | 'review', status?: string) {
  if (surface === 'detector') return {tourId: 'detector' as const, autoStart: false};
  if (surface === 'case') return {tourId: 'case' as const, autoStart: false};
  return {tourId: 'review' as const, autoStart: false};
}
