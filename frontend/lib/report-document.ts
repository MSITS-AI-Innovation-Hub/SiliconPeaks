/**
 * The created report as a list of sections and blocks. The Create report page renders this structure. The PDF uses a shorter screening record with supporting
 * data available in the workspace.
 *
 * Facts and numbers come from the screening record. Investigator text comes from the case report: sections 8, 9
 * and 12 print their text; the other keyed sections print only text the investigator wrote, under the recorded
 * facts. Outline: lib/report-outline.ts. References and [n] citations: lib/report-references.ts.
 */
import {calibrationBasis, decisionRuleNote, decisionRuleTag, formatBytes, formatCalibrated, formatEvidence, formatThresholdSource, type ComponentResult, type Report} from './api';
import {assessment, coverageDescription, flagged, flaggedFirst, label, formatScreeningNote, observation, REPORT_STATUS_LABELS, REPORT_AUTHORIZATION, receivedCopyDisposition, samplesAtOrAbove, score, SIGN_OFF, SIGNATURE_LINE, time} from './report-presentation';
import {REPORT_OUTLINE, numbered, type OutlineEntry} from './report-outline';
import {buildReferences} from './report-references';
import {TASK_QUESTION, TASK_SUBJECT} from './screening-tasks';
import type {CaseReport} from './workflow';

export type Cell = {text: string; bold?: boolean; mono?: boolean; muted?: boolean; /** Media time the cell points to. */ seek?: number};
export type Field = {label: string; value: string; mono?: boolean};

export type Block =
  | {kind: 'fields'; items: Field[]}
  /** Short facts in a three-column grid. */
  | {kind: 'facts'; items: [string, string][]}
  | {kind: 'table'; headers: string[]; rows: Cell[][]; widths: number[]; padding?: number}
  | {kind: 'text'; text: string; tone?: 'muted' | 'strong'; size?: number; keep?: number}
  | {kind: 'bullets'; items: string[]}
  | {kind: 'subheading'; text: string}
  /** Sign-off lines: name and date are blank when not yet signed. */
  /** Numbered reference list; the text cites entries as [n]. */
  | {kind: 'references'; items: {number: number; text: string; url?: string}[]}
  /**
   * Investigator text for a case-report section. `notes`: printed only when the investigator wrote it, labelled
   * "Investigator text". `written`: the section's text, or `empty` when there is none.
   */
  | {kind: 'slot'; key: string; mode: 'notes' | 'written'; empty?: string}
  /** A one-line administrative fact the investigator records; prints `label: text`, or "Not recorded". */
  | {kind: 'slot'; key: string; mode: 'field'; label: string; empty?: string};

export interface DocSection {
  id: string;
  title: string;
  /** `appendix`: an appendix title; `major` / `minor`: section headings. */
  level: 'appendix' | 'major' | 'minor';
  outline?: OutlineEntry;
  blocks: Block[];
  /** Keep this much room on the page before the heading, and add space above it (PDF only). */
  gap?: {keep: number; space: number};
}

export interface ReportDocumentModel {
  cover: {brand: string; title: string; subtitle: string; generated: string; status: string; caseId: string};
  lead: {title: string; summary: string};
  sections: DocSection[];
  /** Text of a slot, exactly as the PDF prints it; null when nothing is printed. */
  slotText: (key: string, mode: 'notes' | 'written' | 'field') => string | null;
  linked: boolean;
}

export function number(value: number | null | undefined, digits = 3): string {
  return value == null || !Number.isFinite(value) ? 'Not available' : value.toFixed(digits);
}
export function date(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? value : parsed.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}
function human(value: string): string { return value.replaceAll('_', ' ').replace(/^./, char => char.toUpperCase()); }

function coverage(component: ComponentResult, report: Report, concise = false): string {
  if (component.status === 'not_applicable') return 'Not applicable';
  if (concise && component.coverage?.mode === 'face_alignment_v1') {
    return `${component.coverage.frames_scored} of ${component.coverage.frames_sampled} sampled frames scored`;
  }
  if (component.coverage) return coverageDescription(component);
  if (component.status !== 'functional') return 'Not completed';
  if (component.component === 'audio' && /aasist/i.test(component.model_name)) {
    return 'Opening ' + Math.min(report.media.duration_seconds ?? 4.0375, 4.0375).toFixed(2) + ' seconds';
  }
  if (component.num_samples != null) return component.num_samples + ' samples reported';
  return component.component === 'audio' ? 'File-level output' : 'Sample count not reported';
}

/** Contiguous samples at or above the threshold, merged into spans. */
function spans(component: ComponentResult) {
  const threshold = component.threshold;
  if (threshold == null) return [];
  const result: {start: number; end: number; count: number; peak: number}[] = [];
  for (const sample of [...(component.samples ?? [])].sort((a, b) => a.start_time - b.start_time)) {
    if (sample.raw_score < threshold) continue;
    const end = sample.end_time ?? sample.start_time;
    const last = result[result.length - 1];
    if (last && sample.start_time <= last.end + 0.05) { last.end = Math.max(last.end, end); last.count += 1; last.peak = Math.max(last.peak, sample.raw_score); }
    else result.push({start: sample.start_time, end, count: 1, peak: sample.raw_score});
  }
  return result;
}

function rule(component: ComponentResult) {
  if (component.threshold == null) return 'No threshold recorded';
  const validated = component.threshold_validated ?? component.threshold_validation?.validated ?? false;
  return (component.aggregation_method ?? 'model score').replaceAll('_', ' ') + ' >= ' + component.threshold + ` (${decisionRuleTag(component.threshold_source, validated)} rule${validated ? '' : ', not validated'})`;
}

const field = (labelText: string, value: unknown, mono = false): Field =>
  ({label: labelText, value: value == null || value === '' ? 'Not reported' : String(value), mono});

export function buildReportDocument(report: Report, caseReport: CaseReport | null = null): ReportDocumentModel {
  const result = assessment(report);
  const entry = (num: string) => REPORT_OUTLINE.find(item => item.number === num)!;
  const sections: DocSection[] = [];
  const outlined = (num: string, blocks: Block[]) => {
    const item = entry(num);
    sections.push({id: item.key ?? 'outline-' + num, title: numbered(item), level: item.level === 1 ? 'major' : 'minor', outline: item, blocks});
  };
  const notes = (num: string): Block => ({kind: 'slot', key: entry(num).key!, mode: 'notes'});
  const written = (num: string, empty: string): Block => ({kind: 'slot', key: entry(num).key!, mode: 'written', empty});
  const components = flaggedFirst(report.components.map((component, index) => ({component, index, name: label(component, index)})), item => flagged(item.component));

  const humanText = (key: string) => {
    const section = caseReport?.current[key];
    return section && section.origin === 'human' ? section.text.trim() : '';
  };
  const slotText = (key: string, mode: 'notes' | 'written' | 'field') => {
    if (mode === 'notes' || mode === 'field') return humanText(key) || null;
    if (!caseReport) return null;
    return humanText(key) || caseReport.current[key]?.text.trim() || null;
  };

  const refs = buildReferences(report);
  const caseId = report.analysis_id ?? report.report_id;
  const kind = human(report.media.media_kind);
  const checks = report.forensics ?? [];

  // Administrative facts DeepTrace cannot know; the investigator records them (SWGDE 18-Q-002 §5.1-5.2).
  const admin = (key: string, labelText: string): Block => ({kind: 'slot', key, mode: 'field', label: labelText, empty: 'Not recorded'});

  // 1. Administrative information (SWGDE 18-Q-002 §5.1)
  outlined('1', [admin('examining_organization', 'Examining organization'), admin('agency_case_number', 'Submitting agency case number'), {kind: 'fields', items: [
    field('Case identifier', caseId, true),
    field('Report identifier', report.report_id, true),
    field('Screening record generated', date(report.generated_at)),
    field('Case owner', report.owner ?? 'Not recorded'),
    ...(report.reviewer ? [field('Report created by', report.reviewer)] : []),
  ]}]);

  // 2. Requested examination (SWGDE 18-Q-002 §5.2)
  const scope: Field[] = [field('Purpose and scope', report.examination_scope)];
  if (report.screening) {
    report.screening.tasks_requested.forEach(task => scope.push(field(TASK_QUESTION[task], (report.screening!.detectors_by_task[task] ?? []).join(', ') || 'No detector')));
    if (report.screening.tasks_not_screened.length) scope.push(field('Not screened', report.screening.tasks_not_screened.map(task => TASK_SUBJECT[task]).join(', ') + ' (not selected)'));
  }
  outlined('2', [admin('requesting_organization', 'Requesting organization'), admin('request_date', 'Request date'),
    admin('request_authority', 'Authority for request'), {kind: 'fields', items: scope}, notes('2')]);

  // 3. Evidence submitted (SWGDE 18-Q-002 §5.3)
  outlined('3', [
    {kind: 'table', headers: ['Item #', 'Description', 'Condition and packaging'], widths: [50, 284, 170], rows: [[
      {text: '01', bold: true},
      {text: report.media.filename + ' · ' + kind + (report.media.container ? ' (' + report.media.container + ')' : '') + ' · ' + formatBytes(report.media.size_bytes)
        + (report.media.duration_seconds == null ? '' : ' · ' + number(report.media.duration_seconds, 2) + ' s')},
      {text: 'Digital file received by upload; no physical media or seal'},
    ]]},
    {kind: 'fields', items: [
      field('Method of delivery', 'Digital upload to DeepTrace'),
      field('Provenance', report.integrity.provenance ?? 'Not established'),
      field('Chain of custody', report.integrity.custody ?? 'Not tracked before upload'),
    ]},
    notes('3'),
  ]);

  // 4. Evidence integrity and technical preparation (SWGDE 18-V-001 §4.2)
  outlined('4', [
    {kind: 'fields', items: [
      field('Write protection', 'Not applicable: a file was uploaded; no source device was accessed'),
      field('Working copy', report.processing?.media_storage === 'saved' ? 'The received file is stored by DeepTrace; screening ran on that copy' : report.processing?.media_storage === 'unavailable' ? 'The received file could not be retained' : 'Not recorded'),
    ]},
    {kind: 'table', headers: ['Item #', 'File name', 'SHA-256 at receipt', 'Working copy SHA-256', 'Verified'], widths: [42, 110, 150, 132, 70], rows: [[
      {text: '01', bold: true}, {text: report.media.filename}, {text: report.media.sha256, mono: true},
      {text: 'Not recomputed', muted: true}, {text: 'No'},
    ]]},
    {kind: 'text', text: 'SHA-256 identifies the received bytes only. It does not establish provenance or custody before upload.', tone: 'muted', size: 9.5},
  ]);

  // 5. Media interrogation and technical metadata (file facts apart from detector scores)
  outlined('5', checks.length ? checks.flatMap((check): Block[] => [
    {kind: 'text', text: check.title + ' · ' + human(check.status) + (check.check_id === 'provenance' ? ' ' + refs.cite('c2pa') : ''), tone: 'strong', size: 10, keep: 40},
    {kind: 'fields', items: [
      field('Tool', check.tool + ' (' + check.version + ')'),
      ...Object.entries(check.facts).filter(([, value]) => value != null && value !== '').map(([key, value]) => field(human(key), String(value), key === 'sha256')),
      ...check.findings.map(item => field('Notice' + (typeof item.time_seconds === 'number' ? ' at ' + time(item.time_seconds) : ''), item.text)),
      ...check.limitations.map(item => field('Limitation', item)),
    ]},
  ]) : [{kind: 'text', text: 'Not recorded for this report.', tone: 'muted', size: 10}]);

  // 6. Examination and processing methodology (SWGDE 18-V-001 §4.3.3)
  outlined('6', [
    {kind: 'table', headers: ['Detector', 'Model and version', 'Decision rule'], widths: [110, 200, 194], rows: components.map(({component, name}) => {
      const model = component.detector_name ?? component.model_name;
      const cite = refs.citeModel(model) || refs.citeModel(component.model_name);
      return [{text: name, bold: true}, {text: model + ' · ' + component.model_version + (cite ? ' ' + cite : '')}, {text: rule(component)}];
    })},
    {kind: 'subheading', text: 'Workflow'},
    {kind: 'bullets', items: [
      'Each detector scored the received file on its own; scores were not combined across detectors.',
      'Model-free file checks (section 5) and supplementary measurements (Appendix C) were recorded separately from detector scores.',
      'Processing steps and versions are listed in Appendix B.3 so the screening can be repeated.',
    ]},
    notes('6'),
  ]);

  // 7. Observations and findings (SWGDE 18-Q-002 §5.4)
  outlined('7', []);
  outlined('7.1', [
    {kind: 'table', headers: ['Detector', 'Model score', 'Threshold', 'Samples at or above', 'Coverage', 'Rule met'], widths: [104, 62, 66, 76, 136, 60], rows: components.map(({component, name}) => {
      const {count, total} = samplesAtOrAbove(component);
      const value = score(component);
      return [{text: name, bold: true}, {text: number(value)}, {text: component.threshold == null ? 'Not reported' : String(component.threshold)},
        {text: total ? count + ' of ' + total : 'None stored'}, {text: coverage(component, report, true)},
        {text: component.status !== 'functional' || value == null ? 'No score' : flagged(component) ? 'Yes' : 'No'}];
    })},
    notes('7.1'),
  ]);
  for (const [num, modality] of [['7.2', 'video'], ['7.3', 'audio']] as const) {
    const rows: Cell[][] = components.filter(({component}) => component.component === modality).flatMap(({component, name}) =>
      spans(component).map(span => [{text: name, bold: true}, {text: time(span.start) + ' - ' + time(span.end), seek: span.start},
        {text: String(span.count)}, {text: span.peak.toFixed(3)}, {text: String(component.threshold)}]));
    outlined(num, [
      rows.length
        ? {kind: 'table', headers: ['Detector', 'Segment', 'Samples', 'Peak model score', 'Threshold'], widths: [130, 130, 64, 100, 80], rows}
        : {kind: 'text', text: 'No sample reached a decision threshold. This does not establish authenticity.', size: 10},
      notes(num),
    ]);
  }

  // 8. Opinions and conclusions (SWGDE 18-Q-002 §5.5; SWGDE 23-V-001 §8)
  outlined('8', [
    written('8', 'Not recorded.'),
    {kind: 'text', text: 'Opinion scale: consistent with an original, inconsistent with an original, or inconclusive ' + refs.cite('swgde-23-v-001') + '. Detector scores alone do not support an opinion of authenticity.', tone: 'muted', size: 9.5},
  ]);
  outlined('9', [written('9', 'None recorded.')]);
  outlined('10', [
    {kind: 'text', text: 'The recorded checks cover only the material they screened. Authenticity is undetermined.', size: 10},
    {kind: 'bullets', items: report.limitations},
    notes('10'),
  ]);

  // 11. Disposition of evidence and deliverables (SWGDE 18-Q-002 §5.6)
  outlined('11', [{kind: 'fields', items: [
    field('Source evidence', 'Only the uploaded file was received. Disposition of the source evidence was not recorded.'),
    field('Received file', receivedCopyDisposition(report)),
    field('Deliverables', 'This report (PDF) and the screening record (JSON), report ' + report.report_id),
  ]}]);
  outlined('12', [written('12', 'None recorded.')]);

  // 13. Signatures and quality assurance review (SWGDE 18-Q-002 §5.7; SWGDE 23-V-001 §8)
  outlined('13', [
    {kind: 'text', text: REPORT_AUTHORIZATION},
    {kind: 'fields', items: [
      field('Report created by', report.reviewer ?? 'Not recorded'),
      ...SIGN_OFF.map(role => field(role, SIGNATURE_LINE)),
    ]},
  ]);

  // 14. Acronyms and abbreviations (SWGDE 18-Q-002 §5.1.5)
  outlined('14', [{kind: 'fields', items: [
    ['C2PA', 'Coalition for Content Provenance and Authenticity (Content Credentials)'],
    ['GAN', 'Generative adversarial network'],
    ['LEVA', 'Law Enforcement and Emergency Services Video Association'],
    ['SHA-256', 'Secure Hash Algorithm, 256-bit digest'],
    ['SOP', 'Standard operating procedure'],
    ['SWGDE', 'Scientific Working Group on Digital Evidence'],
  ].map(([key, value]) => field(key, value))}]);

  // 15. References
  outlined('15', [{kind: 'references', items: refs.list.map((ref, index) => ({number: index + 1, text: ref.text, url: ref.url}))}]);

  // Appendix A. Detector evidence
  sections.push({id: 'appendix-a', title: 'Appendix A. Detector evidence', level: 'appendix', blocks: [
    {kind: 'text', text: 'Model scores are shown to three decimal places.', tone: 'muted'},
    ...(report.components.length ? [] : [{kind: 'text', text: 'No detector results were returned.'} as Block]),
  ]});
  report.components.forEach((component, index) => {
    const validated = component.threshold_validated ?? component.threshold_validation?.validated ?? false;
    const blocks: Block[] = [
      {kind: 'facts', items: [
        ['Detector status', human(component.status)],
        ['Model score', number(score(component))],
        ['Decision threshold', component.threshold == null ? 'Not reported' : component.threshold.toString()],
      ]},
      {kind: 'fields', items: [
        field('Threshold status', decisionRuleNote(component.threshold_source, validated)),
        field('Estimated probability', component.calibrated_probability == null ? 'Not available - calibration not fitted' : formatCalibrated(component.calibrated_probability, component.calibration)),
        ...(formatEvidence(component.calibration) ? [field('Evidence strength', formatEvidence(component.calibration))] : []),
        ...(calibrationBasis(component.calibration) ? [field('Calibration basis', calibrationBasis(component.calibration))] : []),
        field('Screened coverage', coverage(component, report)),
        field('Model', component.detector_name ?? component.model_name),
        field('Version', component.model_version, true),
        field('Checkpoint', component.checkpoint, true),
        field('Detector ID', component.detector_id),
        field('Aggregation', component.aggregation_method),
        field('Threshold source', formatThresholdSource(component.threshold_source)),
        ...(component.threshold_validation?.dataset ? [field('Validation dataset', component.threshold_validation.dataset)] : []),
        ...(component.threshold_validation?.target_fpr != null ? [field('Validation target FPR', number(component.threshold_validation.target_fpr, 4))] : []),
        ...(component.operational_status ? [field('Operational status', human(component.operational_status))] : []),
        ...(component.detector_status ? [field('Result status', human(component.detector_status))] : []),
        ...(component.thresholds ? [
          field('Review threshold', component.thresholds.review == null ? 'Not reported' : number(component.thresholds.review)),
          field('Flag threshold', component.thresholds.flag == null ? 'Not reported' : number(component.thresholds.flag)),
        ] : []),
        field('Flagged timestamps', component.timestamps_seconds.length ? component.timestamps_seconds.map(time).join(', ') : 'None returned'),
      ]},
    ];
    const componentNotes = [...new Set([...(component.notes ?? []), ...(component.limitations ?? [])])];
    if (componentNotes.length) blocks.push({kind: 'subheading', text: 'Processing notes and limitations'}, {kind: 'bullets', items: componentNotes.map(formatScreeningNote)});
    if (component.samples?.length) {
      blocks.push({kind: 'subheading', text: 'Sample results (' + component.samples.length + ')'});
      if (component.component === 'audio') blocks.push({kind: 'text', text: 'Reported sample intervals describe the model output record; they do not establish that every instant in the interval was screened. See coverage and processing notes.', tone: 'muted', size: 10});
      blocks.push({kind: 'table', headers: ['Sample', 'Reported time', 'Model score', 'Raw logits'], widths: [48, 140, 82, 234], padding: 4.5, rows: component.samples.map((sample, sampleIndex) => [
        {text: String(sampleIndex + 1)},
        {text: time(sample.start_time) + (sample.end_time == null ? '' : ' - ' + time(sample.end_time)), seek: sample.start_time},
        {text: number(sample.raw_score), mono: true},
        {text: sample.raw_logits?.length ? sample.raw_logits.map(value => Number.isFinite(value) ? String(value) : 'Not available').join(', ') : 'Not reported', mono: true},
      ])});
    }
    sections.push({id: 'appendix-a-' + (index + 1), title: 'A.' + (index + 1) + ' ' + label(component, index), level: 'major', blocks,
      gap: index > 0 ? {keep: 92, space: 10} : undefined});
  });

  // Appendix B. Examination record
  sections.push({id: 'appendix-b', title: 'Appendix B. Examination record', level: 'appendix', blocks: []});
  sections.push({id: 'appendix-b-1', title: 'B.1 File identification', level: 'major', blocks: [{kind: 'fields', items: [
    field('Filename', report.media.filename),
    field('Container', report.media.container),
    field('SHA-256', report.media.sha256, true),
    field('Report ID', report.report_id, true),
    field('Generated', date(report.generated_at)),
    ...(report.analysis_id ? [field('Workspace analysis ID', report.analysis_id, true)] : []),
  ]}]});
  sections.push({id: 'appendix-b-2', title: 'B.2 Recorded observations', level: 'major', blocks: report.anomalies.length
    ? report.anomalies.flatMap((item): Block[] => [
      {kind: 'text', text: observation(item.code, item.description).title + ' (' + item.code + ')', tone: 'strong', size: 10.5, keep: 42},
      {kind: 'text', text: item.description, size: 10},
    ])
    : [{kind: 'text', text: 'None returned.'}]});
  sections.push({id: 'appendix-b-3', title: 'B.3 Methods', level: 'major', blocks: [report.methods.length
    ? {kind: 'bullets', items: report.methods.map(formatScreeningNote)}
    : {kind: 'text', text: 'No methods recorded.'}]});
  const integrity = Object.entries(report.integrity);
  sections.push({id: 'appendix-b-4', title: 'B.4 Integrity and processing record', level: 'major', blocks: [
    integrity.length ? {kind: 'fields', items: integrity.map(([key, value]) => field(human(key), value))} : {kind: 'text', text: 'No additional integrity fields were returned.'},
    ...(report.processing ? [{kind: 'fields', items: Object.entries(report.processing).map(([key, value]) => field(human(key), value))} as Block] : []),
  ]});

  // Appendix C. Supplementary analysis
  if (report.review_checks?.length) {
    sections.push({id: 'appendix-c', title: 'Appendix C. Supplementary analysis', level: 'appendix', blocks: [
      {kind: 'text', text: 'Supplementary measurements are recorded separately from detector scores.'},
    ]});
    report.review_checks.forEach((check, index) => {
      const blocks: Block[] = [
        {kind: 'fields', items: [field('Status', human(check.status)), field('Method', check.method), field('Method version', check.version)]},
        {kind: 'text', text: check.summary},
        {kind: 'facts', items: Object.entries(check.measurements).filter(([, value]) => typeof value === 'number').map(([key, value]) => [human(key), Number(Number(value).toFixed(4)).toString()])},
        {kind: 'fields', items: Object.entries(check.measurements).filter(([, value]) => typeof value !== 'number').map(([key, value]) => field(human(key), value))},
      ];
      if (check.intervals.length) blocks.push({kind: 'table', headers: ['Start', 'End', 'Measurement'], widths: [65, 65, 374], padding: 5, rows: check.intervals.map(item => [
        {text: typeof item.start_time === 'number' ? time(item.start_time) : 'Not reported', seek: typeof item.start_time === 'number' ? item.start_time : undefined},
        {text: typeof item.end_time === 'number' ? time(item.end_time) : 'Not reported'},
        {text: Object.entries(item).filter(([key]) => !['start_time', 'end_time'].includes(key)).map(([key, value]) => human(key) + ': ' + (typeof value === 'number' ? number(value, 4) : String(value))).join('; ')},
      ])});
      blocks.push({kind: 'bullets', items: check.limitations});
      sections.push({id: 'appendix-c-' + (index + 1), title: 'C.' + (index + 1) + ' ' + check.title, level: 'major', blocks});
    });
  }

  const status = REPORT_STATUS_LABELS[report.workflow_status ?? 'draft'] ?? 'Draft';
  return {
    cover: {
      brand: 'DeepTrace', title: 'Forensic ' + human(report.media.media_kind) + ' Examination Report',
      subtitle: 'Automated synthetic-media screening · ' + (slotText('examining_organization', 'field') ?? 'Examining organization not recorded'),
      caseId: report.analysis_id ?? report.report_id,
      generated: 'Generated ' + date(report.generated_at),
      status: 'Status: ' + status + (report.workflow_status === 'reviewed' && report.reviewer ? ' by ' + report.reviewer : ''),
    },
    lead: {title: result.title, summary: result.summary},
    sections, slotText, linked: caseReport != null,
  };
}
