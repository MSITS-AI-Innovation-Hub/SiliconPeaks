'use client';
import {Fragment, type ReactNode} from 'react';
import type {Block, DocSection, ReportDocumentModel} from '../lib/report-document';

const LIMITATION_GROUPS = [
  {
    title: 'Screening scores',
    lines: [
      ['A low score does not establish authenticity; a high score does not establish manipulation.',
        'Flags identify material for review. Screening alone cannot determine whether a recording is genuine or altered.'],
      ['Model softmax scores and their mean are uncalibrated, not probabilities that evidence is fake.',
        null],
    ],
  },
  {
    title: 'File history and custody',
    lines: [
      ['Source device, original-recording status, acquisition history, and asserted events were not verified.',
        'The source device, the original recording, how the file was obtained, and the events it depicts were unverified.'],
      ['SHA-256 identifies the received file bytes only; it does not establish provenance or chain of custody.',
        'The SHA-256 hash identifies the file received. Verifying its origin and custody requires separate records.'],
      ['No forensic certification, chain-of-custody tracking, or LEVA/SWGDE endorsement is provided.',
        'This report provides no forensic certification, custody tracking, or LEVA or SWGDE endorsement.'],
    ],
  },
  {
    title: 'Additional checks',
    lines: [
      ['Supplementary eye, motion, frequency, compression-grid, mel and low-energy measurements support review; they do not establish manipulation. Optional micro-expression spotting identifies candidate movement intervals, not emotion or deception. Exact GAN/vocoder attribution and compression-history reconstruction are not provided.',
        'Image and audio checks support review. They cannot establish manipulation, identify the exact generation tool, or reconstruct compression history. Facial movement checks can locate brief movements. They cannot infer emotion or deception.'],
    ],
  },
] as const;

function limitationsPreview(items: string[]) {
  const remaining = new Set(items.map(line => line.trim()).filter(Boolean));
  const groups: {title: string; notes: string[]}[] = LIMITATION_GROUPS.flatMap(({title, lines}) => {
    const notes = lines.flatMap(([original, plain]) => remaining.delete(original) && plain ? [plain] : []);
    return notes.length ? [{title, notes}] : [];
  });
  if (!groups.length) return null;
  if (remaining.size) groups.push({title: 'Other limitations', notes: [...remaining]});
  return <div className="report-limits">{groups.map(({title, notes}) => <div key={title}>
    <h4>{title}</h4>
    {notes.map(note => <p key={note}>{note}</p>)}
  </div>)}</div>;
}

/**
 * The report document on screen: the same sections and blocks, in the same order, as the PDF
 * One section per heading and one disclosure per appendix.
 */
export function ReportDocumentView({model, editable = false, renderSlot, sectionExtra, onSeek, cover}: {
  model: ReportDocumentModel;
  editable?: boolean;
  /** Investigator text for a slot; it must show what the PDF prints, plus editing affordances when editable. */
  renderSlot: (slot: Extract<Block, {kind: 'slot'}>, section: DocSection) => ReactNode;
  /** Editor-only content after a section heading (guidance, required marker). Not part of the PDF. */
  sectionExtra?: (section: DocSection) => ReactNode;
  cover?: ReactNode;
  onSeek?: (time: number) => void;
}) {
  const blocks = (section: DocSection) => section.blocks.map((block, index) => <Fragment key={index}>{renderBlock(block, section)}</Fragment>);

  function renderBlock(block: Block, section: DocSection): ReactNode {
    switch (block.kind) {
      case 'fields':
        if (!block.items.length) return null;
        return <dl className="report-doc-facts">{block.items.map((item, index) => <Fragment key={index}>
          <dt>{item.label}</dt><dd className={item.mono ? 'report-doc-hash' : undefined}>{item.value}</dd>
        </Fragment>)}</dl>;
      case 'facts':
        if (!block.items.length) return null;
        return <dl className="report-doc-grid">{block.items.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>;
      case 'table': {
        if (!block.rows.length) return null;
        const total = block.widths.reduce((sum, value) => sum + value, 0);
        return <div className="report-doc-table-wrap"><table className="report-doc-table">
          <colgroup>{block.widths.map((value, index) => <col key={index} style={{width: `${(value / total * 100).toFixed(2)}%`}}/>)}</colgroup>
          <thead><tr>{block.headers.map(header => <th key={header} scope="col">{header}</th>)}</tr></thead>
          <tbody>{block.rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, index) => {
            const content = cell.bold ? <strong>{cell.text}</strong> : cell.text;
            return <td key={index} className={[cell.mono && 'report-doc-mono', cell.muted && 'report-doc-muted'].filter(Boolean).join(' ') || undefined}>
              {cell.seek != null && onSeek
                ? <button type="button" className="text-button" onClick={() => onSeek(cell.seek!)} aria-label={`Show ${cell.text}`}>{content}</button>
                : content}
            </td>;
          })}</tr>)}</tbody>
        </table></div>;
      }
      case 'text':
        return <p className={`report-doc-para${block.tone ? ' ' + block.tone : ''}`}>{block.text}</p>;
      case 'bullets':
        if (section.id === 'limitations') {
          const limitations = limitationsPreview(block.items);
          if (limitations) return limitations;
        }
        return block.items.length ? <ul className="report-doc-bullets">{block.items.map((item, index) => <li key={index}>{item}</li>)}</ul> : null;
      case 'subheading':
        return <h5 className="report-doc-subheading">{block.text}</h5>;
      case 'references':
        return <ol className="report-doc-references">{block.items.map(item => <li key={item.number} value={item.number}>
          <span>[{item.number}]</span><span>{item.text}{item.url && <> <a href={item.url} target="_blank" rel="noopener noreferrer">{item.url}</a></>}</span>
        </li>)}</ol>;
      case 'slot':
        return renderSlot(block, section);
    }
  }

  // Appendices: the appendix title and its sections share one card.
  const groups: {head: DocSection | null; sections: DocSection[]}[] = [];
  for (const section of model.sections) {
    if (section.level === 'appendix') groups.push({head: section, sections: []});
    else if (groups.length && groups[groups.length - 1].head) groups[groups.length - 1].sections.push(section);
    else groups.push({head: null, sections: [section]});
  }

  return <>
    {cover ?? <header className="report-doc-title">
      <span className="report-doc-brand">{model.cover.brand}</span>
      <h2>{model.cover.title}</h2>
      <p className="report-doc-cover-meta">{model.cover.subtitle}<br/>Case {model.cover.caseId}<br/>{model.cover.generated}<br/>{model.cover.status}</p>
      <div className="report-doc-lead">
        <p className="report-doc-lead-title">{model.lead.title}</p>
        <p>{model.lead.summary}</p>
      </div>
    </header>}
    {groups.map(group => group.head
      ? <details key={group.head.id} id={`report-section-${group.head.id}`} className="report-doc-appendix">
          <summary>{group.head.title}</summary>
          {blocks(group.head)}
          {group.sections.map(section => <section key={section.id} id={`report-section-${section.id}`} className="report-doc-section" aria-label={section.title}>
            <header className="report-doc-heading level-1"><h4>{section.title}</h4></header>
            {blocks(section)}
          </section>)}
        </details>
      : group.sections.map(section => <section key={section.id} id={`report-section-${section.id}`}
          className={`report-doc-section${section.level === 'minor' ? ' minor' : ''}${editable ? '' : ' read-only'}`}
          aria-label={section.outline?.title ?? section.title}>
          <header className={`report-doc-heading level-${section.level === 'minor' ? 2 : 1}`}><h3>{section.title}</h3>{sectionExtra?.(section)}</header>
          {blocks(section)}
        </section>))}
  </>;
}
