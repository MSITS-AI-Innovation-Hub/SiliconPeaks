'use client';
import {createContext, useCallback, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {usePathname} from 'next/navigation';
import {useAuth} from '../auth';
import {ASSISTANT_LAYOUT_KEY, useAccount} from '../account-context';
import {caseAssistantProvider, HISTORY_TURNS, type AssistantCitation, type AssistantProvider, type AssistantUsage} from '../../lib/assistant';
import {deleteAssistantConversation, listAssistantConversations, saveAssistantConversation, type SavedConversation} from '../../lib/workflow';
import type {AssistantCaseFacts} from './case-context';

/**
 * Application-level state for the DeepTrace Assistant sidebar. It lives in the root layout, so the open
 * state, width, draft and conversations survive route changes even though each page mounts its own shell.
 * Layout preferences persist in localStorage (open state also on the account). Conversations, with their unsent
 * drafts, are saved to the user's account (`/v1/assistant/conversations`): private to the user, available in any
 * browser, deleted with their case, and cleared from the page on sign-out.
 */

export type MessageStatus = 'streaming'|'done'|'stopped'|'error';
export interface AssistantMessage {
  id: string;
  role: 'user'|'assistant';
  text: string;
  status: MessageStatus;
  citations?: AssistantCitation[];
  error?: string;
}
export interface Conversation {
  id: string;
  /** Case the conversation is about; null until bound (it then follows the case open on the page). */
  caseId: string | null;
  caseTitle: string | null;
  title: string;
  messages: AssistantMessage[];
  updatedAt: number;
  /** Unsent question typed in this conversation. */
  draft?: string;
}

export const ASSISTANT_WIDTH = {default: 400, min: 320, max: 720};
const LAYOUT_KEY = ASSISTANT_LAYOUT_KEY;
/** Older releases kept conversations in the tab; that copy is removed now that they live on the account. */
const LEGACY_CONVERSATIONS_KEY = 'deeptrace-assistant-conversations';
const SAVE_DELAY_MS = 500;
const MAX_CONVERSATIONS = 30;

export interface AssistantContextValue {
  open: boolean;
  width: number;
  expanded: boolean;
  setOpen(open: boolean): void;
  toggle(): void;
  /** Live width while dragging; `persist` stores it. */
  setWidth(width: number, persist?: boolean): void;
  setExpanded(expanded: boolean): void;

  conversations: Conversation[];
  active: Conversation;
  /** Case the next question goes to: the conversation's case, or the case open on the page. */
  targetCaseId: string | null;
  targetCaseTitle: string | null;
  pageCase: AssistantCaseFacts | null;
  pageCaseId: string | null;
  generating: boolean;
  /** Usage against the assistant caps; null until loaded or when the provider has none. */
  usage: AssistantUsage | null;
  /** True while a cap is reached and its reset time has not passed. */
  limitReached: boolean;
  draft: string;
  setDraft(draft: string): void;

  newConversation(): void;
  selectConversation(id: string): void;
  deleteConversation(id: string): void;
  bindCase(caseId: string, title: string): void;
  send(question: string): void;
  stop(): void;
  regenerate(): void;
  registerCase(facts: AssistantCaseFacts | null): void;
  /** The workspace player reports its position here; null when the page has no player. */
  setPlayhead(caseId: string | null, seconds: number | null): void;
}

const uid = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto) ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const clampWidth = (value: number) => Math.round(Math.min(ASSISTANT_WIDTH.max, Math.max(ASSISTANT_WIDTH.min, value)));
const blank = (): Conversation => ({id: uid(), caseId: null, caseTitle: null, title: 'New conversation', messages: [], updatedAt: Date.now()});

function readLayout(): {open: boolean; width: number} {
  const fallback = {open: false, width: ASSISTANT_WIDTH.default};
  if (typeof window === 'undefined') return fallback;
  try {
    const saved = JSON.parse(window.localStorage.getItem(LAYOUT_KEY) ?? '{}');
    return {open: saved.open === true, width: typeof saved.width === 'number' ? clampWidth(saved.width) : fallback.width};
  } catch { return fallback; }
}

function fromServer(item: SavedConversation): Conversation {
  return {
    id: item.id, caseId: item.case_id, caseTitle: item.case_title, title: item.title, draft: item.draft,
    updatedAt: Date.parse(item.updated_at) || Date.now(),
    // An answer interrupted by a reload cannot resume.
    messages: item.messages.map(message => ({
      id: message.id, role: message.role, text: message.text,
      status: message.status === 'streaming' ? 'stopped' : message.status,
      ...(message.citations?.length ? {citations: message.citations.map(({finding_id, start_time}) => ({finding_id, ...(start_time != null ? {start_time} : {})}))} : {}),
      ...(message.error ? {error: message.error} : {}),
    })),
  };
}

function toServer(conversation: Conversation) {
  return {
    case_id: conversation.caseId!, title: conversation.title.slice(0, 200) || 'Conversation', draft: (conversation.draft ?? '').slice(0, 4000),
    messages: conversation.messages.slice(-200).map(({id, role, text, status, citations, error}) => ({
      id, role, text: text.slice(0, 20000), status, ...(citations?.length ? {citations: citations.slice(0, 50)} : {}), ...(error ? {error: error.slice(0, 500)} : {}),
    })),
  };
}

export function caseIdFromPath(path: string | null) {
  const match = path?.match(/^\/analyses\/([^/]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

const noop = () => {};
const fallbackConversation = blank();
const FALLBACK: AssistantContextValue = {
  open: false, width: ASSISTANT_WIDTH.default, expanded: false, setOpen: noop, toggle: noop, setWidth: noop, setExpanded: noop,
  conversations: [], active: fallbackConversation, targetCaseId: null, targetCaseTitle: null, pageCase: null, pageCaseId: null,
  generating: false, usage: null, limitReached: false, draft: '', setDraft: noop, newConversation: noop, selectConversation: noop, deleteConversation: noop,
  bindCase: noop, send: noop, stop: noop, regenerate: noop, registerCase: noop, setPlayhead: noop,
};
const Context = createContext<AssistantContextValue>(FALLBACK);

/** Works without a provider (returns inert defaults), so components using it render in isolation. */
export const useAssistant = () => useContext(Context);

/** A cap stops questions only until its reset time; past that the next refresh lifts it. */
export function isLimitReached(usage: AssistantUsage | null, now = Date.now()) {
  if (!usage?.exhausted) return false;
  return !usage.resets_at || Date.parse(usage.resets_at) > now;
}

/** Shares the workspace player's position, so a question about "this frame" is sent with the time. */
export function useAssistantPlayhead(caseId: string | null, seconds: number | null) {
  const {setPlayhead} = useAssistant();
  useEffect(() => { setPlayhead(caseId, seconds); }, [setPlayhead, caseId, seconds]);
  useEffect(() => () => setPlayhead(null, null), [setPlayhead]);
}

/** Tells the sidebar which case the page shows, for its context label and suggested prompts. */
export function useAssistantCase(facts: AssistantCaseFacts | null) {
  const {registerCase} = useAssistant();
  const signature = facts ? JSON.stringify(facts) : '';
  useEffect(() => {
    registerCase(signature ? JSON.parse(signature) : null);
    return () => registerCase(null);
  }, [registerCase, signature]);
}

export function AssistantProvider({children, provider = caseAssistantProvider}: {children: React.ReactNode; provider?: AssistantProvider}) {
  const auth = useAuth();
  const path = usePathname();
  const pageCaseId = caseIdFromPath(path);

  const [layout, setLayout] = useState(readLayout);
  const [expanded, setExpanded] = useState(false);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [scratch, setScratch] = useState<Conversation>(blank);
  const [draft, setDraftState] = useState('');
  const [registered, setRegistered] = useState<AssistantCaseFacts | null>(null);
  const [usage, setUsage] = useState<AssistantUsage | null>(null);
  const [clock, setClock] = useState(0);
  const controllers = useRef(new Map<string, AbortController>());

  const refreshUsage = useCallback(() => {
    if (!provider.usage || !auth.token) return;
    provider.usage(auth.token).then(setUsage, () => { /* the meter is optional; answers still report usage */ });
  }, [auth.token, provider]);

  const account = useAccount();
  const savedOpen = useRef(account.preferences.assistant_open);
  savedOpen.current = account.preferences.assistant_open;
  const {updatePreferences} = account;
  const saveLayout = useCallback((next: {open: boolean; width: number}) => {
    try { window.localStorage.setItem(LAYOUT_KEY, JSON.stringify(next)); } catch { /* not persisted */ }
    if (next.open !== savedOpen.current) updatePreferences({assistant_open: next.open}).catch(() => { /* kept locally */ });
  }, [updatePreferences]);
  // The server copy wins once it loads, so the panel opens the same way on every browser.
  useEffect(() => {
    if (account.synced) setLayout(current => current.open === account.preferences.assistant_open ? current : {...current, open: account.preferences.assistant_open});
  }, [account.synced, account.preferences.assistant_open]);
  const setOpen = useCallback((open: boolean) => setLayout(current => {
    const next = {...current, open};
    saveLayout(next);
    return next;
  }), [saveLayout]);
  const toggle = useCallback(() => setLayout(current => {
    const next = {...current, open: !current.open};
    saveLayout(next);
    return next;
  }), [saveLayout]);
  const setWidth = useCallback((width: number, persist = false) => setLayout(current => {
    const next = {...current, width: clampWidth(width)};
    if (persist) saveLayout(next);
    return next;
  }), [saveLayout]);
  useEffect(() => { if (layout.open) refreshUsage(); }, [layout.open, refreshUsage]);
  // While a cap is reached, check again when it frees up (timers cap out near 24.8 days; the window is 24 hours).
  useEffect(() => {
    if (!usage?.exhausted || !usage.resets_at) return;
    const wait = Date.parse(usage.resets_at) - Date.now();
    if (!(wait > 0)) return;
    const timer = window.setTimeout(() => { setClock(n => n + 1); refreshUsage(); }, Math.min(wait + 1000, 2 ** 31 - 1));
    return () => window.clearTimeout(timer);
  }, [usage, refreshUsage]);

  // Collapsing leaves full-width mode, so reopening restores the docked sidebar.
  useEffect(() => { if (!layout.open) setExpanded(false); }, [layout.open]);

  // Conversations live on the account. `saved` holds the updatedAt last written for each conversation.
  const saved = useRef(new Map<string, number>());
  const token = auth.token;
  const pageCaseRef = useRef(pageCaseId);
  pageCaseRef.current = pageCaseId;
  useEffect(() => {
    try { window.sessionStorage.removeItem(LEGACY_CONVERSATIONS_KEY); } catch { /* ignore */ }
    if (!token) return;
    let live = true;
    listAssistantConversations(token).then(items => {
      if (!live) return;
      const loaded = items.map(fromServer);
      loaded.forEach(item => saved.current.set(item.id, item.updatedAt));
      setConversations(current => [...current.filter(item => !loaded.some(other => other.id === item.id)), ...loaded]
        .sort((a, b) => b.updatedAt - a.updatedAt));
      // After a reload, reopen the conversation about the case on the page.
      setActiveId(current => current ?? loaded.find(item => item.caseId === pageCaseRef.current)?.id ?? null);
    }, () => { /* the sidebar still works; conversations from other browsers just do not appear */ });
    return () => { live = false; };
  }, [token]);
  useEffect(() => {
    if (!token) return;
    const dirty = conversations.filter(item => item.caseId && item.messages.length && saved.current.get(item.id) !== item.updatedAt
      && !item.messages.some(message => message.status === 'streaming'));
    if (!dirty.length) return;
    const timer = window.setTimeout(() => {
      for (const item of dirty) {
        saveAssistantConversation(item.id, toServer(item), token)
          .then(() => saved.current.set(item.id, item.updatedAt), () => { /* retried on the next change */ });
      }
    }, SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [conversations, token]);

  // Sign-out (a token that goes away) clears conversations: they quote case data.
  const hadToken = useRef(!!auth.token);
  useEffect(() => {
    if (hadToken.current && !auth.token) {
      controllers.current.forEach(controller => controller.abort());
      controllers.current.clear();
      setConversations([]);
      setActiveId(null);
      setScratch(blank());
      setDraftState('');
      setUsage(null);
      saved.current.clear();
    }
    hadToken.current = !!auth.token;
  }, [auth.token]);

  const active = conversations.find(item => item.id === activeId) ?? scratch;
  const pageCase = registered && registered.id === pageCaseId ? registered : null;
  const targetCaseId = active.caseId ?? pageCaseId;
  const targetCaseTitle = active.caseId ? active.caseTitle : pageCase?.title ?? null;
  const generating = active.messages.some(message => message.status === 'streaming');
  // `clock` re-evaluates this when a reset time passes.
  const limitReached = useMemo(() => isLimitReached(usage), [usage, clock]);

  // Opening another case moves to a conversation about it, so questions never go to the wrong case.
  useEffect(() => {
    if (!pageCaseId) return;
    if (active.caseId === pageCaseId || (!active.caseId && !active.messages.length)) return;
    if (!active.messages.length) { setScratch(blank()); setActiveId(null); return; }
    const existing = conversations.find(item => item.caseId === pageCaseId);
    if (existing) setActiveId(existing.id);
    else { setScratch(blank()); setActiveId(null); }
    // Only a change of page case switches conversations, not edits to the active one.
  }, [pageCaseId]);

  const update = useCallback((id: string, change: (conversation: Conversation) => Conversation) => {
    setConversations(current => current.map(item => item.id === id ? {...change(item), updatedAt: Date.now()} : item));
  }, []);
  const patchMessage = useCallback((conversationId: string, messageId: string, change: (message: AssistantMessage) => AssistantMessage) => {
    update(conversationId, conversation => ({...conversation, messages: conversation.messages.map(message => message.id === messageId ? change(message) : message)}));
  }, [update]);

  // A ref, not state: the player updates several times a second and the sidebar only reads it when sending.
  const playhead = useRef<{caseId: string | null; seconds: number | null}>({caseId: null, seconds: null});
  const setPlayhead = useCallback((caseId: string | null, seconds: number | null) => { playhead.current = {caseId, seconds}; }, []);

  const run = useCallback(async (conversationId: string, caseId: string, question: string, history: AssistantMessage[]) => {
    const messageId = uid();
    update(conversationId, conversation => ({...conversation, messages: [...conversation.messages, {id: messageId, role: 'assistant', text: '', status: 'streaming'}]}));
    const controller = new AbortController();
    controllers.current.set(conversationId, controller);
    const turns = history.filter(message => message.status === 'done' && message.text.trim())
      .slice(-HISTORY_TURNS).map(({role, text}) => ({role, text}));
    try {
      const position = playhead.current.caseId === caseId ? playhead.current.seconds : null;
      for await (const event of provider.stream({caseId, question, history: turns, token: auth.token, mediaTime: position}, controller.signal)) {
        if (controller.signal.aborted) break;
        if (event.type === 'delta') patchMessage(conversationId, messageId, message => ({...message, text: message.text + event.text}));
        else if (event.type === 'citations') patchMessage(conversationId, messageId, message => ({...message, citations: event.citations}));
        else if (event.type === 'usage') setUsage(event.usage);
      }
      patchMessage(conversationId, messageId, message => ({...message, status: controller.signal.aborted ? 'stopped' : 'done'}));
    } catch (reason) {
      if (controller.signal.aborted) {
        patchMessage(conversationId, messageId, message => ({...message, status: 'stopped'}));
      } else {
        const expired = reason instanceof Error && reason.message === 'SESSION_EXPIRED';
        patchMessage(conversationId, messageId, message => ({...message, status: 'error',
          error: expired ? 'Your session expired. Sign in again to continue.' : reason instanceof Error && reason.message ? reason.message : 'The assistant could not answer.'}));
        if (expired) auth.expire();
        // A refused question (429) or a failure may have changed what is left; show the current meter.
        else refreshUsage();
      }
    } finally {
      if (controllers.current.get(conversationId) === controller) controllers.current.delete(conversationId);
    }
  }, [auth, patchMessage, provider, refreshUsage, update]);

  const send = useCallback((raw: string) => {
    const question = raw.trim();
    if (!question || !auth.token || !targetCaseId || generating || limitReached) return;
    const conversation: Conversation = {
      ...active,
      caseId: targetCaseId,
      caseTitle: targetCaseTitle,
      title: active.messages.length ? active.title : question.length > 60 ? `${question.slice(0, 57)}…` : question,
      messages: [...active.messages, {id: uid(), role: 'user', text: question, status: 'done'}],
      draft: '',
      updatedAt: Date.now(),
    };
    setConversations(current => [conversation, ...current.filter(item => item.id !== conversation.id)].slice(0, MAX_CONVERSATIONS));
    setActiveId(conversation.id);
    setDraftState('');
    void run(conversation.id, targetCaseId, question, active.messages);
  }, [active, auth.token, generating, limitReached, run, targetCaseId, targetCaseTitle]);

  const stop = useCallback(() => { controllers.current.get(active.id)?.abort(); }, [active.id]);

  const regenerate = useCallback(() => {
    if (generating || limitReached || !active.caseId) return;
    const messages = active.messages;
    const lastUser = messages.map(message => message.role).lastIndexOf('user');
    if (lastUser < 0) return;
    const question = messages[lastUser].text;
    update(active.id, conversation => ({...conversation, messages: conversation.messages.slice(0, lastUser + 1)}));
    void run(active.id, active.caseId, question, messages.slice(0, lastUser));
  }, [active, generating, limitReached, run, update]);

  const newConversation = useCallback(() => { setScratch(blank()); setActiveId(null); setDraftState(''); }, []);
  const selectConversation = useCallback((id: string) => setActiveId(id), []);
  const deleteConversation = useCallback((id: string) => {
    controllers.current.get(id)?.abort();
    setConversations(current => current.filter(item => item.id !== id));
    if (activeId === id) { setActiveId(null); setScratch(blank()); }
    if (saved.current.delete(id) && auth.token) deleteAssistantConversation(id, auth.token).catch(() => { /* gone already */ });
  }, [activeId, auth.token]);
  // The unsent question belongs to its conversation, so it is still there after a reload or in another browser.
  const setDraft = useCallback((text: string) => {
    setDraftState(text);
    if (activeId) update(activeId, conversation => ({...conversation, draft: text}));
  }, [activeId, update]);
  const restored = useRef<string | null>(null);
  useEffect(() => {
    if (restored.current === activeId) return;
    restored.current = activeId;
    const conversation = conversations.find(item => item.id === activeId);
    if (conversation) setDraftState(conversation.draft ?? '');
  }, [activeId, conversations]);
  const bindCase = useCallback((caseId: string, title: string) => {
    if (conversations.some(item => item.id === active.id)) update(active.id, conversation => ({...conversation, caseId, caseTitle: title}));
    else setScratch(current => ({...current, caseId, caseTitle: title}));
  }, [active.id, conversations, update]);
  const registerCase = useCallback((facts: AssistantCaseFacts | null) => setRegistered(facts), []);

  const value = useMemo<AssistantContextValue>(() => ({
    open: layout.open, width: layout.width, expanded, setOpen, toggle, setWidth, setExpanded,
    conversations, active, targetCaseId, targetCaseTitle, pageCase, pageCaseId, generating, usage, limitReached, draft, setDraft,
    newConversation, selectConversation, deleteConversation, bindCase, send, stop, regenerate, registerCase, setPlayhead,
  }), [layout, expanded, setOpen, toggle, setWidth, conversations, active, targetCaseId, targetCaseTitle, pageCase, pageCaseId,
    generating, usage, limitReached, draft, newConversation, selectConversation, deleteConversation, bindCase, send, stop, regenerate, registerCase, setPlayhead]);

  return <Context.Provider value={value}>{children}</Context.Provider>;
}
