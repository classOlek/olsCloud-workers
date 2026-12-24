import { describe, expect, it } from 'vitest';
import { FakeClock } from '../rate-limit/clock.js';
import { createWeb, isSameFile } from './web.js';

const FILE = 'https://example.invalid/a.json';

function setup(...answers: (Response | Error)[]) {
  const requests: Request[] = [];
  const clock = new FakeClock(0);
  const fetchFn: typeof fetch = (url, init) => {
    requests.push(new Request(url, init));
    const answer = answers.shift()!;
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };
  return { web: createWeb('agent/1.0 (mail)', clock, fetchFn), clock, requests };
}

describe('isSameFile', () => {
  it.each([
    ['"6b2d1352-66bb51"', '"6b2d132e-66bb51"', true, 'one deployment, dated by two servers'],
    ['"6b2d1352-66bb51"', '"6b2d1352-66bb52"', false, 'another size'],
    ['"6b2d1352-66bb51"', '"6b2e1352-66bb51"', false, 'a later deployment'],
    ['"abc"', '"abd"', false, 'other hosts'],
  ])('%s and %s: %s (%s)', (a, b, same) => {
    expect(isSameFile(a, b)).toBe(same);
  });
});

describe('createWeb', () => {
  it('names itself and reads the etag without the compression mark', async () => {
    const { web, requests } = setup(new Response(null, { headers: { etag: 'W/"1"' } }));
    expect(await web.etag(FILE)).toBe('"1"');
    expect(requests[0]!.method).toBe('HEAD');
    expect(requests[0]!.headers.get('user-agent')).toBe('agent/1.0 (mail)');
  });

  it('repeats after a lost connection, and waits as long as it is told', async () => {
    const busy = new Response(null, { status: 429, headers: { 'retry-after': '30' } });
    const { web, clock } = setup(new Error('reset'), busy, new Response('ok'));
    expect((await web.get(FILE))?.body).toEqual(new TextEncoder().encode('ok'));
    expect(clock.now()).toBe(32_000);
  });

  it('gives up when the wait is long, and never repeats a refusal', async () => {
    const later = new Response(null, { status: 429, headers: { 'retry-after': '3600' } });
    for (const answer of [later, new Response(null, { status: 403 })]) {
      const { web, requests } = setup(answer);
      await expect(web.get(FILE)).rejects.toThrow(`HTTP ${answer.status}`);
      expect(requests).toHaveLength(1);
    }
  });

  it('tells a missing file from a failure', async () => {
    const { web } = setup(new Response(null, { status: 404 }));
    expect(await web.get(FILE)).toBeUndefined();
  });
});
