import {expect,it} from 'vitest';
import type {Report} from './api';
import {createReportPdf} from './report-pdf';

const report: Report = {
  report_id:'test-report',generated_at:'2026-10-22T14:00:00Z',workflow_status:'draft',
  media:{filename:'Interview (été).mp4',media_kind:'video',size_bytes:2048,duration_seconds:31,sha256:'a'.repeat(64)},
  components:[{component:'video',task:'face_manipulation',status:'functional',model_name:'EfficientNet-B4',model_version:'pinned',raw_score:.936,synthetic_confidence:.936,threshold:.5,threshold_validated:false,num_samples:31,timestamps_seconds:[5],notes:[],samples:[{start_time:5,raw_score:.936,raw_logits:[-.123456789,.87654321]}]}],
  anomalies:[{component:'video',code:'ELEVATED_FRAME_SCORE',description:'Recorded detector observation.',severity:'medium'}],
  disclaimer:'Advisory outputs require qualified human review.',summary:'Original automated narrative.',recommended_action:'Recorded recommended action.',examination_scope:'Screening only.',review_status:'Pending qualified human review',overall_synthetic_confidence:.999,
  integrity:{provenance:'Not established'},methods:['Recorded method.'],limitations:['Recorded limitation.'],references:[{organization:'SWGDE',title:'Recorded reference',version:'1',application:'Documentation only.',url:'https://example.com/reference'}],
};
const contents = async (value:Report) => createReportPdf(value).text();

it('exports a concise screening report with the exact decision rule', async () => {
  const pdf = await contents({...report, components:[{...report.components[0], threshold:0.9967585206031799}]});
  for (const value of ['Flagged for review', 'File examined', 'File SHA-256', 'Screening results',
    'Flagged material', '00:05.0', 'Scope and limitations', '0.9967585206031799', 'development', 'Evidence disposition and authorization',
    'SWGDE 18-Q-002-1.0', 'DeepTrace records who created this report but no electronic signature.',
    'Technical review', 'Admin review', 'Signature', 'Not recorded']) expect(pdf).toContain(value);
  for (const value of ['Appendix', 'Raw logits', '99.9%', 'Original automated narrative.', 'https://example.com/reference']) expect(pdf).not.toContain(value);
  expect(pdf).toContain('Interview \\(\\351t\\351\\).mp4');
  expect(Number(pdf.match(/\/Count (\d+)/)?.[1])).toBeLessThanOrEqual(2);
});

it('prints the administrative facts the investigator recorded', async () => {
  const human = (text:string) => ({text, origin:'human' as const});
  const pdf = await createReportPdf(report, {
    examining_organization:human('MS DPS Investigations'), agency_case_number:human('DPS-2026-0142'),
    requesting_organization:human('District Attorney'), request_date:human('2026-11-30'), request_authority:human('Case assignment'),
  }).text();
  for (const value of ['MS DPS Investigations', 'DPS-2026-0142', 'District Attorney', '2026-11-30', 'Case assignment']) expect(pdf).toContain(value);
});

it('shows calibrated estimates when the backend applied a calibration', async () => {
  const calibration = {status:'applied' as const, version:'efficientnet_b4-v1', interval:[.91,.95] as [number,number], reference_prior:.5,
    dataset:'FaceForensics++ c23 test', evidence:{label:'moderate' as const, supports:'manipulated' as const, likelihood_ratio_at_least:19, scale:'ENFSI'}};
  const pdf = await contents({...report, components:[{...report.components[0], calibrated_probability:.93, calibration, threshold:.97, threshold_source:'calibrated_fpr_cap_0_05:efficientnet_b4-v1'}]});
  for (const value of ['Est. probability 93%', 'Calibrated estimates', '0.97 \\(calibrated,', 'efficientnet_b4-v1\\)', '93% \\(95% range 91%-95%\\)',
    'Moderate support for manipulated media \\(likelihood ratio >= 19\\)', 'Calibration efficientnet_b4-v1: FaceForensics++ c23 test']) expect(pdf).toContain(value);
  expect(pdf).not.toContain('[U+');
  expect(await contents(report)).not.toContain('Calibrated estimates');
});

it('distinguishes incomplete, demo, and unflagged screening', async () => {
  const detector = {...report.components[0], timestamps_seconds:[]};
  const unavailable = {...report, components:[{...detector, status:'unavailable' as const}], anomalies:[]};
  expect(await contents(unavailable)).toContain('(Screening incomplete)');
  expect(await contents({...unavailable,components:[{...detector,status:'stub'}]})).toContain('(Demonstration results)');
  expect(await contents({...unavailable,components:[{...detector,raw_score:.2}]})).toContain('(No flags in checked material)');
});

it('paginates reviewer text and keeps sample dumps out of the PDF', async () => {
  const samples = Array.from({length: 120}, (_, i) => ({start_time:i, raw_score:.1, raw_logits:[i,.123456789]}));
  const pdf = await createReportPdf({...report, components:[{...report.components[0], samples,
    timestamps_seconds:samples.map(sample => sample.start_time)}]}, {
    investigator_assessment:{origin:'human',text:('Investigator assessment continues. ').repeat(800) + 'FINAL_ASSESSMENT'},
    reviewer_notes:{origin:'human',text:'Reviewer note.'},
    items_requiring_additional_review:{origin:'ai',text:'Generated follow-up.'},
  }).text();
  expect(pdf).toContain('FINAL_ASSESSMENT');
  expect(pdf).toContain('Reviewer note.');
  expect(pdf).not.toContain('Generated follow-up.');
  expect(pdf).toContain('first 12 of 120');
  expect(pdf).not.toContain('0.123456789');
  for (const match of pdf.matchAll(/1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm \((.*?)\) Tj/g)) {
    const x = Number(match[1]), baseline = Number(match[2]);
    const footer = /^Page \d+ of \d+$/.test(match[3]) || match[3] === 'Report test-report';
    expect(x).toBeGreaterThanOrEqual(54);
    expect(baseline).toBeGreaterThanOrEqual(footer ? 23.5 : 64);
    expect(baseline).toBeLessThan(792);
  }
});

it('writes valid object offsets, stream lengths, and page counts',async()=>{
  const pdf=await contents(report);
  const xref=Number(pdf.match(/startxref\n(\d+)/)?.[1]);
  expect(pdf.slice(xref,xref+4)).toBe('xref');
  const entries=pdf.slice(xref).split('\n');
  const count=Number(entries[1].split(' ')[1]);
  for(let i=1;i<count;i++) {
    const offset=Number(entries[i+2].slice(0,10));
    expect(pdf.slice(offset,offset+String(i).length+6)).toBe(i+' 0 obj');
  }
  for(const match of pdf.matchAll(/\/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g)) expect(match[2].length).toBe(Number(match[1]));
  expect(pdf.match(/\/Type \/Page /g)?.length).toBe(Number(pdf.match(/\/Count (\d+)/)?.[1]));
});

it('summarizes audio coverage and includes the independent detector result', async () => {
  const pdf = await contents({...report, components:[{...report.components[0], component:'audio', task:'audio_spoof',
    model_name:'LFCC-LCNN', coverage:{mode:'first',analyzed_seconds:4,duration_seconds:31,windows:1,complete:false}}]});
  for (const value of ['Vocoder artifacts', 'LFCC-LCNN', 'Opening 4.0 of 31.0 s']) expect(pdf).toContain(value);
});
