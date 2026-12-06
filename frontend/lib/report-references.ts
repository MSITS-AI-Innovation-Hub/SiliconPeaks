/**
 * Numbered references for the report (section 15) and the [n] citations that point to them.
 *
 * Standards: SWGDE asks that any reference to its documents give the version number (or date) and say whether the
 * document is a draft; each entry below does. The same standards list is recorded in the backend report JSON
 * (backend/deeptrace/reporting.py REFERENCES); keep the two in step.
 *
 * Models: the paper that describes each detector, matched on the recorded model name. A detector with no match is
 * listed in section 6 without a citation rather than with a guessed one.
 */
import type {Report} from './api';

export interface Reference {
  id: string;
  text: string;
  url?: string;
}

const STANDARDS: Reference[] = [
  {id: 'swgde-18-q-002', text: 'SWGDE 18-Q-002-1.0, Requirements for Report Writing in Digital and Multimedia Forensics. Version 1.0, 20 November 2018. Approved.',
    url: 'https://www.swgde.org/documents/published-complete-listing/18-q-002-swgde-requirements-for-report-writing-in-digital-and-multimedia-forensics/'},
  {id: 'swgde-18-v-001', text: 'SWGDE 18-V-001-2.0, Best Practices for Digital Forensic Video Analysis. Version 2.0, 10 December 2025. Approved.',
    url: 'https://www.swgde.org/documents/published-complete-listing/18-v-001-2-0/'},
  {id: 'swgde-23-v-001', text: 'SWGDE 23-V-001-1.2, Best Practices for Digital Video Authentication. Version 1.2, 7 March 2024. Approved 6 November 2024.',
    url: 'https://www.swgde.org/documents/published-complete-listing/23-v-001-best-practices-for-digital-video-authentication/'},
];
const AUDIO_STANDARD: Reference = {id: 'swgde-15-a-001', text: 'SWGDE 15-A-001-1.3, Best Practices for Digital Audio Authentication. Version 1.3, 20 September 2018. Approved.',
  url: 'https://www.swgde.org/documents/published-complete-listing/15-a-001-swgde-best-practices-for-digital-audio-authentication/'};
const C2PA: Reference = {id: 'c2pa', text: 'Coalition for Content Provenance and Authenticity (C2PA). C2PA Technical Specification. Edition as implemented by the c2pa library version recorded in section 5.',
  url: 'https://c2pa.org/specifications/'};

/** Model papers, matched on the recorded model name. */
const MODEL_PAPERS: {match: RegExp; refs: Reference[]}[] = [
  {match: /deepfakebench|efficientnet/i, refs: [
    {id: 'deepfakebench', text: 'Z. Yan, Y. Zhang, X. Yuan, S. Lyu, B. Wu. DeepfakeBench: A Comprehensive Benchmark of Deepfake Detection. NeurIPS 2023, Datasets and Benchmarks Track.'},
    {id: 'efficientnet', text: 'M. Tan, Q. V. Le. EfficientNet: Rethinking Model Scaling for Convolutional Neural Networks. ICML 2019.'},
  ]},
  {match: /xception/i, refs: [
    {id: 'xception', text: 'F. Chollet. Xception: Deep Learning with Depthwise Separable Convolutions. CVPR 2017.'},
    {id: 'faceforensics', text: 'A. Rössler, D. Cozzolino, L. Verdoliva, C. Riess, J. Thies, M. Nießner. FaceForensics++: Learning to Detect Manipulated Facial Images. ICCV 2019.'},
  ]},
  {match: /community forensics|commfor/i, refs: [
    {id: 'community-forensics', text: 'J. Park, A. Owens. Community Forensics: Using Thousands of Generators to Train Fake Image Detectors. CVPR 2025.'},
  ]},
  {match: /cnndetection/i, refs: [
    {id: 'cnndetection', text: 'S.-Y. Wang, O. Wang, R. Zhang, A. Owens, A. A. Efros. CNN-generated images are surprisingly easy to spot... for now. CVPR 2020.'},
  ]},
  {match: /aasist/i, refs: [
    {id: 'aasist', text: 'J. Jung, H.-S. Heo, H. Tak, H. Shim, J. S. Chung, B.-J. Lee, H.-J. Yu, N. Evans. AASIST: Audio Anti-Spoofing using Integrated Spectro-Temporal Graph Attention Networks. ICASSP 2022.'},
  ]},
  {match: /lfcc-lcnn|lfcc_lcnn/i, refs: [
    {id: 'lfcc-lcnn', text: 'X. Wang, J. Yamagishi. A Comparative Study on Recent Neural Spoofing Countermeasures for Synthetic Speech Detection. Interspeech 2021.'},
  ]},
];

export interface ReferenceList {
  list: Reference[];
  /** "[n]" for one reference id; "" when it is not in the list. */
  cite: (id: string) => string;
  /** "[n, m]" for the papers describing a model; "" when none matched. */
  citeModel: (modelName: string) => string;
}

export function buildReferences(report: Report): ReferenceList {
  const list: Reference[] = [...STANDARDS];
  if (report.media.media_kind === 'audio' || report.components.some(component => component.component === 'audio')) list.push(AUDIO_STANDARD);
  if ((report.forensics ?? []).some(check => check.check_id === 'provenance')) list.push(C2PA);
  for (const component of report.components) {
    const name = component.detector_name ?? component.model_name;
    for (const paper of MODEL_PAPERS.filter(item => item.match.test(name) || item.match.test(component.model_name))) {
      for (const ref of paper.refs) if (!list.some(item => item.id === ref.id)) list.push(ref);
    }
  }
  const index = (id: string) => list.findIndex(item => item.id === id) + 1;
  const cite = (id: string) => index(id) ? `[${index(id)}]` : '';
  const citeModel = (modelName: string) => {
    const numbers = MODEL_PAPERS.filter(item => item.match.test(modelName)).flatMap(item => item.refs.map(ref => index(ref.id))).filter(Boolean);
    return numbers.length ? `[${[...new Set(numbers)].join(', ')}]` : '';
  };
  return {list, cite, citeModel};
}
