import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {analyze, waitForJob} from './api';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json'}});
const html = (status: number) => new Response('<!DOCTYPE html><html>CloudFront error</html>', {status, headers: {'Content-Type': 'text/html'}});

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function settle<T>(promise: Promise<T>) {
  const outcome = promise.then(value => ({value}), error => ({error: error as Error}));
  await vi.runAllTimersAsync();
  return outcome;
}

it('submits the upload as a job and polls until the report is ready', async () => {
  const report = {analysis_id: 'case-1'};
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(json({job_id: 'job-1', status: 'queued'}, 202))
    .mockResolvedValueOnce(json({job_id: 'job-1', status: 'running'}))
    .mockResolvedValueOnce(json({job_id: 'job-1', status: 'done', result: report, status_code: 200}));
  vi.stubGlobal('fetch', fetchMock);
  const outcome = await settle(analyze(new File(['x'], 'clip.mp4'), 'token', {mediaTab: 'video', tasks: ['face_manipulation']}));
  expect(outcome).toEqual({value: report});
  expect(fetchMock.mock.calls[0][0]).toMatch(/\/v1\/analyze\/jobs$/);
  expect(fetchMock.mock.calls[1][0]).toMatch(/\/v1\/jobs\/job-1$/);
});

it('rides out proxy HTML error pages while polling instead of failing on JSON parsing', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(html(504))
    .mockResolvedValueOnce(html(502))
    .mockResolvedValueOnce(json({status: 'done', result: {ok: true}})));
  expect(await settle(waitForJob('job-1', null, 'failed'))).toEqual({value: {ok: true}});
});

it('reports the job error detail from the backend', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({status: 'error', status_code: 415, detail: 'Unsupported media type'})));
  const outcome = await settle(waitForJob('job-1', null, 'failed'));
  expect((outcome as {error: Error}).error.message).toBe('Unsupported media type');
});

it('gives up with a readable message after repeated proxy errors', async () => {
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => html(504)));
  const outcome = await settle(waitForJob('job-1', null, 'failed'));
  expect((outcome as {error: Error}).error.message).toBe('Lost contact with the server while waiting for results.');
});

it('shows a readable message when the submit itself gets an HTML error page', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(html(502)));
  const outcome = await settle(analyze(new File(['x'], 'clip.mp4'), null));
  expect((outcome as {error: Error}).error.message).toBe('The file could not be analyzed.');
});

it('signals an expired session while polling', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({detail: 'expired'}, 401)));
  const outcome = await settle(waitForJob('job-1', 'token', 'failed'));
  expect((outcome as {error: Error}).error.message).toBe('SESSION_EXPIRED');
});
