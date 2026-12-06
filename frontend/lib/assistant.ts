import {askAssistant, getAssistantUsage, type AssistantUsage} from './workflow';

export type {AssistantUsage};

/**
 * AI provider contract for the DeepTrace Assistant sidebar.
 *
 * The UI only talks to an `AssistantProvider`, so the transport can change without touching components.
 * Answers always come from the backend, which reads the stored case record itself: the browser sends the
 * question and recent turns, never scores, so the assistant cannot be handed results the case does not hold.
 */

export type AssistantCitation = {finding_id: string; start_time?: number};
export type AssistantTurn = {role: 'user'|'assistant'; text: string};

export interface AssistantRequest {
  caseId: string;
  question: string;
  /** Earlier completed turns, oldest first (backend accepts at most 12). */
  history: AssistantTurn[];
  token: string | null;
  /** Player position (seconds) on the case's workspace, so "this frame" has a meaning; null when no player. */
  mediaTime?: number | null;
}

export type AssistantEvent =
  | {type: 'delta'; text: string}
  | {type: 'citations'; citations: AssistantCitation[]}
  | {type: 'usage'; usage: AssistantUsage}
  | {type: 'done'; provider?: string};

export interface AssistantProvider {
  /** Yields answer events until the answer is complete. Aborting `signal` must stop the request. */
  stream(request: AssistantRequest, signal: AbortSignal): AsyncIterable<AssistantEvent>;
  /** The caller's usage against the assistant caps; providers without caps omit it. */
  usage?(token: string | null): Promise<AssistantUsage>;
}

/** Turns of history sent with each question. */
export const HISTORY_TURNS = 8;
/** Mirrors backend `AssistantIn.question` max_length. */
export const QUESTION_MAX = 2000;
/** Mirrors backend `AssistantTurn.text` max_length. */
const TURN_MAX = 4000;

/**
 * The backend case assistant (`POST /v1/analyses/{id}/assistant`; rules, Gemini or Bedrock behind it).
 * That endpoint returns the whole answer in one response, so it arrives as a single delta. A streaming
 * endpoint can replace this provider without UI changes.
 */
export const caseAssistantProvider: AssistantProvider = {
  async *stream({caseId, question, history, token, mediaTime}, signal) {
    const trimmed = history.map(turn => ({role: turn.role, text: turn.text.slice(0, TURN_MAX)}));
    const result = await askAssistant(caseId, question, token, trimmed, signal, mediaTime);
    yield {type: 'delta', text: result.answer};
    if (result.citations?.length) yield {type: 'citations', citations: result.citations};
    if (result.usage) yield {type: 'usage', usage: result.usage};
    yield {type: 'done', provider: result.provider};
  },
  usage: token => getAssistantUsage(token),
};
