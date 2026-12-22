import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before } from 'node:test';
import { serve } from '../src/server.ts';
import { calendar, encode, options, vevent } from './helpers.ts';

let port = 0;
let server: Server;
const bytes = encode(calendar(...vevent('DTSTART:20200106T140000Z')));

before(async () => {
  const load = (file: string) => {
    if (file === 'gone.ics') throw new Error('Cannot read gone.ics: no such file');
    return { file, bytes };
  };
  server = await serve({ port: 0, files: ['a.ics', 'gone.ics'], load, options });
  port = (server.address() as AddressInfo).port;
});
after(() => server.close());

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

const send = (
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: Uint8Array } = {},
) =>
  new Promise<Reply>((resolve, reject) => {
    const { method = 'GET', headers = {}, body } = init;
    const req = request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
const post = (path: string, body: Uint8Array, headers = {}) =>
  send(path, { method: 'POST', body, headers: { 'Content-Type': 'text/calendar', ...headers } });

test('listens on 127.0.0.1 only', () => {
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  assert.equal(address.address, '127.0.0.1');
});

test('serves the page with a strict content security policy', async () => {
  const { status, headers } = await send('/');
  assert.equal(status, 200);
  assert.match(String(headers['content-security-policy']), /default-src 'none'; script-src 'self'/);
  assert.equal(headers['x-content-type-options'], 'nosniff');
});

test('refuses other host names and origins', async () => {
  assert.equal((await send('/api/files', { headers: { Host: 'evil.example' } })).status, 403);
  assert.equal((await send('/api/files', { headers: { Host: `localhost:${port}` } })).status, 200);
  assert.equal((await post('/api/analysis', bytes, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await post('/api/analysis', bytes, { Origin: 'null' })).status, 403);
});

test('serves only the files named at the start', async () => {
  assert.equal((await send('/api/analysis?file=0')).status, 200);
  for (const path of [
    '/api/analysis?file=9',
    '/api/analysis?file=../package.json',
    '/api/analysis',
    '/../package.json',
    '/package.json',
    '/constructor',
  ])
    assert.equal((await send(path)).status, 404, path);
  const gone = await send('/api/analysis?file=1');
  assert.equal(gone.status, 404);
  assert.match(gone.body, /no such file/);
});

test('analyses a posted calendar in the requested zones', async () => {
  const { status, body } = await post('/api/analysis?zones=Asia/Kathmandu,America/New_York', bytes);
  assert.equal(status, 200);
  assert.deepEqual(
    JSON.parse(body).rows[0].readings.map((r: { local: string }) => r.local),
    ['2020-01-06 19:45', '2020-01-06 09:00'],
  );
});

test('refuses wrong input with a reason', async () => {
  const wrongType = await send('/api/analysis', {
    method: 'POST',
    body: bytes,
    headers: { 'Content-Type': 'text/plain' },
  });
  assert.equal(wrongType.status, 415);
  assert.equal((await post('/api/analysis?zones=Mars/Base', bytes)).status, 400);
  assert.equal((await post('/api/analysis?zones=UTC,UTC,UTC,UTC,UTC,UTC,UTC', bytes)).status, 400);
  assert.equal((await post('/api/analysis?from=2026-13-01', bytes)).status, 400);
  assert.equal((await send('/api/files', { method: 'DELETE' })).status, 404);
});

test('a port in use is an error the caller can report', async () => {
  await assert.rejects(
    serve({ port, files: [], load: () => ({ file: '', bytes }), options }),
    /EADDRINUSE/,
  );
});

test('answers a malformed address with 400', async () => {
  for (const path of ['//', 'http://[']) {
    const { status, body } = await send(path);
    assert.equal(status, 400, path);
    assert.deepEqual(JSON.parse(body), { error: 'The address is not valid.' });
  }
});

test('sends the occurrences of the chosen event only', async () => {
  const two = encode(
    calendar(
      ...vevent('DTSTART:20200106T140000Z'),
      ...vevent('DTSTART:20200107T140000Z').map((l) => l.replace('UID:1', 'UID:2')),
    ),
  );
  const locals = async (event: string) =>
    JSON.parse((await post(`/api/analysis?event=${event}`, two)).body).rows.map(
      (r: { local: string }) => r.local,
    );
  assert.deepEqual(await locals('0'), ['2020-01-06 14:00']);
  assert.deepEqual(await locals('1'), ['2020-01-07 14:00']);
  for (const none of ['2', '-1', 'x']) assert.deepEqual(await locals(none), []);
});
