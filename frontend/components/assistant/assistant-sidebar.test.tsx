import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import type {AssistantEvent, AssistantProvider as Provider, AssistantRequest, AssistantUsage} from '../../lib/assistant';
import {AssistantProvider, useAssistantCase} from './assistant-context';
import {AssistantSidebar, AssistantToggle} from './assistant-sidebar';
import type {AssistantCaseFacts} from './case-context';

const nav = vi.hoisted(() => ({path: '/analyses/case-1'}));
const expire = vi.hoisted(() => vi.fn());
const getDashboard = vi.hoisted(() => vi.fn());
const store = vi.hoisted(() => ({saved: new Map<string, unknown>(), list: vi.fn(), save: vi.fn(), remove: vi.fn()}));
vi.mock('next/navigation', async importOriginal => ({...await importOriginal<typeof import('next/navigation')>(), usePathname: () => nav.path}));
vi.mock('../auth', () => ({useAuth: () => ({token: 'token', role: 'analyst', expire})}));
vi.mock('../../lib/workflow', async importOriginal => ({...await importOriginal<typeof import('../../lib/workflow')>(), getDashboard,
  listAssistantConversations: store.list, saveAssistantConversation: store.save, deleteAssistantConversation: store.remove}));

const FACTS: AssistantCaseFacts = {id: 'case-1', title: 'Interview.mp4', mediaKind: 'video', flagged: true, hasVideoModels: true, hasAudioModels: false, hasAttribution: false};

function scripted(answer: (request: AssistantRequest, signal: AbortSignal) => AsyncIterable<AssistantEvent>) {
  const calls: AssistantRequest[] = [];
  const provider: Provider = {stream(request, signal) { calls.push(request); return answer(request, signal); }};
  return {provider, calls};
}

function Page({facts}: {facts: AssistantCaseFacts | null}) {
  useAssistantCase(facts);
  return <button type="button">Page control</button>;
}

function renderApp(provider: Provider, facts: AssistantCaseFacts | null = FACTS) {
  return render(<AssistantProvider provider={provider}><AssistantToggle/><Page facts={facts}/><AssistantSidebar/></AssistantProvider>);
}

const sidebar = () => screen.getByRole('complementary', {name: 'DeepTrace Assistant'});
const input = () => screen.getByRole('textbox', {name: 'Message DeepTrace Assistant'}) as HTMLTextAreaElement;
const open = () => fireEvent.click(screen.getByRole('button', {name: 'Open DeepTrace Assistant'}));

beforeEach(() => {
  nav.path = '/analyses/case-1';
  store.saved.clear();
  store.list.mockImplementation(async () => [...store.saved.values()]);
  store.save.mockImplementation(async (id: string, body: Record<string, unknown>) => {
    const item = {id, case_title: 'Case', updated_at: new Date().toISOString(), ...body};
    store.saved.set(id, item);
    return item;
  });
  store.remove.mockImplementation(async (id: string) => { store.saved.delete(id); return null; });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear(); sessionStorage.clear(); });

it('opens from the top bar, shows case prompts, and streams a Markdown answer', async () => {
  const {provider, calls} = scripted(async function* () {
    yield {type: 'delta', text: 'Two detectors ran.\n\n| Model | Model score |\n'};
    yield {type: 'delta', text: '| --- | --- |\n| EfficientNet-B4 | 0.81 |'};
    yield {type: 'citations', citations: [{finding_id: 'f-1', start_time: 4}]};
    yield {type: 'done', provider: 'rules'};
  });
  renderApp(provider);
  expect(screen.queryByRole('complementary')).toBeNull();
  open();
  expect(within(sidebar()).getByRole('heading', {name: 'Ask about this case'})).toBeTruthy();
  // Opening focuses the composer, and the main page stays in the document and usable.
  expect(document.activeElement).toBe(input());
  expect(screen.getByRole('button', {name: 'Page control'})).toBeTruthy();

  fireEvent.click(within(sidebar()).getByRole('button', {name: /Explain these detection results/}));
  expect(await screen.findByRole('cell', {name: 'EfficientNet-B4'})).toBeTruthy();
  expect(screen.getByRole('columnheader', {name: 'Model score'})).toBeTruthy();
  expect(screen.getByRole('link', {name: 'Finding at 00:04.0'}).getAttribute('href')).toBe('/analyses/case-1/#finding-f-1');
  expect(calls[0]).toMatchObject({caseId: 'case-1', history: [], token: 'token'});
  expect(screen.getByText('Interview.mp4')).toBeTruthy();
});

it('sends on Enter, keeps Shift+Enter for a new line, and passes earlier turns as history', async () => {
  const {provider, calls} = scripted(async function* (request) {
    yield {type: 'delta', text: `Answer to: ${request.question}`};
  });
  renderApp(provider);
  open();
  fireEvent.change(input(), {target: {value: 'first question'}});
  fireEvent.keyDown(input(), {key: 'Enter', shiftKey: true});
  expect(calls).toHaveLength(0);
  fireEvent.keyDown(input(), {key: 'Enter'});
  expect(await screen.findByText('Answer to: first question')).toBeTruthy();
  expect(input().value).toBe('');

  fireEvent.change(input(), {target: {value: 'second'}});
  fireEvent.keyDown(input(), {key: 'Enter'});
  await screen.findByText('Answer to: second');
  expect(calls[1].history).toEqual([
    {role: 'user', text: 'first question'},
    {role: 'assistant', text: 'Answer to: first question'},
  ]);
});

it('stops a running answer and regenerates it', async () => {
  let attempt = 0;
  const {provider, calls} = scripted(async function* (_request, signal) {
    attempt += 1;
    if (attempt === 1) {
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
    }
    yield {type: 'delta', text: 'Fresh answer'};
  });
  renderApp(provider);
  open();
  fireEvent.change(input(), {target: {value: 'slow question'}});
  fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
  expect(await screen.findByText('Reading the case…')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name: 'Stop generating'}));
  expect(await screen.findByText('Stopped before an answer arrived.')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', {name: 'Regenerate response'}));
  expect(await screen.findByText('Fresh answer')).toBeTruthy();
  expect(screen.queryByText('Stopped before an answer arrived.')).toBeNull();
  expect(calls[1]).toMatchObject({question: 'slow question', history: []});
});

it('shows errors with a retry, and expires the session on 401', async () => {
  let fail: Error | null = new Error('The assistant is unavailable.');
  const {provider} = scripted(async function* () {
    if (fail) throw fail;
    yield {type: 'delta', text: 'Recovered'};
  });
  renderApp(provider);
  open();
  fireEvent.change(input(), {target: {value: 'question'}});
  fireEvent.keyDown(input(), {key: 'Enter'});
  expect((await screen.findByRole('alert')).textContent).toBe('The assistant is unavailable.');
  fail = null;
  fireEvent.click(screen.getByRole('button', {name: 'Retry'}));
  expect(await screen.findByText('Recovered')).toBeTruthy();

  fail = new Error('SESSION_EXPIRED');
  fireEvent.click(screen.getByRole('button', {name: 'Regenerate response'}));
  expect((await screen.findByRole('alert')).textContent).toMatch(/session expired/);
  expect(expire).toHaveBeenCalled();
});

it('copies a response', async () => {
  const writeText = vi.fn(async () => {});
  Object.assign(navigator, {clipboard: {writeText}});
  const {provider} = scripted(async function* () { yield {type: 'delta', text: '**Bold** answer'}; });
  renderApp(provider);
  open();
  fireEvent.change(input(), {target: {value: 'q'}});
  fireEvent.keyDown(input(), {key: 'Enter'});
  await screen.findByText('Bold');
  await act(async () => { fireEvent.click(screen.getByRole('button', {name: 'Copy response'})); });
  expect(writeText).toHaveBeenCalledWith('**Bold** answer');
  expect(screen.getByRole('button', {name: 'Copied'})).toBeTruthy();
});

it('remembers open state and width, resizes from the keyboard, and expands', () => {
  const {provider} = scripted(async function* () {});
  const first = renderApp(provider);
  open();
  const divider = screen.getByRole('separator', {name: 'Resize assistant'});
  expect(divider.getAttribute('aria-valuenow')).toBe('400');
  fireEvent.keyDown(divider, {key: 'ArrowLeft'});
  expect(divider.getAttribute('aria-valuenow')).toBe('424');
  expect(JSON.parse(localStorage.getItem('deeptrace-assistant')!)).toEqual({open: true, width: 424});
  fireEvent.click(screen.getByRole('button', {name: 'Expand assistant'}));
  expect(sidebar().dataset.expanded).toBe('true');
  expect(screen.queryByRole('separator')).toBeNull();
  // Escape leaves expanded mode first, then collapses and returns focus to the top-bar button.
  fireEvent.keyDown(sidebar(), {key: 'Escape'});
  expect(sidebar().dataset.expanded).toBe('false');
  first.unmount();

  // A refresh (fresh provider) restores the sidebar as it was.
  renderApp(provider);
  expect(screen.getByRole('separator', {name: 'Resize assistant'}).getAttribute('aria-valuenow')).toBe('424');
  fireEvent.click(screen.getByRole('button', {name: 'Collapse assistant'}));
  expect(screen.queryByRole('complementary')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Open DeepTrace Assistant'}));
  expect(JSON.parse(localStorage.getItem('deeptrace-assistant')!).open).toBe(false);
});

it('asks for a case off case pages, and keeps history across conversations', async () => {
  nav.path = '/queue';
  getDashboard.mockResolvedValue({screening: [{id: 'case-9', title: 'Voicemail.wav', status: 'AI_SCREENING_COMPLETE', owner: 'a', media_kind: 'audio', created_at: '', finding_count: 2, legacy_report_id: null}], recently_reported: []});
  const {provider, calls} = scripted(async function* (request) { yield {type: 'delta', text: `About ${request.caseId}`}; });
  renderApp(provider, null);
  open();
  expect(input().disabled).toBe(true);
  fireEvent.click(await screen.findByRole('button', {name: /Voicemail\.wav/}));
  expect(input().disabled).toBe(false);
  fireEvent.click(screen.getByRole('button', {name: /Explain these detection results/}));
  expect(await screen.findByText('About case-9')).toBeTruthy();
  expect(calls[0].caseId).toBe('case-9');

  fireEvent.click(screen.getByRole('button', {name: 'New conversation'}));
  expect(screen.getByRole('heading', {name: 'Choose a case to begin'})).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name: 'Conversation history'}));
  const row = screen.getByRole('button', {name: /^Summarize the findings in this case/});
  expect(row.textContent).toContain('Voicemail.wav');
  fireEvent.click(row);
  expect(screen.getByText('About case-9')).toBeTruthy();
  // Conversations are saved to the account, so they appear in any browser.
  await waitFor(() => expect(store.save).toHaveBeenCalled());
  expect([...store.saved.values()]).toHaveLength(1);
});

it('moves to a conversation about the case when another case opens', async () => {
  const {provider} = scripted(async function* (request) { yield {type: 'delta', text: `About ${request.caseId}`}; });
  const view = renderApp(provider);
  open();
  fireEvent.change(input(), {target: {value: 'q'}});
  fireEvent.keyDown(input(), {key: 'Enter'});
  await screen.findByText('About case-1');

  nav.path = '/analyses/case-2';
  view.rerender(<AssistantProvider provider={provider}><AssistantToggle/><Page facts={{...FACTS, id: 'case-2', title: 'Other.mp4'}}/><AssistantSidebar/></AssistantProvider>);
  await waitFor(() => expect(screen.queryByText('About case-1')).toBeNull());
  expect(screen.getByRole('heading', {name: 'Ask about this case'})).toBeTruthy();
});

const USAGE: AssistantUsage = {limited: true, exhausted: false, percent_used: 40, messages_used: 20, messages_limit: 50, tokens_used: 1000, tokens_limit: 400000, resets_at: null};

it('warns near the usage cap and updates the meter from answers', async () => {
  const {provider} = scripted(async function* () {
    yield {type: 'delta', text: 'Answer'};
    yield {type: 'usage', usage: {...USAGE, percent_used: 90, messages_used: 45}};
  });
  provider.usage = vi.fn(async () => USAGE);
  renderApp(provider);
  open();
  await waitFor(() => expect(provider.usage).toHaveBeenCalledWith('token'));
  // Under 80% nothing is shown.
  expect(screen.queryByText(/left in your 24-hour limit/)).toBeNull();
  fireEvent.change(input(), {target: {value: 'q'}});
  fireEvent.keyDown(input(), {key: 'Enter'});
  expect(await screen.findByText('5 questions left in your 24-hour limit')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', {name: 'Conversation history'}));
  expect(within(screen.getByRole('region', {name: 'Assistant usage'})).getByText(/45 of 50 questions/)).toBeTruthy();
});

it('locks the composer while the limit is reached and refreshes usage after a refused question', async () => {
  const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const {provider, calls} = scripted(async function* () { throw new Error('You have reached your assistant limit for the last 24 hours.'); });
  provider.usage = vi.fn(async () => USAGE);
  renderApp(provider);
  open();
  await waitFor(() => expect(provider.usage).toHaveBeenCalledTimes(1));
  provider.usage = vi.fn(async () => ({...USAGE, exhausted: true, percent_used: 100, messages_used: 50, resets_at: later}));
  fireEvent.change(input(), {target: {value: 'q'}});
  fireEvent.keyDown(input(), {key: 'Enter'});
  expect((await screen.findByRole('alert')).textContent).toMatch(/assistant limit/);
  expect(await screen.findByText('Question limit reached.')).toBeTruthy();
  expect(input().disabled).toBe(true);
  expect(screen.queryByRole('button', {name: 'Retry'})).toBeNull();
  expect(calls).toHaveLength(1);
});

it('restores conversations and the unsent question from the account in any browser', async () => {
  store.saved.set('saved-1', {id: 'saved-1', case_id: 'case-1', case_title: 'Interview.mp4', title: 'Vocoder check',
    updated_at: '2026-12-02T10:00:00Z', draft: 'And the face at 4 s?', messages: [
      {id: 'u1', role: 'user', text: 'Why was this not flagged?', status: 'done'},
      {id: 'a1', role: 'assistant', text: 'LFCC-LCNN scored below its threshold.', status: 'done'},
    ]});
  const {provider} = scripted(async function* () { yield {type: 'delta', text: 'ok'}; });
  renderApp(provider);
  open();
  expect(await within(sidebar()).findByText('LFCC-LCNN scored below its threshold.')).toBeTruthy();
  await waitFor(() => expect(input().value).toBe('And the face at 4 s?'));

  fireEvent.change(input(), {target: {value: 'And the voice?'}});
  await waitFor(() => expect(store.save).toHaveBeenCalledWith('saved-1', expect.objectContaining({draft: 'And the voice?'}), 'token'));
});
