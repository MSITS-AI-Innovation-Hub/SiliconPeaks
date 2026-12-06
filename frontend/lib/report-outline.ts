/**
 * One numbered outline for the report, used by the Create report page and the PDF so both read the same.
 *
 * Layout: a forensic video examination report (administrative information, requested examination, evidence,
 * integrity, media interrogation, methodology, observations, limitations, disposition, signatures), which covers
 * the minimum report contents of SWGDE 18-Q-002-1.0 §5 (general information, request, submitted items, results
 * and supporting data, opinions and their basis, disposition, report authorization) and the report contents named
 * in SWGDE 18-V-001-2.0 §4.4.2 (requestor, items of evidence, case number(s), results, opinions). Opinion
 * wording follows SWGDE 23-V-001-1.2 §8. Full citations: lib/report-references.ts.
 *
 * Section keys are the case-report sections (backend workflow/service.py SECTIONS); numbers and titles are
 * presentation only, so reports created under the earlier outline keep their text.
 */
export interface OutlineEntry {
  number: string;
  title: string;
  /** Case-report section key whose text belongs under this heading; absent for fact-only sections. */
  key?: string;
  /** What the section must contain, shown as the section's guidance line on the Create report page. */
  purpose?: string;
  level: 1 | 2;
}

export const REPORT_OUTLINE: OutlineEntry[] = [
  {number: '1', title: 'Administrative information', level: 1, purpose: 'Case identifier, dates, submitter and examiner (SWGDE 18-Q-002 §5.1).'},
  {number: '2', title: 'Requested examination', key: 'analysis_information', level: 1, purpose: 'The questions asked and the authority for the request (SWGDE 18-Q-002 §5.2).'},
  {number: '3', title: 'Evidence submitted', key: 'media_information', level: 1, purpose: 'Each item received, uniquely identified (SWGDE 18-Q-002 §5.3).'},
  {number: '4', title: 'Evidence integrity and technical preparation', level: 1, purpose: 'Hash at receipt and working-copy handling (SWGDE 18-V-001 §4.2.4).'},
  {number: '5', title: 'Media interrogation and technical metadata', level: 1, purpose: 'Measured file facts. No score, and not combined with detector results.'},
  {number: '6', title: 'Examination and processing methodology', key: 'models_used', level: 1, purpose: 'Tools, versions and the decision rule each applies, so the work can be repeated (SWGDE 18-V-001 §4.3.3).'},
  {number: '7', title: 'Observations and findings', level: 1},
  {number: '7.1', title: 'Detector results', key: 'automated_screening_results', level: 2, purpose: 'Each detector separately: model score, threshold, whether its rule was met.'},
  {number: '7.2', title: 'Video findings', key: 'video_findings', level: 2},
  {number: '7.3', title: 'Audio findings', key: 'audio_findings', level: 2},
  {number: '8', title: 'Opinions and conclusions', key: 'investigator_assessment', level: 1,
    purpose: 'Your opinion and its basis (SWGDE 18-Q-002 §5.5): consistent with an original, inconsistent with an original, or inconclusive; explain observations that run against it; avoid absolute language (SWGDE 23-V-001 §8).'},
  {number: '9', title: 'Items requiring additional review', key: 'items_requiring_additional_review', level: 1},
  {number: '10', title: 'Limitations', key: 'limitations', level: 1, purpose: 'Limits of the methods and of the material screened (SWGDE 23-V-001 §8).'},
  {number: '11', title: 'Disposition of evidence and deliverables', level: 1, purpose: 'What happened to the received file and what was delivered (SWGDE 18-Q-002 §5.6).'},
  {number: '12', title: 'Additional notes', key: 'reviewer_notes', level: 1},
  {number: '13', title: 'Signatures and quality assurance review', level: 1, purpose: 'Report authorization (SWGDE 18-Q-002 §5.7) and independent review (SWGDE 23-V-001 §8).'},
  {number: '14', title: 'Acronyms and abbreviations', level: 1},
  {number: '15', title: 'References', level: 1},
];

export const outlineFor = (key: string) => REPORT_OUTLINE.find(entry => entry.key === key)!;
export const numbered = (entry: OutlineEntry) => `${entry.number}. ${entry.title}`;
