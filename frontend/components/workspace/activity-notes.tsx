'use client';


import {useEffect, useMemo, useRef, useState} from 'react';
import {clock, type CaseComment} from '../../lib/workflow';

type Thread = {root: CaseComment; replies: CaseComment[]};

const COLLAPSE_AFTER = 2;

function buildThreads(comments: CaseComment[]): Thread[] {
  const byId = new Map(comments.map(item => [item.id, item]));
  const rootOf = (item: CaseComment) => {
    let current = item;
    const seen = new Set<string>();
    while (current.parent_id && byId.has(current.parent_id) && !seen.has(current.id)) {
      seen.add(current.id);
      current = byId.get(current.parent_id)!;
    }
    return current;
  };
  const threads = new Map<string, Thread>();
  for (const item of comments) {
    const root = rootOf(item);
    if (!threads.has(root.id)) threads.set(root.id, {root, replies: []});
    if (root.id !== item.id) threads.get(root.id)!.replies.push(item);
  }
  return [...threads.values()];
}

function initials(name: string) {
  const parts = name.split(/[\s._@-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase();
}

function hue(name: string) {
  let value = 0;
  for (const char of name) value = (value * 31 + char.charCodeAt(0)) % 360;
  return value;
}

function ago(iso: string) {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  const seconds = Math.max(0, (Date.now() - then) / 1000);
  if (seconds < 60) return 'Just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d`;
  return new Date(then).toLocaleDateString(undefined, {month: 'short', day: 'numeric'});
}

function Avatar({name, small}: {name: string; small?: boolean}) {
  return <span className={`note-avatar${small ? ' small' : ''}`} style={{'--avatar-hue': hue(name)} as React.CSSProperties} aria-hidden="true">{initials(name)}</span>;
}

function Note({item, parent, small, onReply, onSeek, onResolve}: {
  item: CaseComment;
  parent?: CaseComment;
  small?: boolean;
  onReply: (id: string) => void;
  onSeek: (time: number) => void;
  onResolve: (id: string) => void;
}) {
  const bookmark = item.body.startsWith('Bookmarked frame');
  return <article className={`note${item.resolved ? ' resolved' : ''}`} aria-label={`Note by ${item.author}`}>
    <Avatar name={item.author} small={small}/>
    <div className="note-main">
      <div className="note-bubble">
        <header>
          <strong>{item.author}</strong>
          {item.author_role && <span className="note-role">{item.author_role}</span>}
          {bookmark && <span className="note-chip">Bookmark</span>}
          {item.resolved && <span className="note-chip resolved">Resolved</span>}
        </header>
        <p>
          {parent && <span className="note-mention">@{parent.author} </span>}
          {item.body}
        </p>
      </div>
      <div className="note-meta">
        <time dateTime={item.created_at} title={new Date(item.created_at).toLocaleString()}>{ago(item.created_at)}</time>
        {item.timestamp_seconds != null && <button type="button" className="note-time" onClick={() => onSeek(item.timestamp_seconds ?? 0)} aria-label={`Jump to ${clock(item.timestamp_seconds)}`}>▶ {clock(item.timestamp_seconds)}</button>}
        <button type="button" onClick={() => onReply(item.id)}>Reply</button>
        <button type="button" onClick={() => onResolve(item.id)}>{item.resolved ? 'Reopen' : 'Resolve'}</button>
      </div>
    </div>
  </article>;
}

export function ActivityNotes({
  showTitle = true,
  comments,
  comment,
  replyTo,
  currentTime,
  onComment,
  onReply,
  onSeek,
  onResolve,
  onSubmit,
}: {
  /** Off when the notes are alone under the Notes tab, which already names them. */
  showTitle?: boolean;
  comments: CaseComment[];
  comment: string;
  replyTo: string | null;
  currentTime?: number;
  onComment: (value: string) => void;
  onReply: (id: string | null) => void;
  onSeek: (time: number) => void;
  onResolve: (id: string) => void;
  onSubmit: (event: React.FormEvent) => void;
}) {
  const threads = useMemo(() => buildThreads(comments), [comments]);
  const byId = useMemo(() => new Map(comments.map(item => [item.id, item])), [comments]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const formRef = useRef<HTMLFormElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const target = replyTo ? byId.get(replyTo) ?? null : null;
  const targetThread = target ? threads.find(thread => thread.root.id === target.id || thread.replies.some(reply => reply.id === target.id)) : undefined;
  const open = comments.filter(item => !item.resolved).length;

  useEffect(() => {
    if (!replyTo) return;
    boxRef.current?.focus();
    boxRef.current?.scrollIntoView?.({block: 'nearest', behavior: 'smooth'});
  }, [replyTo]);

  function reply(id: string) {
    const thread = threads.find(entry => entry.root.id === id || entry.replies.some(item => item.id === id));
    if (thread) setExpanded(current => new Set(current).add(thread.root.id));
    onReply(id);
  }

  const composer = <form ref={formRef} className={`note-composer${target ? ' inline' : ''}`} onSubmit={onSubmit}>
    {target && <div className="note-replying">
      <span>Replying to <strong>{target.author}</strong></span>
      <button type="button" onClick={() => onReply(null)}>Cancel</button>
    </div>}
    <textarea
      ref={boxRef}
      value={comment}
      rows={target ? 2 : 3}
      onChange={event => onComment(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); formRef.current?.requestSubmit(); }
        if (event.key === 'Escape' && target) onReply(null);
      }}
      maxLength={4000}
      placeholder={target ? `Reply to ${target.author}…` : 'Add a case note…'}
      aria-label="Analysis comment"
    />
    <div className="note-form-actions">
      <span className="note-hint">{currentTime != null ? <>Pinned at <b>{clock(currentTime)}</b> · </> : null}⌘/Ctrl + Enter to send</span>
      <button className="secondary-button" disabled={!comment.trim()}>{target ? 'Reply' : 'Post note'}</button>
    </div>
  </form>;

  return <section className="notes-panel" aria-label="Investigator notes">
    <header className="pane-head">
      <h2 className={showTitle ? undefined : 'visually-hidden'}>Investigator notes</h2>
      <span>{open} open{comments.length !== open ? ` · ${comments.length - open} resolved` : ''}</span>
    </header>
    {threads.length ? <ul className="note-threads">{threads.map(({root, replies}) => {
      const showAll = expanded.has(root.id) || replies.length <= COLLAPSE_AFTER;
      const visible = showAll ? replies : replies.slice(-COLLAPSE_AFTER);
      const hidden = replies.length - visible.length;
      return <li key={root.id} className="note-thread">
        <Note item={root} onReply={reply} onSeek={onSeek} onResolve={onResolve}/>
        {(replies.length > 0 || targetThread?.root.id === root.id) && <div className="note-replies">
          {hidden > 0 && <button type="button" className="note-more" onClick={() => setExpanded(current => new Set(current).add(root.id))}>View {hidden} earlier {hidden === 1 ? 'reply' : 'replies'}</button>}
          {visible.map(item => <Note key={item.id} item={item} small parent={item.parent_id && item.parent_id !== root.id ? byId.get(item.parent_id) : undefined} onReply={reply} onSeek={onSeek} onResolve={onResolve}/>)}
          {expanded.has(root.id) && replies.length > COLLAPSE_AFTER && <button type="button" className="note-more" onClick={() => setExpanded(current => { const next = new Set(current); next.delete(root.id); return next; })}>Hide replies</button>}
          {targetThread?.root.id === root.id && composer}
        </div>}
      </li>;
    })}</ul> : <p className="note-empty">No notes yet. Start the discussion below — notes are pinned to the current playback time.</p>}
    {!targetThread && composer}
  </section>;
}
