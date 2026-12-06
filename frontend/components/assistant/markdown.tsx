'use client';
import {Fragment, type ReactNode} from 'react';

/**
 * A small Markdown renderer for assistant answers: headings, paragraphs, lists, tables, block quotes,
 * fenced code, inline code, bold, italic and links. It builds React elements only (no innerHTML), and links
 * are limited to http(s), mailto and in-app paths, so model output cannot inject markup or scripts.
 */
export function Markdown({text}: {text: string}) {
  return <div className="assistant-md">{renderBlocks(text.replace(/\r\n?/g, '\n').split('\n'), 'b')}</div>;
}

const FENCE = /^\s*(```|~~~)\s*([\w+-]*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function renderBlocks(lines: string[], keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let i = 0;
  const key = () => `${keyPrefix}-${out.length}`;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const fence = line.match(FENCE);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++; // closing fence (or end of text while streaming)
      out.push(<pre key={key()} className="assistant-code" data-lang={fence[2] || undefined}><code>{body.join('\n')}</code></pre>);
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      // Answers sit inside a narrow panel, so every level renders as a small heading.
      const Tag = heading[1].length <= 2 ? 'h3' : 'h4';
      out.push(<Tag key={key()}>{inline(heading[2], key())}</Tag>);
      i++;
      continue;
    }

    if (RULE.test(line)) { out.push(<hr key={key()}/>); i++; continue; }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) body.push(lines[i++].replace(QUOTE, ''));
      out.push(<blockquote key={key()}>{renderBlocks(body, key())}</blockquote>);
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_DIVIDER.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const head = cells(line);
      const align = cells(lines[i + 1]).map(cell => cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : undefined);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      const k = key();
      out.push(<div key={k} className="assistant-table"><table>
        <thead><tr>{head.map((cell, c) => <th key={c} style={align[c] ? {textAlign: align[c]} : undefined}>{inline(cell, `${k}h${c}`)}</th>)}</tr></thead>
        <tbody>{rows.map((row, r) => <tr key={r}>{head.map((_, c) => <td key={c} style={align[c] ? {textAlign: align[c]} : undefined}>{inline(row[c] ?? '', `${k}r${r}c${c}`)}</td>)}</tr>)}</tbody>
      </table></div>);
      continue;
    }

    if (LIST_ITEM.test(line)) {
      const [node, next] = renderList(lines, i, key());
      out.push(node);
      i = next;
      continue;
    }

    // Paragraph: consecutive plain lines; single line breaks are kept, as chat answers use them.
    const body: string[] = [];
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) body.push(lines[i++].trim());
    const k = key();
    out.push(<p key={k}>{body.map((part, n) => <Fragment key={n}>{n > 0 && <br/>}{inline(part, `${k}-${n}`)}</Fragment>)}</p>);
  }
  return out;
}

function startsBlock(lines: string[], i: number) {
  const line = lines[i];
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || LIST_ITEM.test(line)
    || (line.includes('|') && i + 1 < lines.length && TABLE_DIVIDER.test(lines[i + 1]) && lines[i + 1].includes('-'));
}

function renderList(lines: string[], start: number, k: string): [ReactNode, number] {
  const first = lines[start].match(LIST_ITEM)!;
  const indent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items: string[][] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const match = line.match(LIST_ITEM);
    if (match && match[1].length === indent && /\d/.test(match[2]) === ordered) {
      items.push([match[3]]);
      i++;
    } else if (line.trim() && items.length && (match ? match[1].length > indent : /^\s+/.test(line))) {
      // Nested list or continuation line belongs to the current item.
      items[items.length - 1].push(line.slice(Math.min(indent + 2, line.length - line.trimStart().length)));
      i++;
    } else if (!line.trim() && i + 1 < lines.length && LIST_ITEM.test(lines[i + 1]) && lines[i + 1].match(LIST_ITEM)![1].length >= indent) {
      i++; // blank line between items of a loose list
    } else break;
  }
  const startAt = ordered ? Number.parseInt(first[2], 10) : undefined;
  const children = items.map((item, n) => {
    const [lead, ...rest] = item;
    return <li key={n}>{inline(lead, `${k}-${n}`)}{rest.length > 0 && renderBlocks(rest, `${k}-${n}`)}</li>;
  });
  return [ordered ? <ol key={k} start={startAt !== 1 ? startAt : undefined}>{children}</ol> : <ul key={k}>{children}</ul>, i];
}

function cells(row: string) {
  return row.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));
}

const INLINE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*([^*]+?)\*\*|__([^_]+?)__|\*([^*\s][^*]*?)\*|(?<![\w])_([^_\s][^_]*?)_(?![\w])|\[([^\]]+)\]\(([^)\s]+)\)/g;

export function safeHref(href: string) {
  const value = href.trim();
  if (/^(https?:|mailto:)/i.test(value)) return value;
  if (/^(\/(?!\/)|#)/.test(value)) return value;
  return null;
}

function inline(text: string, k: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const index = match.index ?? 0;
    if (index > last) out.push(text.slice(last, index));
    const id = `${k}i${out.length}`;
    if (match[2] !== undefined) out.push(<code key={id}>{match[2].trim()}</code>);
    else if (match[3] !== undefined || match[4] !== undefined) out.push(<strong key={id}>{inline(match[3] ?? match[4], id)}</strong>);
    else if (match[5] !== undefined || match[6] !== undefined) out.push(<em key={id}>{inline(match[5] ?? match[6], id)}</em>);
    else {
      const href = safeHref(match[8]);
      const external = href ? /^https?:/i.test(href) : false;
      out.push(href
        ? <a key={id} href={href} {...(external ? {target: '_blank', rel: 'noopener noreferrer'} : {})}>{inline(match[7], id)}</a>
        : <Fragment key={id}>{match[7]}</Fragment>);
    }
    last = index + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
