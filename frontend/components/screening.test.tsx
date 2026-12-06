import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {cleanup,render,screen,fireEvent,waitFor,within} from '@testing-library/react';
import {Screening} from './screening';
import {ReportView} from './report';
import type {Report} from '../lib/api';
const {getModelInfo, askAssistant, reopenCaseReport, getCaseReport} = vi.hoisted(() => ({getModelInfo: vi.fn(), askAssistant: vi.fn(), reopenCaseReport: vi.fn(), getCaseReport: vi.fn()}));
vi.mock('../lib/workflow', async importOriginal => ({...await importOriginal<object>(), getModelInfo, askAssistant, reopenCaseReport, getCaseReport}));
const {analyze,expire,listReports,getReport,getReportMedia,listComments,getNotebook,addComment,saveNotebook,authState}=vi.hoisted(()=>({
  analyze:vi.fn(),expire:vi.fn(),listReports:vi.fn(),getReport:vi.fn(),getReportMedia:vi.fn(),listComments:vi.fn(),getNotebook:vi.fn(),addComment:vi.fn(),saveNotebook:vi.fn(),
  authState:{ready:true,config:{enabled:false},token:null as string|null,role:null as 'analyst'|'administrator'|null,error:'',expire:vi.fn()},
}));
vi.mock('../lib/api',async importOriginal=>({...await importOriginal<object>(),analyze,listReports,getReport,getReportMedia,listComments,getNotebook,addComment,saveNotebook}));
vi.mock('./auth',()=>({useAuth:()=>({...authState,expire})}));
const {push}=vi.hoisted(()=>({push:vi.fn()}));
vi.mock('next/navigation',()=>({useRouter:()=>({push})}));
const report:Report={report_id:'test',generated_at:'2026-09-06',disclaimer:'Advisory',summary:'No applicable detector produced a score.',recommended_action:'Review',examination_scope:'Screening',review_status:'Pending',overall_synthetic_confidence:null,media:{filename:'sample.wav',media_kind:'audio',size_bytes:4,sha256:'a'.repeat(64)},components:[{component:'audio',status:'unavailable',model_name:'AASIST',model_version:'unconfigured',synthetic_confidence:null,timestamps_seconds:[],notes:[]}],anomalies:[],integrity:{},methods:[],limitations:[],references:[]};
URL.createObjectURL=vi.fn(()=>'blob:preview');URL.revokeObjectURL=vi.fn();
Element.prototype.scrollIntoView=vi.fn();

it('shows the exact recorded PoC threshold in technical details',()=>{
  render(<ReportView report={{...report,components:[{...report.components[0],component:'video',task:'face_manipulation',status:'functional',raw_score:.8,threshold:.9967585206031799}]}} onReset={()=>{}}/>);
  fireEvent.click(screen.getByRole('radio',{name:'Technical details'}));
  expect(screen.getByText('0.9967585206031799')).toBeTruthy();
});
beforeEach(()=>{getModelInfo.mockRejectedValue(new Error('offline'));listComments.mockResolvedValue([]);getNotebook.mockResolvedValue({report_id:'test',author:'user',body:'',updated_at:'2026-09-06'});getReportMedia.mockResolvedValue(new Blob(['media']));});
afterEach(()=>{cleanup();authState.token=null;authState.role=null;vi.clearAllMocks();});
it('starts clean instead of restoring a previous report',()=>{
  authState.token='token';
  render(<Screening/>);
    expect(screen.getByLabelText('Choose media file')).toBeTruthy();
    expect(screen.getByText('MP3, WAV, M4A')).toBeTruthy();
    expect(screen.queryByText(/Evidence intake|Start a media screening|What gets checked/)).toBeNull();
  expect(screen.queryByText('No applicable detector produced a score.')).toBeNull();
  expect(listReports).not.toHaveBeenCalled();
  expect(getReport).not.toHaveBeenCalled();
});
it('uploads the selected file and shows unavailable results honestly',async()=>{
  analyze.mockResolvedValue(report);render(<Screening/>);
  const file=new File(['audio'],'sample.wav',{type:'audio/wav'});
    fireEvent.change(screen.getByLabelText('Choose media file'),{target:{files:[file]}});
    fireEvent.click(screen.getByRole('button',{name:/Analyze file/}));
  await screen.findByRole('heading',{name:'Screening incomplete'});
  expect(analyze).toHaveBeenCalledWith(file,null,{mediaTab:'audio',tasks:['audio_spoof'],detectors:['speech','vocoder_artifacts']});
  expect(push).not.toHaveBeenCalled(); // no case was recorded, so the inline report stays
  expect(screen.getByText('Incomplete')).toBeTruthy();
  expect(screen.queryByRole('heading',{name:'No detector met its decision rule'})).toBeNull();
});

it('names the running models over the video and opens the workspace when the case is recorded', async () => {
  authState.token = 'token';
  getModelInfo.mockResolvedValue({
    video_configured: true,
    audio_configured: true,
    scene_configured: true,
    video_model: 'efficientnetb4',
    audio_model: 'aasist',
    supplementary_methods: [
      {task: 'GAN artifacts (video)', model: 'CNNDetection', configured: true},
      {task: 'Vocoder artifacts (audio)', model: 'LFCC-LCNN', configured: true},
      {task: 'Micro-expression intervals', model: 'SOFTNet', configured: true},
    ],
  });
  askAssistant.mockResolvedValue({answer: 'Review the results in context.', citations: []});
  let finish!: (result: Report) => void;
  analyze.mockReturnValue(new Promise<Report>(resolve => { finish = resolve; }));
  render(<Screening />);
  fireEvent.click(screen.getByRole('radio', {name: 'Video'}));
  const file = new File(['video'], 'sample.mp4', {type: 'video/mp4'});
  fireEvent.change(screen.getByLabelText('Choose media file'), {target: {files: [file]}});
  fireEvent.click(screen.getByRole('button', {name: 'Analyze file'}));

  const modelList = await screen.findByRole('list', {name: 'Configured models'});
  // Video progress is drawn over the preview itself, not below the form.
  expect(modelList.closest('.media-preview')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('Analyzing file');
  // One lane per running model, meeting at human review.
  expect(modelList.closest('.model-trace')?.querySelectorAll('.trace-lane-path')).toHaveLength(modelList.querySelectorAll('li').length);
  const models = within(modelList);
  // Video tab defaults: every video model, including both voice models.
  for (const name of ['EfficientNet-B4', 'Community Forensics', 'CNNDetection', 'AASIST', 'LFCC-LCNN', 'SOFTNet']) {
    expect(models.getByText(name)).toBeTruthy();
  }
  expect(screen.queryByRole('button', {name: 'Open case assistant'})).toBeNull();

  finish({...report, analysis_id: 'case-123'});
  await waitFor(() => expect(push).toHaveBeenCalledWith('/analyses/case-123/'));
  expect(analyze).toHaveBeenCalledWith(file, 'token', {mediaTab: 'video', tasks: ['face_manipulation', 'synthetic_video', 'audio_spoof'],
    detectors: ['face', 'micro_expression', 'scene', 'gan_artifacts', 'speech', 'vocoder_artifacts']});
  // The inline report is skipped; the workspace is the result view.
  expect(screen.queryByRole('button', {name: 'New screening'})).toBeNull();
});
it('rejects oversized uploads before calling the API',()=>{
  render(<Screening/>);const file=new File(['a'],'large.wav',{type:'audio/wav'});Object.defineProperty(file,'size',{value:101*1024*1024});
    fireEvent.change(screen.getByLabelText('Choose media file'),{target:{files:[file]}});
    fireEvent.click(screen.getByRole('button',{name:/Analyze file/}));
  expect(screen.getByRole('alert').textContent).toContain('100 MB');expect(analyze).not.toHaveBeenCalled();
});
it('expires the session on unauthorized analysis',async()=>{
  analyze.mockRejectedValue(new Error('SESSION_EXPIRED'));render(<Screening/>);
    fireEvent.change(screen.getByLabelText('Choose media file'),{target:{files:[new File(['a'],'x.wav',{type:'audio/wav'})]}});
    fireEvent.click(screen.getByRole('button',{name:/Analyze file/}));await waitFor(()=>expect(expire).toHaveBeenCalled());
});
it('renders model output as text rather than HTML',()=>{
  render(<ReportView report={{...report,summary:'<img src=x onerror=alert(1)>'}} onReset={()=>{}}/>);
  fireEvent.click(screen.getByRole('radio',{name:'Technical details'}));
  expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();expect(document.querySelector('.report img')).toBeNull();
});
it('shows detector model scores without a composite confidence',()=>{
  render(<ReportView report={{...report,overall_synthetic_confidence:.1734,components:[{...report.components[0],status:'functional',synthetic_confidence:.346697}]}} onReset={()=>{}}/>);
  expect(screen.queryByText('17.3%')).toBeNull();
  fireEvent.click(screen.getByRole('radio',{name:'Technical details'}));
  expect(screen.getByText('0.347')).toBeTruthy();
  expect(screen.getByText(/No cross-detector average/)).toBeTruthy();
});
it('defaults to a plain-language overview and lets technical users switch detail levels',()=>{
  const signal={component:'audio' as const,code:'ELEVATED_SPOOF_SCORE',description:'Technical description',severity:'medium'};
  render(<ReportView report={{...report,components:[{...report.components[0],status:'functional',raw_score:.62,anomalies:[signal]}],anomalies:[signal]}} onReset={()=>{}}/>);
  expect((screen.getByRole('radio',{name:'Overview'}) as HTMLInputElement).checked).toBe(true);
  expect(screen.getByText('Advisory screening · requires qualified review')).toBeTruthy();
  expect(screen.getByRole('heading',{name:/detectors? met the decision rule$/})).toBeTruthy();
  expect(screen.getByText('Flagged for review')).toBeTruthy();
  expect(screen.getByRole('heading',{name:'Findings'})).toBeTruthy();
  expect(screen.queryByText('Technical description')).toBeNull();
  fireEvent.click(screen.getByRole('radio',{name:'Technical details'}));
  expect((screen.getByRole('radio',{name:'Technical details'}) as HTMLInputElement).checked).toBe(true);
  expect(screen.getByText('Technical description')).toBeTruthy();
});

it('excludes inapplicable checks from completeness without certifying authenticity',()=>{
  render(<ReportView report={{...report,components:[{...report.components[0],status:'functional',raw_score:.2,threshold:.5},{...report.components[0],component:'video',task:'face_manipulation',status:'not_applicable'}]}} onReset={()=>{}}/>);
  expect(screen.getByRole('heading',{name:'No detector met its decision rule'})).toBeTruthy();
  expect(screen.getByText(/This does not establish authenticity/)).toBeTruthy();
  expect(screen.getByText('Not applicable')).toBeTruthy();
});

it('does not present a partial or missing-score screening as an unflagged result',()=>{
  const view=render(<ReportView report={{...report,components:[{...report.components[0],status:'functional',raw_score:.2},{...report.components[0],status:'error'}]}} onReset={()=>{}}/>);
  expect(screen.getByRole('heading',{name:'Screening incomplete'})).toBeTruthy();
  view.rerender(<ReportView report={{...report,components:[{...report.components[0],status:'functional'}]}} onReset={()=>{}}/>);
  expect(screen.getByRole('heading',{name:'Screening incomplete'})).toBeTruthy();
});

it('preserves flagged frames below the detector average and distinguishes coverage warnings',()=>{
  const signal={component:'video' as const,code:'ELEVATED_FRAME_SCORE',description:'A sampled frame met the rule.',severity:'medium'};
  const view=render(<ReportView report={{...report,components:[{...report.components[0],component:'video',task:'face_manipulation',status:'functional',raw_score:.2,threshold:.5,anomalies:[signal]}],anomalies:[signal]}} onReset={()=>{}}/>);
  expect(screen.getByRole('heading',{name:/detectors? met the decision rule$/})).toBeTruthy();
  const coverage={...signal,code:'LIMITED_FACE_COVERAGE',description:'Only a few usable faces.'};
  view.rerender(<ReportView report={{...report,components:[{...report.components[0],component:'video',task:'face_manipulation',status:'functional',raw_score:.2,threshold:.5,anomalies:[coverage]}],anomalies:[coverage]}} onReset={()=>{}}/>);
  expect(screen.getByRole('heading',{name:'Limited screening coverage'})).toBeTruthy();
  expect(screen.queryByRole('heading',{name:/detectors? met the decision rule$/})).toBeNull();
});

it('keeps metadata warnings out of the manipulation assessment and retains technical evidence',()=>{
  const warning={component:'media',code:'METADATA_WARNING',description:'Metadata read warning',severity:'low'};
  render(<ReportView report={{...report,components:[{...report.components[0],status:'functional',raw_score:.2,threshold:.5,limitations:['Limited to the analyzed speech window.'],samples:[{start_time:0,end_time:4.0375,raw_score:.2,raw_logits:[-.2,.7]}]}],anomalies:[warning]}} onReset={()=>{}}/>);
  expect(screen.getByRole('heading',{name:'No detector met its decision rule'})).toBeTruthy();
  expect(screen.queryByText('Metadata read warning')).toBeNull();
  fireEvent.click(screen.getByRole('radio',{name:'Technical details'}));
  expect(screen.getByText('Metadata read warning')).toBeTruthy();
  expect(screen.getByText('Limited to the analyzed speech window.')).toBeTruthy();
  expect(screen.getByRole('columnheader',{name:'Raw logits',hidden:true})).toBeTruthy();
  expect(screen.getByText('-0.2, 0.7')).toBeTruthy();
  expect(screen.getByText('Development rule')).toBeTruthy();
});

it('does not infer an unflagged assessment from a score without a decision threshold',()=>{
  render(<ReportView report={{...report,components:[{...report.components[0],status:'functional',raw_score:.2,threshold:null}]}} onReset={()=>{}}/>);
  expect(screen.getByRole('heading',{name:'Screening incomplete'})).toBeTruthy();
  expect(screen.getByText('Score only')).toBeTruthy();
  expect(screen.queryByRole('heading',{name:'No detector met its decision rule'})).toBeNull();
});

it('labels placeholder detector results as demonstrations',()=>{
  render(<ReportView report={{...report,components:[{...report.components[0],status:'stub',synthetic_confidence:.1}]}} onReset={()=>{}}/>);
  expect(screen.getByRole('heading',{name:'Demonstration results'})).toBeTruthy();
  expect(screen.queryByRole('heading',{name:'No detector met its decision rule'})).toBeNull();
});
it('sends an analyst with a draft to the case report editor to create the report',()=>{
  authState.token='token';authState.role='analyst';
  render(<ReportView report={{...report,analysis_id:'case-1'}} onReset={()=>{}}/>);
  expect(screen.getByRole('link',{name:'Create report'}).getAttribute('href')).toBe('/analyses/case-1/review');
  expect(screen.queryByRole('button',{name:/review/i})).toBeNull();
});
it('lets the investigator recreate a created report',async()=>{
  authState.token='token';authState.role='analyst';reopenCaseReport.mockResolvedValue({});
  render(<ReportView report={{...report,analysis_id:'case-1',workflow_status:'reviewed'}} onReset={()=>{}}/>);
  fireEvent.click(screen.getByRole('button',{name:'Recreate report'}));
  await waitFor(()=>expect(push).toHaveBeenCalledWith('/analyses/case-1/review'));
  expect(reopenCaseReport).toHaveBeenCalledWith('case-1','token');
});
it('offers the PDF only once the report is created',async()=>{
  for(const status of ['draft','submitted','in_review'] as const){
    const view=render(<ReportView report={{...report,workflow_status:status}} onReset={()=>{}}/>);
    expect(screen.queryByRole('button',{name:'Download PDF'})).toBeNull();
    view.unmount();
  }
  getCaseReport.mockResolvedValue({current:{investigator_assessment:{origin:'human',text:'Reviewed sample audio.'}},revisions:[]});
  render(<ReportView report={{...report,analysis_id:'case-1',workflow_status:'reviewed'}} onReset={()=>{}}/>);
  expect(screen.getByText('Report created')).toBeTruthy();
  const link = await screen.findByRole('link',{name:'Download PDF'});
  expect(link.getAttribute('download')).toBe('deeptrace-screening-test.pdf');
  expect(URL.createObjectURL).toHaveBeenCalledOnce();
  const blob=vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob;
  expect(blob.type).toBe('application/pdf');
  expect(await blob.text()).toMatch(/^%PDF-1\.4/);
  expect(await blob.text()).toContain('Reviewed sample audio.');
});

it('shows the saved report as the exact PDF the download produces',async()=>{
  render(<ReportView report={{...report,workflow_status:'reviewed'}} pdf onReset={()=>{}}/>);
  const frame=await screen.findByTitle(/^Report PDF/);
  expect(frame.tagName).toBe('IFRAME');
  const blob=vi.mocked(URL.createObjectURL).mock.calls.at(-1)![0] as Blob;
  expect(await blob.text()).toMatch(/^%PDF-1\.4/);
  // The web overview is replaced by the PDF, not shown next to it.
  expect(screen.queryByRole('radio',{name:'Overview'})).toBeNull();
});

const modelInfo={video_model:'efficientnetb4',video_configured:true,scene_model:'community_forensics',scene_configured:false,audio_model:'aasist',audio_configured:true,
  supplementary_methods:[{task:'GAN artifacts (video)',model:'CNNDetection ResNet-50',configured:true,kind:'detector' as const},{task:'Vocoder artifacts (audio)',model:'LFCC-LCNN (ASVspoof DF)',configured:true,kind:'detector' as const}],
  decision_threshold:.5,calibration_version:null,preprocessing:{video:'',audio:''},limitation:'',note:''};
it('lists only the models that answer the selected audio question',async()=>{
  getModelInfo.mockResolvedValue(modelInfo);analyze.mockReturnValue(new Promise(()=>{}));render(<Screening/>);
  await waitFor(()=>expect(getModelInfo).toHaveBeenCalled());
  fireEvent.change(screen.getByLabelText('Choose media file'),{target:{files:[new File(['a'],'x.wav',{type:'audio/wav'})]}});
  fireEvent.click(screen.getByRole('button',{name:/Analyze file/}));
  const list = within(await screen.findByRole('list', {name: 'Configured models'}));
  expect(list.getByText('AASIST').textContent).toBe('AASIST');
  expect(list.getByText('LFCC-LCNN').textContent).toBe('LFCC-LCNN');
  expect(list.queryByText('EfficientNet-B4')).toBeNull();
  expect(list.queryByText('CNNDetection')).toBeNull();
  expect(list.queryByText('Community Forensics')).toBeNull();
});
it('names the selected models by default when model information is unavailable',async()=>{
  analyze.mockReturnValue(new Promise(()=>{}));render(<Screening/>);
  fireEvent.change(screen.getByLabelText('Choose media file'),{target:{files:[new File(['a'],'x.wav',{type:'audio/wav'})]}});
  fireEvent.click(screen.getByRole('button',{name:/Analyze file/}));
  await screen.findByRole('status');
  const list=within(screen.getByRole('list',{name:'Configured models'}));
  expect(list.getByText('AASIST')).toBeTruthy();
  expect(list.getByText('LFCC-LCNN')).toBeTruthy();
});

it('switches accepted file types and model cards with the tab',()=>{
  render(<Screening/>);
  const input=()=>screen.getByLabelText('Choose media file') as HTMLInputElement;
  expect(input().accept).toContain('.wav');
  expect(input().accept).not.toContain('.mp4');
  for(const name of [/AASIST/,/LFCC-LCNN/]) expect((screen.getByRole('checkbox',{name}) as HTMLInputElement).checked).toBe(true);
  expect(screen.queryByRole('checkbox',{name: /EfficientNet-B4/})).toBeNull();
  fireEvent.click(screen.getByRole('radio',{name:'Video'}));
  expect(input().accept).toContain('.mp4');
  expect(input().accept).not.toContain('.wav');
  expect(screen.getByText('MP4, MOV, AVI')).toBeTruthy();
  for(const name of [/EfficientNet-B4/,/SOFTNet/,/Community Forensics/,/CNNDetection/,/AASIST/,/LFCC-LCNN/])
    expect((screen.getByRole('checkbox',{name}) as HTMLInputElement).checked).toBe(true);
  expect(screen.getByText(/Deepfake detection: face swaps and face edits/)).toBeTruthy();
  fireEvent.click(screen.getByRole('radio',{name:'Image'}));
  expect(input().accept).toContain('.png');
  expect(input().accept).not.toContain('.mp4');
  expect(screen.getByText('JPG, PNG, WEBP')).toBeTruthy();
  for(const name of [/EfficientNet-B4/,/Community Forensics/,/CNNDetection/])
    expect((screen.getByRole('checkbox',{name}) as HTMLInputElement).checked).toBe(true);
  // A still has no motion and no voice.
  for(const name of [/SOFTNet/,/AASIST/,/LFCC-LCNN/]) expect(screen.queryByRole('checkbox',{name})).toBeNull();
  expect(screen.getAllByText(/Is the image synthetic\?/).length).toBeGreaterThan(0);
});
it('screens an image with the image models and previews it',async()=>{
  analyze.mockResolvedValue({...report,media:{...report.media,filename:'still.png',media_kind:'image'}});
  render(<Screening/>);
  fireEvent.click(screen.getByRole('radio',{name:'Image'}));
  const file=new File(['i'],'still.png',{type:'image/png'});
  fireEvent.change(screen.getByLabelText('Choose media file'),{target:{files:[file]}});
  expect(screen.getByText('IMG')).toBeTruthy();
  expect(screen.getByRole('img',{name:'Preview of still.png'})).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox',{name: /CNNDetection/}));
  fireEvent.click(screen.getByRole('button',{name:/Analyze file/}));
  await waitFor(()=>expect(analyze).toHaveBeenCalledWith(file,null,{mediaTab:'image',tasks:['face_manipulation','synthetic_video'],detectors:['face','scene']}));
});
it('routes images to the Image tab and refuses unsupported stills',()=>{
  render(<Screening/>);
  fireEvent.change(screen.getByLabelText('Choose media file'),{target:{files:[new File(['i'],'still.jpg',{type:''})]}});
  expect(screen.getByRole('alert').textContent).toContain('This is an image file. Use the Image tab');
  fireEvent.click(screen.getByRole('radio',{name:'Image'}));
  fireEvent.change(screen.getByLabelText('Choose media file'),{target:{files:[new File(['g'],'anim.gif',{type:'image/gif'})]}});
  expect(screen.getByRole('alert').textContent).toContain('Choose a JPG, PNG, WEBP file');
});
it('disables submit when no model is selected',()=>{
  render(<Screening/>);
  fireEvent.change(screen.getByLabelText('Choose media file'),{target:{files:[new File(['a'],'x.wav',{type:'audio/wav'})]}});
  const submit=screen.getByRole('button',{name:/Analyze file/}) as HTMLButtonElement;
  expect(submit.disabled).toBe(false);
  fireEvent.click(screen.getByRole('checkbox',{name: /AASIST/}));
  fireEvent.click(screen.getByRole('checkbox',{name: /LFCC-LCNN/}));
  expect(submit.disabled).toBe(true);
  expect(screen.getByText('Select at least one model.')).toBeTruthy();
});
it('sends the tab, the chosen models and the questions they answer',async()=>{
  analyze.mockResolvedValue({...report,media:{...report.media,filename:'clip.mp4',media_kind:'video'}});
  render(<Screening/>);
  fireEvent.click(screen.getByRole('radio',{name:'Video'}));
  const file=new File(['v'],'clip.mp4',{type:'video/mp4'});
  fireEvent.change(screen.getByLabelText('Choose media file'),{target:{files:[file]}});
  fireEvent.click(screen.getByRole('checkbox',{name: /Community Forensics/}));
  fireEvent.click(screen.getByRole('checkbox',{name: /CNNDetection/}));
  fireEvent.click(screen.getByRole('checkbox',{name: /SOFTNet/}));
  fireEvent.click(screen.getByRole('button',{name:/Analyze file/}));
  await waitFor(()=>expect(analyze).toHaveBeenCalledWith(file,null,{mediaTab:'video',tasks:['face_manipulation','audio_spoof'],detectors:['face','speech','vocoder_artifacts']}));
});
it('disables models the backend reports as not configured',async()=>{
  getModelInfo.mockResolvedValue(modelInfo);render(<Screening/>);
  fireEvent.click(screen.getByRole('radio',{name:'Video'}));
  const scene=await screen.findByRole('checkbox',{name: /Community Forensics/}) as HTMLInputElement;
  await waitFor(()=>expect(scene.disabled).toBe(true));
  expect(scene.checked).toBe(false);
  expect(screen.getAllByText('Not configured').length).toBeGreaterThan(0);
});
it('rejects a file chosen in the wrong tab',()=>{
  render(<Screening/>);
  fireEvent.change(screen.getByLabelText('Choose media file'),{target:{files:[new File(['v'],'clip.mp4',{type:'video/mp4'})]}});
  expect(screen.getByRole('alert').textContent).toContain('Use the Video tab');
  expect((screen.getByRole('button',{name:/Analyze file/}) as HTMLButtonElement).disabled).toBe(true);
});
it('groups results by question and lists questions that were not screened',()=>{
  render(<ReportView report={{...report,media:{...report.media,media_kind:'video'},
    components:[{...report.components[0],component:'video',task:'face_manipulation',status:'functional',raw_score:.2,threshold:.5}],
    screening:{media_tab:'video',tasks_requested:['face_manipulation'],tasks_not_screened:['synthetic_video','audio_spoof'],detectors_by_task:{face_manipulation:['deepfakebench_efficientnet_b4']}}}} onReset={()=>{}}/>);
  expect(screen.getByRole('region',{name:"Was a real person's face swapped or edited?"})).toBeTruthy();
  const missing=within(screen.getByRole('region',{name:'Not screened'}));
  // Listed by model, not by question.
  for (const name of ['Community Forensics', 'CNNDetection', 'AASIST', 'LFCC-LCNN']) expect(missing.getByText(name)).toBeTruthy();
  expect(missing.queryByText(/Is the scene synthetic\?/)).toBeNull();
  expect(screen.getByText(/Only the selected models ran/)).toBeTruthy();
});

it('draws the audio analysis stage under the player, with one lane per model', async () => {
  analyze.mockReturnValue(new Promise<Report>(() => undefined));
  render(<Screening/>);
  fireEvent.change(screen.getByLabelText('Choose media file'), {target: {files: [new File(['a'], 'voice.wav', {type: 'audio/wav'})]}});
  fireEvent.click(screen.getByRole('button', {name: 'Analyze file'}));
  const status = await screen.findByRole('status');
  expect(status.textContent).toContain('Analyzing file');
  expect(status.closest('.audio-scan-stage')).toBeTruthy();
  expect(status.querySelectorAll('.trace-lane-path').length).toBe(status.querySelectorAll('.model-trace-labels li').length);
  expect(status.querySelectorAll('.trace-lane-path').length).toBeGreaterThan(0);
});
it('stops preview playback that starts as the file is chosen, but not later playback',()=>{
  const now=vi.spyOn(performance,'now').mockReturnValue(1000);
  const pause=vi.spyOn(HTMLMediaElement.prototype,'pause').mockImplementation(()=>{});
  const {container}=render(<Screening/>);
  fireEvent.change(screen.getByLabelText('Choose media file'),{target:{files:[new File(['a'],'clip.wav',{type:'audio/wav'})]}});
  const player=container.querySelector('audio')!;
  now.mockReturnValue(1200);fireEvent.play(player);
  expect(pause).toHaveBeenCalledTimes(1);
  now.mockReturnValue(2500);fireEvent.play(player);
  expect(pause).toHaveBeenCalledTimes(1);
  now.mockRestore();pause.mockRestore();
});
