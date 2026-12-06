'use client';
import {MEDIA_ICON} from '../media-icons';
import {useConfirm} from '../confirm-dialog';
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {clock, getDashboard, type AnalysisSummary} from '../../lib/workflow';
import {QUESTION_MAX, type AssistantCitation} from '../../lib/assistant';
import {useAuth} from '../auth';
import {ASSISTANT_WIDTH, useAssistant, type AssistantMessage, type Conversation} from './assistant-context';
import {suggestedPrompts} from './case-context';
import {Markdown} from './markdown';

export const ASSISTANT_PANEL_ID = 'deeptrace-assistant';
const TOGGLE_ID = 'deeptrace-assistant-toggle';
const INPUT_ID = 'deeptrace-assistant-input';
/** Shown under every answer area: the backend already says this in each reply, so replies drop the sentence. */
const ADVISORY = 'DeepTrace cannot establish that this media is authentic or manipulated.';

const ICON = {
  // A speech bubble, matching the earlier case assistant (the design system rules out sparkle icons).
  assistant: 'M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-5 4v-4a2 2 0 0 1-1-2V7a2 2 0 0 1 2-2Zm2 4h10m-10 4h7',
  compose: 'M12 20h8M15.5 4.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z',
  history: 'M3.5 12a8.5 8.5 0 1 0 2.5-6M3.5 4v4h4M12 7.5V12l3 2',
  expand: 'M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7',
  restore: 'M20 4l-6 6m0-5v5h5M4 20l6-6m0 5v-5H5',
  close: 'M6 6l12 12M18 6 6 18',
  back: 'M15 6l-6 6 6 6',
  copy: 'M9 9h10v11H9zM5 15H4V4h11v1',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  regenerate: 'M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6',
  trash: 'M5 7h14M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  send: 'M12 19V5M6 11l6-6 6 6',
  go: 'M5 12h13M13 6l6 6-6 6',
  down: 'M12 5v14M6 13l6 6 6-6',
  stop: 'M8 8h8v8H8z',
  file: 'M7 3h7l5 5v13H7zM14 3v5h5',
};

function Icon({path}: {path: string}) {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d={path}/></svg>;
}

/** The chat-bot mark that stands in for the word "Assistant" wherever it would appear. */
export function ChatIcon() {
  return <Icon path={ICON.assistant}/>;
}

/** Returns focus to whichever toggle the reader can see (the top bar's, or the workbench header's). */
function focusToggle() {
  const toggles = Array.from(document.querySelectorAll<HTMLElement>('[data-assistant-toggle]'));
  (toggles.find(element => element.getClientRects().length > 0) ?? toggles[0])?.focus();
}

/**
 * Opens and collapses the sidebar. `icon` sits in the top bar; `labeled` is the workbench header's button,
 * which needs visible text because the top bar is hidden there.
 */
export function AssistantToggle({variant = 'icon', className}: {variant?: 'icon' | 'labeled'; className?: string}) {
  const {open, toggle} = useAssistant();
  if (variant === 'labeled') return <button type="button" data-assistant-toggle className={`assistant-toggle-labeled${className ? ` ${className}` : ''}`}
    aria-expanded={open} aria-controls={open ? ASSISTANT_PANEL_ID : undefined} aria-label={open ? 'Collapse DeepTrace Assistant' : 'Open DeepTrace Assistant'} title="Ask about this case (A)" onClick={toggle}>
    <Icon path={ICON.assistant}/>
  </button>;
  return <button type="button" id={TOGGLE_ID} data-assistant-toggle className="theme-toggle assistant-toggle" aria-expanded={open} aria-controls={open ? ASSISTANT_PANEL_ID : undefined}
    aria-label={open ? 'Collapse DeepTrace Assistant' : 'Open DeepTrace Assistant'} title="Ask about this case" onClick={toggle}>
    <Icon path={ICON.assistant}/>
  </button>;
}

/** Closing plays a short exit (data-state="closing") before unmounting; reduced motion skips it. */
function useExitPresence(open: boolean) {
  const [leaving, setLeaving] = useState(false);
  const was = useRef(open);
  useEffect(() => {
    if (was.current && !open) {
      const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!reduced) {
        setLeaving(true);
        // Fallback in case animationend never arrives (hidden tab, no CSS).
        const timer = window.setTimeout(() => setLeaving(false), 400);
        was.current = open;
        return () => window.clearTimeout(timer);
      }
    }
    if (open) setLeaving(false);
    was.current = open;
  }, [open]);
  return {leaving, done: () => setLeaving(false)};
}

export function AssistantSidebar() {
  const assistant = useAssistant();
  const {open, width, expanded, setOpen, setWidth, setExpanded, active, newConversation} = assistant;
  const [view, setView] = useState<'chat'|'history'>('chat');
  const panel = useRef<HTMLElement>(null);
  const opened = useRef(open);
  const exit = useExitPresence(open);

  // Opening moves focus into the composer; collapsing returns it to the top-bar button.
  useEffect(() => {
    if (open && !opened.current) document.getElementById(INPUT_ID)?.focus();
    opened.current = open;
  }, [open]);

  if (!open && !exit.leaving) return null;

  // Leaving: still drawn for the exit animation, but gone for assistive tech and input.
  if (!open) return <aside className="assistant-sidebar" data-state="closing" data-expanded={expanded} aria-hidden="true" inert
    onAnimationEnd={event => { if (event.target === event.currentTarget) exit.done(); }}/>;

  function collapse() {
    setOpen(false);
    focusToggle();
  }

  function startResize(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add('assistant-resizing');
    let latest = width;
    const move = (moveEvent: PointerEvent) => { latest = window.innerWidth - moveEvent.clientX; setWidth(latest); };
    const end = () => {
      document.body.classList.remove('assistant-resizing');
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      setWidth(latest, true);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  return <aside ref={panel} id={ASSISTANT_PANEL_ID} className="assistant-sidebar" data-state="open" data-expanded={expanded} aria-label="DeepTrace Assistant"
    onKeyDown={event => {
      // Page shortcuts (the workbench's Space, N, P, Esc…) must not fire while working in the assistant.
      event.stopPropagation();
      if (event.key !== 'Escape') return;
      if (expanded) setExpanded(false);
      else collapse();
    }}>
    {!expanded && <div className="assistant-resizer" role="separator" aria-orientation="vertical" aria-label="Resize assistant" tabIndex={0}
      aria-valuemin={ASSISTANT_WIDTH.min} aria-valuemax={ASSISTANT_WIDTH.max} aria-valuenow={width}
      title="Drag to resize · double-click to reset"
      onPointerDown={startResize}
      onDoubleClick={() => setWidth(ASSISTANT_WIDTH.default, true)}
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        setWidth(width + (event.key === 'ArrowLeft' ? 24 : -24), true);
      }}/>}
    <header className="assistant-head">
      {view === 'history'
        ? <button type="button" className="assistant-icon-button" aria-label="Back to conversation" title="Back" onClick={() => setView('chat')}><Icon path={ICON.back}/></button>
        : null}
      {view === 'history' || active.messages.length
        ? <h2 title={view === 'chat' ? active.title : undefined}>{view === 'history' ? 'History' : active.title}</h2>
        : <span className="assistant-head-spacer" aria-hidden="true"/>}
      <div className="assistant-head-actions">
        <button type="button" className="assistant-icon-button" aria-label="New conversation" title="New conversation"
          disabled={!active.messages.length && view === 'chat'}
          onClick={() => { newConversation(); setView('chat'); document.getElementById(INPUT_ID)?.focus(); }}>
          <Icon path={ICON.compose}/>
        </button>
        <button type="button" className="assistant-icon-button" aria-label="Conversation history" title="Conversation history"
          aria-pressed={view === 'history'} onClick={() => setView(current => current === 'history' ? 'chat' : 'history')}>
          <Icon path={ICON.history}/>
        </button>
        <span className="assistant-head-divider" aria-hidden="true"/>
        <button type="button" className="assistant-icon-button assistant-expand" aria-label={expanded ? 'Restore sidebar' : 'Expand assistant'}
          title={expanded ? 'Restore sidebar' : 'Expand'} aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>
          <Icon path={expanded ? ICON.restore : ICON.expand}/>
        </button>
        <button type="button" className="assistant-icon-button" aria-label="Collapse assistant" title="Close (Esc)" onClick={collapse}>
          <Icon path={ICON.close}/>
        </button>
      </div>
    </header>
    {view === 'history'
      ? <HistoryView onOpen={() => setView('chat')}/>
      : <ChatView/>}
  </aside>;
}

function ChatView() {
  const {active, targetCaseId, pageCaseId} = useAssistant();
  const log = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [away, setAway] = useState(false);
  const lastText = active.messages.at(-1)?.text.length ?? 0;

  // The latest question sits at the top of the log (on a new question, or on opening a conversation),
  // so its reply is read from the start as it streams in below; the log does not follow the text down.
  const messageCount = active.messages.length;
  useLayoutEffect(() => {
    const element = log.current;
    const question = element?.querySelectorAll<HTMLElement>('.assistant-message.user');
    const latest = question?.[question.length - 1];
    if (!element || !latest) return;
    element.scrollTop += latest.getBoundingClientRect().top - element.getBoundingClientRect().top - 12;
  }, [active.id, messageCount]);

  // Offer the jump button once the reply runs past the bottom of the log.
  useLayoutEffect(() => {
    const element = log.current;
    if (!element) return;
    pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
    setAway(!pinned.current);
  }, [lastText]);

  function toLatest() {
    const element = log.current;
    if (!element) return;
    const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof element.scrollTo === 'function') element.scrollTo({top: element.scrollHeight, behavior: reduced ? 'auto' : 'smooth'});
    else element.scrollTop = element.scrollHeight;
    pinned.current = true;
    setAway(false);
  }

  return <>
    {targetCaseId && pageCaseId && targetCaseId !== pageCaseId && <p className="assistant-context" role="note">
      This conversation is about another case, not the one on this page.
    </p>}
    <div className="assistant-log-wrap">
      <div className="assistant-log" ref={log} role="log" aria-label="Conversation" aria-live="polite"
        onScroll={event => {
          const element = event.currentTarget;
          pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
          setAway(!pinned.current);
        }}>
        <div className="assistant-log-inner">
          {active.messages.length ? active.messages.map((message, index) =>
            <Message key={message.id} message={message} caseId={active.caseId} last={index === active.messages.length - 1}/>)
            : <EmptyState/>}
        </div>
      </div>
      {away && active.messages.length > 0 && <button type="button" className="assistant-jump" aria-label="Jump to latest message" title="Jump to latest" onClick={toLatest}>
        <Icon path={ICON.down}/>
      </button>}
    </div>
    <Composer/>
  </>;
}

function EmptyState() {
  const {targetCaseId, pageCase, pageCaseId, send, limitReached} = useAssistant();
  const facts = pageCase && pageCase.id === targetCaseId ? pageCase : null;
  if (!targetCaseId) return pageCaseId ? null : <div className="assistant-empty">
    <span className="assistant-orb" aria-hidden="true"><Icon path={ICON.assistant}/></span>
    <h3>Choose a case to begin</h3>
    <CasePicker/>
  </div>;
  return <div className="assistant-empty assistant-welcome">
    <div className="assistant-hero">
      <span className="assistant-orb" aria-hidden="true"><Icon path={ICON.assistant}/></span>
      <h3>Ask about this case</h3>
    </div>
    <ul className="assistant-suggestions" aria-label="Suggested questions">
      {suggestedPrompts(facts).map(prompt => <li key={prompt.title}>
        <button type="button" disabled={limitReached} title={prompt.detail} onClick={() => send(prompt.question)}>
          {prompt.title}
        </button>
      </li>)}
    </ul>
  </div>;
}

/** Off a case page the assistant needs a case to answer from; it reads one case at a time. */
function CasePicker() {
  const {token} = useAuth();
  const {bindCase} = useAssistant();
  const [cases, setCases] = useState<AnalysisSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!token) return;
    let live = true;
    setFailed(false);
    getDashboard(token)
      .then(data => { if (live) setCases([...data.screening, ...data.recently_reported]); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [token, attempt]);

  return <div className="assistant-picker">
    <p>The assistant answers from one case at a time. Pick a recent case, or open any case from Workspace or Reports.</p>
    {failed ? <p role="alert" className="assistant-error">Cases couldn’t be loaded. <button type="button" className="text-button" onClick={() => setAttempt(n => n + 1)}>Try again</button></p>
      : cases === null ? <p aria-live="polite" className="assistant-muted">Loading cases…</p>
      : !cases.length ? <p className="assistant-muted">No cases yet. Start a new analysis to ask about it here.</p>
      : <ul className="assistant-prompts" aria-label="Recent cases">
        {cases.slice(0, 6).map(item => <li key={item.id}>
          <button type="button" onClick={() => bindCase(item.id, item.title)}>
            <strong>{item.title}</strong>
            <span>{item.media_kind} · {item.finding_count} {item.finding_count === 1 ? 'finding' : 'findings'}</span>
            <svg className="assistant-prompt-go" viewBox="0 0 24 24" aria-hidden="true"><path d={ICON.go}/></svg>
          </button>
        </li>)}
      </ul>}
  </div>;
}

const DISPOSITION_LABELS: Record<string, string> = {
  agree: 'Agreed', disagree: 'Disagreed', uncertain: 'Uncertain',
  needs_expert_review: 'Expert review requested', 'not reviewed': 'Not reviewed',
};

/** The rules assistant emits stable finding records; they render as a list linking to each finding. */
export function parseFindingReply(text: string) {
  const pattern = /Finding ([\w-]+) \((audio|video), ([^)]+)\): possible manipulation signal, model score ([\d.]+), investigator disposition ([^.]+)\./g;
  const matches = Array.from(text.matchAll(pattern));
  if (!matches.length) return null;
  return {
    title: text.slice(0, matches[0].index).split('. ')[0].replace(/\.$/, ''),
    findings: matches.map(([, id, modality, span, score, disposition]) => ({id, modality, span, score, disposition})),
    note: text.slice((matches.at(-1)?.index ?? 0) + (matches.at(-1)?.[0].length ?? 0)).trim(),
  };
}

function FindingLink({caseId, citation, label}: {caseId: string; citation: AssistantCitation; label: string}) {
  const target = `finding-${citation.finding_id}`;
  return <a className="assistant-source" href={`/analyses/${caseId}/#${encodeURIComponent(target)}`} onClick={event => {
    // On the case page the finding marker selects and seeks it; elsewhere the link opens the case.
    const marker = document.getElementById(target);
    if (marker) { event.preventDefault(); marker.click(); }
  }}>{label}</a>;
}

function Message({message, caseId, last}: {message: AssistantMessage; caseId: string | null; last: boolean}) {
  const {regenerate, generating, limitReached} = useAssistant();
  const [copied, setCopied] = useState(false);

  if (message.role === 'user') return <article className="assistant-message user" aria-label="You">
    <p>{message.text}</p>
  </article>;

  const text = message.text.replaceAll(ADVISORY, '').trim();
  const listing = parseFindingReply(text);

  async function copy() {
    try {
      await navigator.clipboard.writeText(message.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch { /* clipboard unavailable */ }
  }

  return <article className="assistant-message assistant" aria-label="DeepTrace Assistant" aria-busy={message.status === 'streaming'}>
    {listing && caseId ? <div className="assistant-findings">
      <h4>{listing.title}</h4>
      <ol>{listing.findings.map(item => {
        const citation = message.citations?.find(source => source.finding_id === item.id) ?? {finding_id: item.id};
        return <li key={item.id}>
          <FindingLink caseId={caseId} citation={citation} label={`${item.modality === 'video' ? 'Video' : 'Audio'} · ${item.span}`}/>
          <small>{DISPOSITION_LABELS[item.disposition] ?? item.disposition} · Model score {item.score}</small>
        </li>;
      })}</ol>
      {listing.note && <Markdown text={listing.note}/>}
    </div> : text && <div className={message.status === 'streaming' ? 'assistant-streaming' : undefined}><Markdown text={text}/></div>}
    {!listing && caseId && !!message.citations?.length && <div className="assistant-sources">
      {message.citations.map((citation, index) => <FindingLink key={index} caseId={caseId} citation={citation}
        label={citation.start_time == null ? 'Open finding' : `Finding at ${clock(citation.start_time)}`}/>)}
    </div>}
    {message.status === 'streaming' && !message.text && <p className="assistant-pending" role="status"><span className="assistant-pulse" aria-hidden="true"/><span className="assistant-shimmer">Reading the case…</span></p>}
    {message.status === 'stopped' && <p className="assistant-muted">{message.text ? 'Stopped.' : 'Stopped before an answer arrived.'}</p>}
    {message.status === 'error' && <p className="assistant-error" role="alert">{message.error}</p>}
    {message.status !== 'streaming' && <div className="assistant-message-actions">
      {!!message.text && <button type="button" className="assistant-icon-button" aria-label={copied ? 'Copied' : 'Copy response'} title={copied ? 'Copied' : 'Copy'} onClick={() => void copy()}>
        <Icon path={copied ? ICON.check : ICON.copy}/>
      </button>}
      {last && !generating && !limitReached && <button type="button" className="assistant-icon-button" aria-label={message.status === 'error' ? 'Retry' : 'Regenerate response'}
        title={message.status === 'error' ? 'Retry' : 'Regenerate'} onClick={regenerate}>
        <Icon path={ICON.regenerate}/>
      </button>}
    </div>}
  </article>;
}

/** "3:40 PM", or "Tue 3:40 PM" when it is not today. */
export function resetLabel(iso: string | null, now = new Date()) {
  if (!iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const time = at.toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'});
  return at.toDateString() === now.toDateString() ? time : `${at.toLocaleDateString([], {weekday: 'short'})} ${time}`;
}

/** Shown above the composer only when it matters: close to a cap, or at it. */
function UsageNotice() {
  const {usage, limitReached} = useAssistant();
  if (!usage?.limited) return null;
  const reset = resetLabel(usage.resets_at);
  if (limitReached) return <p className="assistant-usage-notice limit" role="status">
    <b>Question limit reached.</b> {reset ? `You can ask again at ${reset}.` : 'Try again later.'}
  </p>;
  if (usage.percent_used < 50) return null;
  const left = usage.messages_limit ? Math.max(0, usage.messages_limit - usage.messages_used) : null;
  return <p className="assistant-usage-notice" role="status">
    <UsageMeter percent={usage.percent_used}/>
    <span>{left !== null && usage.percent_used < 100 ? `${left} ${left === 1 ? 'question' : 'questions'} left in your 24-hour limit` : `${usage.percent_used}% of your 24-hour limit used`}</span>
  </p>;
}

function UsageMeter({percent}: {percent: number}) {
  return <span className="assistant-meter" data-level={percent >= 100 ? 'full' : percent >= 80 ? 'high' : undefined} aria-hidden="true">
    <i style={{width: `${Math.min(100, Math.max(2, percent))}%`}}/>
  </span>;
}

function Composer() {
  const {draft, setDraft, send, stop, generating, targetCaseId, targetCaseTitle, pageCase, pageCaseId, limitReached, usage} = useAssistant();
  const input = useRef<HTMLTextAreaElement>(null);
  const disabled = !targetCaseId || limitReached;
  const kind = pageCase && pageCase.id === targetCaseId ? pageCase.mediaKind : null;
  const elsewhere = !!pageCaseId && !!targetCaseId && targetCaseId !== pageCaseId;

  // Grows with the text up to a cap; then the field scrolls.
  useLayoutEffect(() => {
    const element = input.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, 220)}px`;
  }, [draft]);

  const placeholder = !targetCaseId ? 'Choose a case to ask about'
    : limitReached ? `Limit reached${resetLabel(usage?.resets_at ?? null) ? ` · back at ${resetLabel(usage?.resets_at ?? null)}` : ''}`
    : 'Ask about this case…';

  return <form className="assistant-compose" onSubmit={event => { event.preventDefault(); if (generating) stop(); else send(draft); }}>
    <UsageNotice/>
    <div className="assistant-compose-box" data-disabled={disabled || undefined} onClick={event => {
      // The whole card focuses the field, as in a single input.
      if (event.target === event.currentTarget) input.current?.focus();
    }}>
      {targetCaseId && <div className="assistant-compose-context">
        <span className="assistant-chip" data-elsewhere={elsewhere || undefined}
          title={elsewhere ? `${targetCaseTitle ?? 'Selected case'}: not the case on this page` : `Answers from ${targetCaseTitle ?? 'this case'}`}>
          <Icon path={(kind && MEDIA_ICON[kind]) || ICON.file}/>
          <span className="assistant-chip-prefix">{elsewhere ? 'Other case' : 'Reading'}</span>
          <span className="assistant-chip-label">{targetCaseTitle ?? 'Selected case'}</span>
        </span>
      </div>}
      <textarea ref={input} id={INPUT_ID} value={draft} rows={1} maxLength={QUESTION_MAX} disabled={disabled}
        aria-label="Message DeepTrace Assistant" aria-describedby="deeptrace-assistant-hint"
        placeholder={placeholder}
        onChange={event => setDraft(event.target.value)}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (!generating) send(draft);
        }}/>
      <div className="assistant-compose-bar">
        <span className="assistant-compose-note" aria-hidden="true">⏎ to send · ⇧⏎ new line</span>
        {draft.length > QUESTION_MAX * 0.9 && <span className="assistant-count" aria-live="polite">{QUESTION_MAX - draft.length} left</span>}
        {generating
          ? <button type="submit" className="assistant-send stop" aria-label="Stop generating" title="Stop"><Icon path={ICON.stop}/></button>
          : <button type="submit" className="assistant-send" aria-label="Send message" title="Send (Enter)" disabled={disabled || !draft.trim()}><Icon path={ICON.send}/></button>}
      </div>
    </div>
    <p id="deeptrace-assistant-hint" className="assistant-hint">
      Advisory only
      <span className="visually-hidden"> Enter to send, Shift + Enter for a new line.</span>
    </p>
  </form>;
}

function HistoryView({onOpen}: {onOpen: () => void}) {
  const {conversations, active, selectConversation, deleteConversation, usage} = useAssistant();
  const confirm = useConfirm();
  const saved = conversations.filter(item => item.messages.length);
  return <div className="assistant-history">
    <p className="assistant-muted">Saved to your account. Only you can see them, and they are deleted with their case.</p>
    {saved.length ? <ul aria-label="Conversations">{saved.map(item => <HistoryRow key={item.id} conversation={item} current={item.id === active.id}
      onOpen={() => { selectConversation(item.id); onOpen(); }} onDelete={() => void confirm({title: 'Delete this conversation?', message: item.title, confirmLabel: 'Delete'}).then(yes => { if (yes) deleteConversation(item.id); })}/>)}</ul>
      : <p className="assistant-history-empty">No conversations yet.</p>}
    {usage?.limited && <section className="assistant-usage" aria-label="Assistant usage">
      <div><h3>Usage</h3><span>Last 24 hours</span></div>
      <UsageMeter percent={usage.percent_used}/>
      <p>
        {usage.messages_limit ? `${usage.messages_used} of ${usage.messages_limit} questions` : `${usage.percent_used}% used`}
        {usage.resets_at && resetLabel(usage.resets_at) ? ` · frees up at ${resetLabel(usage.resets_at)}` : ''}
      </p>
    </section>}
  </div>;
}

function HistoryRow({conversation, current, onOpen, onDelete}: {conversation: Conversation; current: boolean; onOpen: () => void; onDelete: () => void}) {
  return <li className={current ? 'current' : undefined}>
    <button type="button" className="assistant-history-open" aria-current={current || undefined} onClick={onOpen}>
      <strong>{conversation.title}</strong>
      <span>{conversation.caseTitle ?? 'Case'} · {new Date(conversation.updatedAt).toLocaleString([], {dateStyle: 'medium', timeStyle: 'short'})}</span>
    </button>
    <button type="button" className="assistant-icon-button" aria-label={`Delete conversation: ${conversation.title}`} title="Delete" onClick={onDelete}>
      <Icon path={ICON.trash}/>
    </button>
  </li>;
}
