import type {ScreeningScope, ScreeningTask} from '../lib/api';
import {cardLabel, DETECTOR_CARDS, TASK_ORDER, TASK_QUESTION} from '../lib/screening-tasks';
import {flaggedFirst} from '../lib/report-presentation';

/**
 * Models that did not run because the investigator left their question unselected, listed by model
 * name for the file's media tab. "Nothing flagged" never covers these.
 */
export function NotScreened({scope}: {scope?: ScreeningScope | null}) {
  if (!scope?.tasks_not_screened.length) return null;
  const models = DETECTOR_CARDS.filter(card =>
    scope.tasks_not_screened.includes(card.task) && (!scope.media_tab || card.tabs.includes(scope.media_tab)));
  if (!models.length) return null;
  return <section className="screening-not-screened" aria-labelledby="not-screened-title">
    <h3 id="not-screened-title">Not screened</h3>
    <ul className="report-text-list">
      {models.map(card => <li key={card.id}><b>{cardLabel(card, scope.media_tab)}</b>: <span>{card.fallbackName}</span></li>)}
    </ul>
  </section>;
}

/** Requested questions in canonical order, each with the indices of the items that answer it. */
/** With `isFlagged`, flagged detectors lead within each question and questions with a flag lead the list. */
export function groupByTask<T extends {task?: ScreeningTask | null}>(scope: ScreeningScope, items: T[], isFlagged?: (item: T) => boolean) {
  const groups = TASK_ORDER.filter(task => scope.tasks_requested.includes(task)).map(task => {
    const entries = items.map((item, index) => ({item, index})).filter(entry => entry.item.task === task);
    return {task, question: TASK_QUESTION[task], items: isFlagged ? flaggedFirst(entries, entry => isFlagged(entry.item)) : entries};
  });
  return isFlagged ? flaggedFirst(groups, group => group.items.some(entry => isFlagged(entry.item))) : groups;
}
