import {afterEach, expect, it} from 'vitest';
import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import {GuideButton, GuidedTour} from './guided-tour';
import {EMPTY_FINDINGS, EMPTY_QUEUE, guideForSurface, isTourSeen} from './tour-copy';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function anchors() {
  return <>
    <div data-tour="drop">Drop</div>
    <div data-tour="checks">Checks</div>
    <a data-tour="open-case" href="/analyses/1">Open workspace</a>
    <div data-tour="review-evidence">Evidence</div>
    <div data-tour="review-submit">Submit</div>
  </>;
}

it('does not show a tour twice for the same user', () => {
  const {unmount} = render(<>{anchors()}<GuidedTour tourId="detector" userKey="ada" autoStart/></>);
  expect(screen.getByRole('dialog').textContent).toContain('Drop a file to start.');
  fireEvent.click(screen.getByRole('button', {name: 'Skip'}));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(isTourSeen('ada', 'detector')).toBe(true);
  unmount();
  render(<>{anchors()}<GuidedTour tourId="detector" userKey="ada" autoStart/></>);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('closes the tour with Escape', () => {
  render(<GuidedTour tourId="detector" userKey="ada" autoStart/>);
  fireEvent.keyDown(window, {key: 'Escape'});
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(isTourSeen('ada', 'detector')).toBe(true);
});

it('replays a dismissed tour from Guide', () => {
  render(<>
    {anchors()}
    <GuidedTour tourId="detector" userKey="ada" autoStart/>
    <GuideButton tourId="detector" userKey="ada"/>
  </>);
  fireEvent.click(screen.getByRole('button', {name: 'Skip'}));
  fireEvent.click(screen.getByRole('button', {name: 'Guide'}));
  expect(screen.getByRole('dialog').textContent).toContain('Drop a file to start.');
  expect(isTourSeen('ada', 'detector')).toBe(false);
});

it('shows the create-report step on the review tour for every role', () => {
  for (const role of ['investigator', 'administrator']) expect(guideForSurface(role, 'review', 'AI_SCREENING_COMPLETE').tourId).toBe('review');
  const guide = guideForSurface('investigator', 'review', 'AI_SCREENING_COMPLETE');
  render(<>{anchors()}<GuidedTour tourId={guide.tourId} userKey="ida" autoStart/></>);
  fireEvent.click(screen.getByRole('button', {name: 'Next'}));
  expect(screen.getByRole('dialog').textContent).toContain('Create report publishes it to Reports');
  expect(screen.getByRole('dialog').textContent).not.toContain('supervisor');
});

it('keeps empty-state teaching on the same next action', () => {
  expect(EMPTY_FINDINGS).toMatch(/was screened/);
  expect(EMPTY_FINDINGS).toMatch(/does not establish authenticity/);
  expect(EMPTY_QUEUE).toMatch(/Start a scan/);
});

it('keeps help available without opening unsolicited popups', () => {
  for (const role of ['investigator', 'administrator']) {
    for (const surface of ['detector', 'case', 'review'] as const) {
      expect(guideForSurface(role, surface, 'AI_SCREENING_COMPLETE').autoStart).toBe(false);
    }
  }
});
