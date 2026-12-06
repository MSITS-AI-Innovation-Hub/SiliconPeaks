import {calibrationBasis, decisionRuleTag, formatBytes, formatCalibrated, formatEvidence, type ComponentResult, type Report} from './api';
import {assessment, label, observation, outcome, REPORT_STATUS_LABELS, REPORT_AUTHORIZATION, receivedCopyDisposition, score, SIGN_OFF, SIGNATURE_LINE, time} from './report-presentation';
import {buildReferences} from './report-references';
import type {CaseReport} from './workflow';
import {HELVETICA, HELVETICA_BOLD} from './pdf-font-metrics';

type Font = 'F1' | 'F2' | 'F3';
type Color = [number, number, number];
type Style = {size?: number; font?: Font; color?: Color; leading?: number};
type Page = {commands: string[]; y: number; section: string};
type Cell = {text: string; font?: Font; color?: Color};
const WIDTH = 612, HEIGHT = 792, LEFT = 54, RIGHT = 558, BODY = RIGHT - LEFT, BOTTOM = 728;
const INK: Color = [.12, .15, .19], MUTED: Color = [.27, .31, .36], LINE: Color = [.83, .85, .88], PALE: Color = [.96, .97, .98];
const WIN_ANSI: Record<string, number> = {'€':128,'‚':130,'ƒ':131,'„':132,'…':133,'†':134,'‡':135,'ˆ':136,'‰':137,'Š':138,'‹':139,'Œ':140,'Ž':142,'‘':145,'’':146,'“':147,'”':148,'•':149,'–':150,'—':151,'˜':152,'™':153,'š':154,'›':155,'œ':156,'ž':158,'Ÿ':159};

function printable(value: unknown): string {
  return String(value ?? '').normalize('NFC').replace(/\r\n?/g, '\n').replace(/\t/g, ' ')
    .replace(/[\u2010-\u2015]/g, '-').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
    .replace(/\u00a0/g, ' ').replace(/\u2265/g, '>=').replace(/\u2264/g, '<=').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .split('').map(char => {
      const code = char.charCodeAt(0);
      if (code < 256 || WIN_ANSI[char]) return char;
      // Keep unrepresentable characters explicit instead of silently dropping them.
      return '[U+' + code.toString(16).toUpperCase().padStart(4, '0') + ']';
    }).join('');
}
function charCode(char: string): number { return WIN_ANSI[char] ?? char.charCodeAt(0); }
function pdfString(value: string): string {
  return printable(value).split('').map(char => {
    const code = charCode(char);
    return code > 126 ? '\\' + code.toString(8).padStart(3, '0') : /[\\()]/.test(char) ? '\\' + char : char;
  }).join('');
}
function width(value: string, size: number, font: Font): number {
  const metrics = font === 'F2' ? HELVETICA_BOLD : HELVETICA;
  return [...printable(value)].reduce((sum, char) => sum + (font === 'F3' ? 600 : metrics[charCode(char) - 32] ?? 556), 0) * size / 1000;
}
function lines(value: string, maxWidth: number, size: number, font: Font): string[] {
  const result: string[] = [];
  for (const paragraph of printable(value).split('\n')) {
    let current = '';
    for (const word of paragraph.trim().split(/\s+/).filter(Boolean)) {
      if (current && width(current + ' ' + word, size, font) <= maxWidth) { current += ' ' + word; continue; }
      if (current) { result.push(current); current = ''; }
      let part = '';
      for (const char of word) {
        if (part && width(part + char, size, font) > maxWidth) { result.push(part); part = ''; }
        part += char;
      }
      current = part;
    }
    result.push(current);
  }
  return result;
}
function n(value: number): string { return Number(value.toFixed(3)).toString(); }
function number(value: number | null | undefined, digits = 3): string {
  return value == null || !Number.isFinite(value) ? 'Not available' : value.toFixed(digits);
}
function date(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? value : parsed.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}
function human(value: string): string { return value.replaceAll('_', ' ').replace(/^./, char => char.toUpperCase()); }
function coverage(component: ComponentResult, report: Report): string {
  if (component.coverage?.mode === 'face_alignment_v1') {
    return `${component.coverage.frames_scored} of ${component.coverage.frames_sampled} sampled frames scored`;
  }
  if (component.coverage) {
    const {analyzed_seconds, duration_seconds, mode} = component.coverage;
    return mode === 'first' ? `Opening ${analyzed_seconds.toFixed(1)} of ${duration_seconds.toFixed(1)} s`
      : `${analyzed_seconds.toFixed(1)} of ${duration_seconds.toFixed(1)} s screened`;
  }
  if (component.status !== 'functional') return 'No usable result';
  if (component.component === 'audio' && /aasist/i.test(component.model_name)) {
    return 'Opening ' + Math.min(report.media.duration_seconds ?? 4.0375, 4.0375).toFixed(1) + ' s';
  }
  if (component.num_samples != null) return `${component.num_samples} samples screened`;
  return 'Coverage unrecorded';
}

class ReportDocument {
  pages: Page[] = [];
  page!: Page;
  section = 'Screening overview';
  constructor(private report: Report) { this.newPage(true); }

  draw(value: string, x: number, top: number, style: Style = {}) {
    const size = style.size ?? 10, font = style.font ?? 'F1', color = style.color ?? INK;
    this.page.commands.push('BT /' + font + ' ' + n(size) + ' Tf ' + color.join(' ') + ' rg 1 0 0 1 ' + n(x) + ' ' + n(HEIGHT - top - size) + ' Tm (' + pdfString(value) + ') Tj ET');
  }
  rule(top: number, x = LEFT, length = BODY, color = LINE) {
    this.page.commands.push(color.join(' ') + ' RG 0.5 w ' + n(x) + ' ' + n(HEIGHT - top) + ' m ' + n(x + length) + ' ' + n(HEIGHT - top) + ' l S');
  }
  fill(top: number, height: number, color = PALE, x = LEFT, length = BODY) {
    this.page.commands.push(color.join(' ') + ' rg ' + n(x) + ' ' + n(HEIGHT - top - height) + ' ' + n(length) + ' ' + n(height) + ' re f');
  }
  newPage(first = false) {
    this.page = {commands: [], y: first ? 125 : 72, section: this.section};
    this.pages.push(this.page);
    if (first) {
      this.draw('DeepTrace', LEFT, 37, {size:10, font:'F2', color:MUTED});
      this.draw('Media Screening Report', LEFT, 55, {size:25, font:'F2'});
      this.draw('Screening record: ' + date(this.report.generated_at), LEFT, 93, {size:10, color:MUTED});
      const status = REPORT_STATUS_LABELS[this.report.workflow_status ?? 'draft'];
      this.draw(status, RIGHT - width(status, 10, 'F1'), 93, {size:10, color:MUTED});
      this.rule(113);
    } else {
      this.draw('DEEPTRACE / MEDIA SCREENING', LEFT, 34, {size:8, font:'F2', color:MUTED});
      const ref = lines(this.section, BODY - 170, 8, 'F1')[0];
      this.draw(ref, RIGHT - width(ref, 8, 'F1'), 34, {size:8, color:MUTED});
      this.rule(57);
    }
  }
  ensure(height: number): boolean {
    if (this.page.y + height <= BOTTOM) return false;
    this.newPage();
    return true;
  }
  space(height = 8) { this.page.y += height; }
  paragraph(value: string, style: Style = {}, indent = 0, maxWidth = BODY - indent) {
    const size = style.size ?? 10.5, font = style.font ?? 'F1', leading = style.leading ?? size * 1.46;
    const wrapped = lines(value, maxWidth, size, font);
    this.ensure(leading * Math.min(2, wrapped.length));
    for (const line of wrapped) {
      this.ensure(leading);
      this.draw(line, LEFT + indent, this.page.y, {...style, size});
      this.page.y += leading;
    }
    this.space(5);
  }
  heading(value: string, major = true) {
    this.section = value;
    const size = major ? 12.5 : 11;
    this.ensure(size + 44);
    this.space(major ? 8 : 7);
    this.draw(value, LEFT, this.page.y, {size, font:'F2'});
    this.page.y += size + 8;
  }
  field(labelText: string, value: unknown, mono = false) {
    this.table([], [[{text:labelText, color:MUTED}, {text:value == null || value === '' ? 'Not reported' : String(value), font:mono ? 'F3' : 'F1'}]], [104, BODY - 104], false, 10, 5);
  }
  table(headers: string[], rows: (string | Cell)[][], widths: number[], ruled = true, size = 9, padding = 7) {
    const leading = size * 1.38;
    const headerLines = headers.map((value, index) => lines(value, widths[index] - padding * 2, 9, 'F2'));
    const headerHeight = headers.length ? Math.max(26, Math.max(...headerLines.map(value => value.length)) * 12 + 12) : 0;
    const minimumRow = ruled ? (size < 10 ? 22 : 30) : 0;
    if (!rows.length) return;
    const header = () => {
      if (!headers.length) return;
      this.fill(this.page.y, headerHeight);
      let x = LEFT;
      headerLines.forEach((value,index) => {
        value.forEach((line, lineIndex) => this.draw(line, x + padding, this.page.y + 6 + 12 * lineIndex, {size:9, font:'F2', color:MUTED}));
        x += widths[index];
      });
      this.page.y += headerHeight;
    };
    for (const [rowIndex, row] of rows.entries()) {
      const cells = row.map(value => typeof value === 'string' ? {text:value} : value);
      const wrapped = cells.map((cell,index) => lines(cell.text, widths[index] - padding * 2, size, cell.font ?? 'F1'));
      let offset = 0;
      const rowLines = Math.max(1, ...wrapped.map(item => item.length));
      const fullHeight = Math.max(minimumRow, rowLines * leading + padding * 2);
      const fitsFreshPage = fullHeight <= BOTTOM - 78 - headerHeight;
      const needed = fitsFreshPage ? fullHeight : Math.max(minimumRow, leading * 2 + padding * 2);
      if (rowIndex === 0) {
        this.ensure(headerHeight + needed);
        header();
      } else if (this.ensure(needed) && headers.length) {
        header();
      }
      while (offset < rowLines) {
        let capacity = Math.floor((BOTTOM - this.page.y - padding * 2) / leading);
        if (capacity < 1) { this.newPage(); header(); capacity = Math.floor((BOTTOM - this.page.y - padding * 2) / leading); }
        const count = Math.min(rowLines - offset, capacity);
        const height = Math.max(minimumRow, count * leading + padding * 2);
        if (this.page.y + height > BOTTOM) { this.newPage(); header(); continue; }
        const top = this.page.y;
        let x = LEFT;
        cells.forEach((cell,index) => {
          const chunk = wrapped[index].slice(offset, offset + count);
          chunk.forEach((line,lineIndex) => this.draw(line, x + padding, top + padding + lineIndex * leading, {size, font:cell.font, color:cell.color}));
          x += widths[index];
        });
        this.page.y += height;
        if (ruled) this.rule(this.page.y);
        offset += count;
        if (offset < rowLines) { this.newPage(); header(); }
      }
    }
  }
  blob(): Blob {
    this.pages.forEach((page,index) => {
      this.page = page;
      this.rule(749);
      const pageNumber = 'Page ' + (index + 1) + ' of ' + this.pages.length;
      const caseRef = this.report.analysis_id ? 'Case ' + this.report.analysis_id : 'Report ' + this.report.report_id;
      const label = lines(caseRef, BODY - width(pageNumber, 8.5, 'F1') - 16, 8.5, 'F1');
      this.draw(label[0] + (label.length > 1 ? '...' : ''), LEFT, 760, {size:8.5, color:MUTED});
      this.draw(pageNumber, RIGHT - width(pageNumber, 8.5, 'F1'), 760, {size:8.5, color:MUTED});
    });
    const objects: string[] = [];
    objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
    objects[2] = '<< /Type /Pages /Kids [' + this.pages.map((_,index) => (6 + index * 2) + ' 0 R').join(' ') + '] /Count ' + this.pages.length + ' >>';
    objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
    objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
    objects[5] = '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>';
    this.pages.forEach((page,index) => {
      const id = 6 + index * 2, stream = page.commands.join('\n');
      objects[id] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + WIDTH + ' ' + HEIGHT + '] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ' + (id + 1) + ' 0 R >>';
      objects[id + 1] = '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream';
    });
    const infoId = objects.length;
    objects[infoId] = '<< /Title (Media screening report) /Creator (DeepTrace) /Subject (Advisory media screening) >>';
    let pdf = '%PDF-1.4\n%DeepTrace\n';
    const offsets = [0];
    for (let i = 1; i < objects.length; i++) {
      offsets[i] = pdf.length;
      pdf += i + ' 0 obj\n' + objects[i] + '\nendobj\n';
    }
    const xref = pdf.length;
    pdf += 'xref\n0 ' + objects.length + '\n0000000000 65535 f \n';
    for (let i = 1; i < objects.length; i++) pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    pdf += 'trailer\n<< /Size ' + objects.length + ' /Root 1 0 R /Info ' + infoId + ' 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
    return new Blob([pdf], {type:'application/pdf'});
  }
}

const TASK_LABELS = {
  face_manipulation: 'Face manipulation',
  synthetic_video: 'Synthetic imagery',
  audio_spoof: 'Synthetic audio',
};

export function createReportPdf(report: Report, sections?: CaseReport['current']): Blob {
  const doc = new ReportDocument(report);
  const result = assessment(report);
  const components = report.components.map((component, index) => ({
    component, name: label(component, index), result: outcome(component),
  })).filter(({component}) => component.status !== 'not_applicable');
  const flags = components.filter(item => item.result.tone === 'review');
  const title = result.tone === 'review' ? 'Flagged for review'
    : result.title === 'No detector met its decision rule' ? 'No flags in checked material'
    : result.title;

  doc.paragraph(title, {size:17, font:'F2', leading:23});
  if (result.tone === 'review') {
    if (flags.length) doc.paragraph([...new Set(flags.map(item => item.name))].join(', '), {size:11, color:MUTED});
    if (result.missing) doc.paragraph(result.missing === 1
      ? 'One applicable check did not return a usable result.'
      : `${result.missing} applicable checks did not return usable results.`, {size:10, color:MUTED});
  } else if (result.tone === 'incomplete' || result.title === 'Demonstration results') {
    doc.paragraph(result.summary, {size:10, color:MUTED});
  }

  /** An administrative fact the investigator recorded (SWGDE 18-Q-002 §5.1-5.2), or "Not recorded". */
  const recorded = (key: string) => {
    const entry = sections?.[key];
    return entry?.origin === 'human' && entry.text.trim() ? entry.text.trim() : 'Not recorded';
  };

  doc.heading('1. Administrative information');
  doc.field('Examining organization', recorded('examining_organization'));
  doc.field('Submitting agency case number', recorded('agency_case_number'));
  doc.field('Report identifier', report.report_id, true);
  if (report.analysis_id) doc.field('Case identifier', report.analysis_id, true);
  if (report.owner) doc.field('Case owner', report.owner);
  if (report.reviewer) doc.field('Report created by', report.reviewer);

  doc.heading('2. Requested examination');
  doc.paragraph(report.examination_scope || 'Automated screening of the uploaded file.');
  doc.field('Requesting organization', recorded('requesting_organization'));
  doc.field('Request date', recorded('request_date'));
  doc.field('Authority for request', recorded('request_authority'));
  doc.heading('3. File examined');
  doc.paragraph(report.media.filename, {font:'F2'});
  const media = [human(report.media.media_kind), formatBytes(report.media.size_bytes)];
  if (report.media.duration_seconds != null) media.push(`${number(report.media.duration_seconds, 1)} s`);
  doc.paragraph([...media, 'Digital upload'].join('  /  '), {size:10, color:MUTED});
  if (report.media.sha256) doc.field('File SHA-256', report.media.sha256, true);

  doc.heading('4. Screening results');
  if (components.length) {
    doc.table(['Check / model', 'Result', 'Score / rule / estimate', 'Coverage'], components.map(({component, name, result: run}) => {
      const value = component.status === 'functional' ? score(component) : null;
      const threshold = component.threshold;
      const validated = component.threshold_validated ?? component.threshold_validation?.validated ?? false;
      const rule = threshold != null && Number.isFinite(threshold) ? `${threshold} (${decisionRuleTag(component.threshold_source, validated)})` : 'Rule unavailable';
      const estimate = value != null && component.calibrated_probability != null
        ? '\nEst. probability ' + formatCalibrated(component.calibrated_probability, component.calibration) : '';
      return [name + '\n' + component.model_name + (component.model_version ? '\nVersion ' + component.model_version : ''), {text: run.text, font: run.tone === 'review' ? 'F2' : 'F1'},
        value == null ? '—' : `${number(value)}\n${rule}${estimate}`, coverage(component, report)];
    }), [148, 86, 123, 147], true, 9.5, 5);
    const calibrated = components.filter(({component}) => component.status === 'functional' && component.calibration?.status === 'applied');
    if (calibrated.length) {
      doc.heading('Calibrated estimates', false);
      for (const {component, name} of calibrated) {
        const evidence = formatEvidence(component.calibration);
        doc.paragraph(`${name} · ${formatCalibrated(component.calibrated_probability, component.calibration)}`
          + (evidence ? `. ${evidence}` : '') + '.', {size:9.5});
        const basis = calibrationBasis(component.calibration);
        if (basis) doc.paragraph(`Calibration ${component.calibration?.version ?? ''}: ${basis}.`.replace(' :', ':'), {size:9, color:MUTED});
      }
    }
  } else {
    doc.paragraph('No applicable detector results were recorded.');
  }
  const unscreened = report.screening?.tasks_not_screened;
  if (unscreened?.length) {
    doc.space(5);
    doc.paragraph('Unscreened checks: ' + unscreened.map(task => TASK_LABELS[task]).join(', ') + '.', {size:9.5, color:MUTED});
  }

  if (result.tone === 'review') {
    doc.heading('Flagged material', false);
    for (const {component, name} of flags) {
      const stamps = [...new Set(component.timestamps_seconds.filter(value => Number.isFinite(value) && value >= 0))].sort((a, b) => a - b);
      const shown = stamps.slice(0, 12);
      const detail = stamps.length === 0 ? 'Flagged at file level or no timestamp recorded.'
        : shown.map(time).join(', ') + (shown.length < stamps.length ? ` (first ${shown.length} of ${stamps.length})` : '');
      doc.paragraph(name + ' · ' + detail);
    }
    if (!flags.length) {
      for (const item of report.anomalies.filter(item => item.code.startsWith('ELEVATED_'))) {
        const finding = observation(item.code, item.description);
        doc.paragraph(finding.title + ' · ' + finding.description);
      }
    }
  }

  const reviewSections = [
    ['investigator_assessment', 'Investigator assessment'],
    ['items_requiring_additional_review', 'Follow-up'],
    ['reviewer_notes', 'Reviewer notes'],
  ] as const;
  let sectionNumber = 5;
  for (const [key, name] of reviewSections) {
    const entry = sections?.[key];
    if (entry?.origin !== 'human' || !entry.text.trim()) continue;
    doc.heading(`${sectionNumber++}. ${name}`);
    doc.paragraph(entry.text.trim());
  }

  doc.heading(`${sectionNumber++}. Scope and limitations`);
  doc.paragraph('Automated screening covers the samples and intervals listed above. Model scores are uncalibrated signals for qualified review; estimated probabilities, where shown, come from a versioned calibration on benchmark data and depend on the stated prior. The screening cannot establish authenticity, manipulation, file origin, or chain of custody.', {size:9.5, color:MUTED});
  const limitations = sections?.limitations;
  if (limitations?.origin === 'human' && limitations.text.trim()) doc.paragraph(limitations.text.trim(), {size:9.5});
  doc.heading(`${sectionNumber}. Evidence disposition and authorization`);
  doc.field('Received file', receivedCopyDisposition(report));
  doc.field('Source evidence', 'Disposition not recorded.');
  doc.paragraph(REPORT_AUTHORIZATION);
  for (const role of SIGN_OFF) doc.field(role, SIGNATURE_LINE);

  doc.heading('Reporting references', false);
  const referenceIds = new Set(['swgde-18-q-002']);
  if (report.media.media_kind === 'video') referenceIds.add('swgde-18-v-001');
  if (report.media.media_kind === 'audio') referenceIds.add('swgde-15-a-001');
  for (const ref of buildReferences(report).list.filter(item => referenceIds.has(item.id))) {
    doc.paragraph(ref.text, {size:9, color:MUTED});
  }
  return doc.blob();
}
