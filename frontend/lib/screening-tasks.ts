import type {MediaTab, ScreeningTask} from './api';

/** Investigator-facing questions. Mirrors backend deeptrace/screening.py. */
export const TASK_QUESTION: Record<ScreeningTask, string> = {
  audio_spoof: 'Is the voice synthetic or cloned?',
  face_manipulation: "Was a real person's face swapped or edited?",
  synthetic_video: 'Is the scene synthetic?',
};

export const TASK_SUBJECT: Record<ScreeningTask, string> = {
  audio_spoof: 'Synthetic or cloned voice',
  face_manipulation: 'Face swap or face edit',
  synthetic_video: 'Synthetic scene',
};

export const TASK_ORDER: ScreeningTask[] = ['face_manipulation', 'synthetic_video', 'audio_spoof'];

export interface TabConfig {
  label: string;
  accept: string;
  formats: string;
  questions: {task: ScreeningTask; label: string}[];
}

export const TABS: Record<MediaTab, TabConfig> = {
  audio: {
    label: 'Audio',
    accept: '.mp3,.wav,.m4a,audio/mpeg,audio/wav,audio/mp4,audio/x-m4a',
    formats: 'MP3, WAV, M4A',
    questions: [{task: 'audio_spoof', label: TASK_QUESTION.audio_spoof}],
  },
  video: {
    label: 'Video',
    accept: '.mp4,.mov,.avi,video/mp4,video/quicktime,video/x-msvideo',
    formats: 'MP4, MOV, AVI',
    questions: [
      {task: 'face_manipulation', label: TASK_QUESTION.face_manipulation},
      {task: 'synthetic_video', label: TASK_QUESTION.synthetic_video},
      {task: 'audio_spoof', label: 'Also check the voice in this video'},
    ],
  },
  image: {
    label: 'Image',
    accept: '.jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp',
    formats: 'JPG, PNG, WEBP',
    questions: [
      {task: 'face_manipulation', label: TASK_QUESTION.face_manipulation},
      {task: 'synthetic_video', label: 'Is the image synthetic?'},
    ],
  },
};

const VIDEO_EXTENSIONS = /\.(mp4|mov|avi)$/i;
const AUDIO_EXTENSIONS = /\.(mp3|wav|m4a)$/i;
const IMAGE_EXTENSIONS = /\.(jpe?g|png|webp)$/i;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

/** Media kind of a chosen file, from its MIME type or, when the browser gives none, its extension. */
export function fileKind(file: File): MediaTab | null {
  if (file.type.startsWith('video/')) return 'video';
  if (file.type.startsWith('audio/')) return 'audio';
  // Only the still formats the backend accepts; a GIF or HEIC is "unsupported", not an image to route.
  if (IMAGE_TYPES.has(file.type)) return 'image';
  if (file.type.startsWith('image/')) return null;
  if (VIDEO_EXTENSIONS.test(file.name)) return 'video';
  if (AUDIO_EXTENSIONS.test(file.name)) return 'audio';
  if (IMAGE_EXTENSIONS.test(file.name)) return 'image';
  return null;
}

/** Individually selectable models. Mirrors DETECTOR_TASKS in backend deeptrace/screening.py. */
export type DetectorId = 'face' | 'micro_expression' | 'scene' | 'gan_artifacts' | 'speech' | 'vocoder_artifacts';

export interface DetectorCard {
  id: DetectorId;
  /** Label of the matching entry in the backend model information (`analysisMethods`). */
  method: string;
  task: ScreeningTask;
  /** Shown when the backend does not report the model identifier. */
  fallbackName: string;
  /** Short label shown on the card: the same name the analysis page uses for this detector. */
  label: string;
  /** Label on the Image tab, where the analysis page names the check after a still image. */
  imageLabel?: string;
  /** Longer description, shown under More info. */
  purpose: string;
  tabs: MediaTab[];
  /** Selected by default on these tabs (matches the previous question defaults). */
  defaultOn: MediaTab[];
}

export const DETECTOR_CARDS: DetectorCard[] = [
  {id: 'face', method: 'Face manipulation', task: 'face_manipulation', fallbackName: 'EfficientNet-B4', label: 'Face manipulation',
    purpose: 'Deepfake detection: face swaps and face edits in aligned face crops.', tabs: ['video', 'image'], defaultOn: ['video', 'image']},
  {id: 'micro_expression', method: 'Micro-expression intervals', task: 'face_manipulation', fallbackName: 'SOFTNet', label: 'Micro-expression intervals',
    purpose: 'Marks brief facial movements for review. Needs 30 fps or more; not a manipulation verdict.', tabs: ['video'], defaultOn: ['video']},
  {id: 'scene', method: 'Synthetic video', task: 'synthetic_video', fallbackName: 'Community Forensics', label: 'Synthetic video', imageLabel: 'Synthetic image',
    purpose: 'Synthetic imagery: whole frames produced by image or video generators.', tabs: ['video', 'image'], defaultOn: ['video', 'image']},
  {id: 'gan_artifacts', method: 'GAN artifacts (video)', task: 'synthetic_video', fallbackName: 'CNNDetection', label: 'GAN artifacts (video)', imageLabel: 'GAN artifacts (image)',
    purpose: 'GAN up-sampling traces across whole frames.', tabs: ['video', 'image'], defaultOn: ['video', 'image']},
  {id: 'speech', method: 'Synthetic audio', task: 'audio_spoof', fallbackName: 'AASIST', label: 'Synthetic audio',
    purpose: 'Synthetic or cloned speech (anti-spoofing). Best on short speech clips.', tabs: ['audio', 'video'], defaultOn: ['audio', 'video']},
  {id: 'vocoder_artifacts', method: 'Vocoder artifacts (audio)', task: 'audio_spoof', fallbackName: 'LFCC-LCNN', label: 'Vocoder artifacts (audio)',
    purpose: 'Vocoder traces left by speech synthesis or voice conversion.', tabs: ['audio', 'video'], defaultOn: ['audio', 'video']},
];

/** Card label for a media tab (or analysed media kind): matches detectorTask() on the analysis page. */
export const cardLabel = (card: DetectorCard, tab?: string | null) => tab === 'image' ? card.imageLabel ?? card.label : card.label;

export const cardsForTab = (tab: MediaTab) => DETECTOR_CARDS.filter(card => card.tabs.includes(tab));
export const defaultDetectors = (tab: MediaTab) => cardsForTab(tab).filter(card => card.defaultOn.includes(tab)).map(card => card.id);
/** Screening questions implied by a model selection, in canonical order. */
export const tasksForDetectors = (ids: DetectorId[]) =>
  TASK_ORDER.filter(task => DETECTOR_CARDS.some(card => ids.includes(card.id) && card.task === task));
