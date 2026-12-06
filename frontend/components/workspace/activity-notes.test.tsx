import {cleanup, fireEvent, render, screen, within} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {ActivityNotes} from './activity-notes';
import type {CaseComment} from '../../lib/workflow';


afterEach(cleanup);
const note = (id: string, body: string, parent_id: string | null = null, author = 'dps.employee'): CaseComment => ({
  id, author, author_role: 'investigator', body, finding_id: null, parent_id, timestamp_seconds: 1, mentions: [], resolved: false, created_at: '2026-11-28T00:00:00Z',
});

function setup(comments: CaseComment[], replyTo: string | null = null) {
  const onReply = vi.fn();
  render(<ActivityNotes comments={comments} comment="" replyTo={replyTo} onComment={vi.fn()} onReply={onReply} onSeek={vi.fn()} onResolve={vi.fn()} onSubmit={vi.fn()}/>);
  return {onReply};
}

it('nests replies, including replies to replies, under their root note', () => {
  setup([note('a', 'good'), note('b', 'not bad', 'a', 'alex'), note('c', 'agreed', 'b')]);
  const threads = screen.getAllByRole('listitem');
  expect(threads).toHaveLength(1);
  expect(within(threads[0]).getByText('not bad')).toBeTruthy();
  expect(within(threads[0]).getByText('@alex')).toBeTruthy();
});

it('collapses long threads and opens the reply box inside the thread', () => {
  const {onReply} = setup([note('a', 'root'), note('b', 'one', 'a'), note('c', 'two', 'a'), note('d', 'three', 'a')], 'a');
  expect(screen.queryByText('one')).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: 'View 1 earlier reply'}));
  expect(screen.getByText('one')).toBeTruthy();
  const thread = screen.getAllByRole('listitem')[0];
  expect(within(thread).getByRole('textbox', {name: 'Analysis comment'})).toBeTruthy();
  fireEvent.click(within(thread).getByRole('button', {name: 'Cancel'}));
  expect(onReply).toHaveBeenCalledWith(null);
});
