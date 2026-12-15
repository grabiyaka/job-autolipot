import { describe, expect, it } from 'vitest';
import { createJobPageProbe } from '../plugins/job-page-probe.js';

describe('job page probe', () => {
  const probeWith = (answer: () => Promise<Response>, sleeps: number[] = []) => {
    let clock = 0;
    return createJobPageProbe({
      timeoutMs: 1000, minIntervalMs: 2000, fetch: answer as typeof fetch, now: () => clock,
      sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    });
  };

  it('only 404 and 410 mean gone; 200, 403, 429, 5xx and network errors are unknown', async () => {
    for (const [status, expected] of [[404, 'gone'], [410, 'gone'], [200, 'unknown'], [403, 'unknown'], [429, 'unknown'], [503, 'unknown']] as const) {
      expect(await probeWith(async () => new Response('x', { status })).check('https://example.test/job')).toBe(expected);
    }
    expect(await probeWith(async () => { throw new TypeError('fetch failed'); }).check('https://example.test/job')).toBe('unknown');
  });

  it('keeps the interval between requests', async () => {
    const sleeps: number[] = [];
    const probe = probeWith(async () => new Response('', { status: 404 }), sleeps);
    await probe.check('https://example.test/1');
    await probe.check('https://example.test/2');
    expect(sleeps).toEqual([2000]);
  });
});
