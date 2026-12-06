'use client';
import {useState} from 'react';
import {formatBytes, type ForensicCheck, type ForensicFinding} from '../lib/api';
import {clock} from '../lib/workflow';
import {flaggedFirst} from '../lib/report-presentation';
import {FrameStrip} from './workspace/frame-thumbs';
import {SubNav, SubSplit, type SubNavTone} from './workspace/sub-nav';

/** Fixed copy (docs/forensics.md, C8). Always shown with the panel. */
export const INTERPRETATION_NOTE = 'These forensic facts support human review. None of them alone establishes that media is genuine or manipulated. Metadata and file structure can be stripped or edited.';

const ORDER: ForensicCheck['check_id'][] = ['provenance', 'file_facts', 'structure', 'integrity', 'audio_continuity'];
const STATUS: Record<ForensicCheck['status'], string> = {
  measured: 'Measured', unavailable: 'Tool unavailable', error: 'Check failed', not_applicable: 'Not applicable',
};
const ZERO_DATE = /^0000:00:00/;

type Facts = ForensicCheck['facts'];

function value(item: string | number | boolean | null) {
  if (item === null || item === '') return '—';
  if (typeof item === 'boolean') return item ? 'Yes' : 'No';
  if (typeof item === 'string' && ZERO_DATE.test(item)) return 'Empty (zeroed)';
  return String(item);
}

const str = (facts: Facts, key: string) => (facts[key] == null || facts[key] === '' ? null : String(facts[key]));

/** One line per check so the panel can be scanned without opening anything. */
function headline(check: ForensicCheck): string {
  const f = check.facts;
  if (check.status !== 'measured') return check.limitations[0] ?? STATUS[check.status];
  const parts: (string | null)[] = [];
  switch (check.check_id) {
    case 'provenance':
      if (f.credentials !== 'present') return 'No Content Credentials in the file';
      parts.push('Credentials present',
        f.signature_valid === true ? 'signature valid' : f.signature_valid === false ? 'signature invalid' : null,
        str(f, 'issuer') && `issuer ${str(f, 'issuer')}`,
        f.ai_source_declared === true ? 'Generator declared' : null);
      break;
    case 'file_facts': {
      const codecs = [str(f, 'video_codec') ?? str(f, 'image_codec'), str(f, 'audio_codec')].filter(Boolean).join(' / ');
      parts.push(str(f, 'resolution'), typeof f.frame_rate === 'number' ? `${f.frame_rate} fps` : null, codecs || null,
        typeof f.duration_seconds === 'number' ? `${f.duration_seconds} s` : null,
        str(f, 'encoder') && `encoder ${str(f, 'encoder')}`,
        f.camera_metadata_present === false ? 'no camera metadata' : null);
      break;
    }
    case 'structure':
      parts.push(str(f, 'layout'), str(f, 'match_1')?.replace(/^structure consistent with:\s*/i, '≈ ') ?? null);
      break;
    case 'integrity': {
      const hash = str(f, 'sha256');
      parts.push(hash && `SHA-256 ${hash.slice(0, 10)}…${hash.slice(-6)}`, typeof f.size_bytes === 'number' ? formatBytes(f.size_bytes) : null);
      break;
    }
    case 'audio_continuity':
      parts.push(typeof f.abrupt_changes === 'number' ? `${f.abrupt_changes} abrupt noise-floor change${f.abrupt_changes === 1 ? '' : 's'}` : null,
        typeof f.analyzed_seconds === 'number' ? `${f.analyzed_seconds} s analysed` : null);
      break;
  }
  const line = parts.filter(Boolean).join(' · ');
  if (line) return line;
  return Object.entries(f).slice(0, 3).map(([key, item]) => `${key.replaceAll('_', ' ')} ${value(item)}`).join(' · ') || STATUS[check.status];
}

function NoticeTime({finding, onSeek}: {finding: ForensicFinding; onSeek?: (time: number) => void}) {
  if (typeof finding.time_seconds !== 'number') return null;
  const time = finding.time_seconds;
  return onSeek
    ? <button type="button" className="fx-time" onClick={() => onSeek(time)} aria-label={`Go to ${clock(time)}`}>{clock(time)}</button>
    : <span className="fx-time">{clock(time)}</span>;
}

/** The measured change a timed notice reports, e.g. "+16.7 dB" from "… at 0:05.0 (+16.7 dB)." */
function measurement(text: string) {
  return /\(([^()]+)\)\.?$/.exec(text)?.[1] ?? 'notice';
}

function hasLeads(check: ForensicCheck) {
  return check.check_id !== 'file_facts' && check.findings.length > 0;
}

export function forensicLeadCount(checks: ForensicCheck[] | null | undefined) {
  return (checks ?? []).reduce((total, check) => hasLeads(check) ? total + check.findings.length : total, 0);
}

type RowProps = {check: ForensicCheck; onSeek?: (time: number) => void; thumbs?: Record<string, string>; video: boolean};

/** `card`: shown beside the sub-navbar, which already names the check and shows its dot, so both are hidden here. */
function CheckHead({check, card = false}: {check: ForensicCheck; card?: boolean}) {
  return <>
    {!card && <span className="fx-dot" aria-hidden="true"/>}
    <span className="fx-check-main">
      <h3 id={`forensic-${check.check_id}`} className={card ? 'visually-hidden' : undefined}>{check.title}</h3>
      <span className="fx-headline">{headline(check)}</span>
    </span>
    <span className="fx-check-meta">
      <span className="fx-state">{STATUS[check.status]}</span>
    </span>
  </>;
}

function CheckBody({check, onSeek, thumbs, video}: RowProps) {
  const facts = Object.entries(check.facts);
  const timed = check.findings.filter(item => typeof item.time_seconds === 'number');
  return <div className="fx-check-body">
    {onSeek && !!timed.length && <FrameStrip
      ariaLabel={`${check.title} moments`}
      video={video}
      thumbs={thumbs ?? {}}
      items={timed.map((item, index) => ({
        key: `${item.code}-${index}`, time: item.time_seconds ?? 0, value: measurement(item.text), tone: 'lead' as const,
        label: `${check.title} notice at ${clock(item.time_seconds ?? 0)}: ${item.text}`,
        onOpen: () => onSeek(item.time_seconds ?? 0),
      }))}
    />}
    {!!check.findings.length && <ul className="fx-notices" aria-label={`${check.title} notices`}>
      {check.findings.map((finding, index) => <li key={`${finding.code}-${index}`}>
        <NoticeTime finding={finding} onSeek={onSeek}/>
        <span className="forensic-chip">{finding.text}</span>
      </li>)}
    </ul>}
    {!!facts.length && <dl className="fx-props">
      {facts.map(([key, item]) => <div key={key} className={key === 'sha256' || String(item ?? '').length > 40 ? 'fx-wide' : undefined}>
        <dt>{key.replaceAll('_', ' ')}</dt><dd>{value(item)}</dd>
      </div>)}
    </dl>}
    <div className="fx-about">
      <p>{check.tool} · {check.version} · not a validated classifier</p>
      {!!check.limitations.length && <ul>{check.limitations.map(line => <li key={line}>{line}</li>)}</ul>}
    </div>
  </div>;
}

const rowClass = (check: ForensicCheck) => `fx-check fx-${check.status}${check.check_id === 'file_facts' ? ' fx-file-facts' : hasLeads(check) ? ' fx-has-leads' : ''}`;

/** Report view: every check starts collapsed; checks with leads stay highlighted so they are easy to spot. */
function CheckRow(props: RowProps) {
  return <details className={rowClass(props.check)}>
    <summary><CheckHead check={props.check}/></summary>
    <CheckBody {...props}/>
  </details>;
}

/** Workspace view: the one check chosen in the sub-navbar, always open, as a boxed card. */
export function CheckCard(props: RowProps & {id?: string}) {
  return <article className={`${rowClass(props.check)} fx-card`} id={props.id} aria-labelledby={`forensic-${props.check.check_id}`}>
    <header className="fx-card-head"><CheckHead check={props.check} card/></header>
    <CheckBody {...props}/>
  </article>;
}

function tone(check: ForensicCheck): SubNavTone {
  if (hasLeads(check)) return 'lead';
  return check.status === 'measured' ? 'ok' : 'muted';
}

/**
 * Non-AI facts about the file, shown next to (never merged with) detector results. Findings are neutral
 * notices for a human reviewer: there is deliberately no flagged/red state and no score.
 * Compact by design: a leads list, one headline per check, and the full property table on demand.
 */
export function ForensicEvidence({checks, mediaKind, onSeek, thumbs, tabs = false}: {
  checks?: ForensicCheck[] | null; mediaKind: string; onSeek?: (time: number) => void;
  /** Workspace: a sub-navbar of checks with one open at a time. Default (report): a collapsed list. */
  tabs?: boolean;
  /** Frame thumbnails keyed by time (workspace only), for checks tied to a moment. */
  thumbs?: Record<string, string>;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  if (!checks) return null;
  const sorted = flaggedFirst(ORDER.map(id => checks.find(check => check.check_id === id)).filter((check): check is ForensicCheck => !!check), hasLeads);
  const video = mediaKind === 'video' || mediaKind === 'image';
  const leadCount = forensicLeadCount(sorted);

  return <section className="fx-panel" aria-labelledby="forensic-evidence-title">
    {tabs ? <>
      <h2 id="forensic-evidence-title" className="visually-hidden">Forensic evidence</h2>
    </> : <header className="fx-head">
      <h2 id="forensic-evidence-title">Forensic evidence</h2>
      {leadCount > 0 && <span className="fx-tag"><b className="fx-lead-total">{leadCount} lead{leadCount === 1 ? '' : 's'} to check</b></span>}
    </header>}

    {!sorted.length ? <p className="report-empty">No forensic checks were recorded for this report.</p>
      : tabs ? (() => {
        // Open the chosen check, else the first one with leads, else the first.
        const current = sorted.find(check => check.check_id === picked) ?? sorted.find(hasLeads) ?? sorted[0];
        return <SubSplit nav={<SubNav label="Choose a forensic check" controls="fx-card-body" active={current.check_id} onSelect={setPicked}
          items={sorted.map(check => ({key: check.check_id, label: check.title, tone: tone(check),
            badge: check.findings.length ? String(check.findings.length) : undefined,
            badgeLabel: check.findings.length ? `${check.findings.length} ${check.check_id === 'file_facts' ? 'note' : 'notice'}${check.findings.length === 1 ? '' : 's'}` : undefined,
            title: `${check.title} · ${STATUS[check.status]}`}))}/>}>
          <CheckCard id="fx-card-body" check={current} onSeek={onSeek} thumbs={thumbs} video={video}/>
        </SubSplit>;
      })()
      : <div className="fx-checks">{sorted.map(check => <CheckRow key={check.check_id} check={check} onSeek={onSeek} thumbs={thumbs} video={video}/>)}</div>}
  </section>;
}
