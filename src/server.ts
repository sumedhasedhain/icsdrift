import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { analyze, MAX_BYTES } from './analyze.ts';
import type { Analysis, Occurrence, Options } from './analyze.ts';
import { selectRows, toRow, TZDATA, VERSION } from './output.ts';
import { RULES } from './rules.ts';
import { ianaZone, parseDateValue } from './time.ts';
import type { Zone } from './time.ts';

export interface ServeOptions {
  /** 0 picks a free port. */
  port: number;
  files: string[];
  load: (file: string) => { file: string; bytes: Uint8Array };
  options: Options;
}

const MAX_ZONES = 6;
const MAX_ROWS = 400;
const MAX_EVENTS = 500;

const asset = (name: string) => readFileSync(new URL(`../public/${name}`, import.meta.url));

const HEADERS = {
  // Everything the page needs comes from this server. Calendar text can never run as script.
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

class RequestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function serve({ port, files, load, options }: ServeOptions): Promise<Server> {
  const assets: Record<string, [Buffer, string]> = {
    '/': [asset('index.html'), 'text/html; charset=utf-8'],
    '/app.js': [asset('app.js'), 'text/javascript; charset=utf-8'],
    '/style.css': [asset('style.css'), 'text/css; charset=utf-8'],
    '/sample.ics': [asset('sample.ics'), 'text/calendar; charset=utf-8'],
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      const known = error instanceof RequestError;
      if (!known) console.error(error);
      send(
        response,
        known ? error.status : 500,
        JSON.stringify({
          error: known ? error.message : 'icsdrift failed on this input. See the terminal.',
        }),
      );
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // A page on another site can point its own host name at 127.0.0.1 (DNS rebinding). Its requests
    // carry that name, so only the names of this server are answered.
    const host = request.headers.host ?? '';
    const { port: listening } = server.address() as AddressInfo;
    if (![`127.0.0.1:${listening}`, `localhost:${listening}`].includes(host))
      throw new RequestError(403, 'This server answers only on 127.0.0.1 and localhost.');
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== `http://${host}`)
      throw new RequestError(403, 'Requests from other sites are not allowed.');

    // The target comes from the client and may be anything, such as "//" or "http://[".
    const url = URL.parse(request.url ?? '/', `http://${host}`);
    if (!url) throw new RequestError(400, 'The address is not valid.');
    const found = Object.hasOwn(assets, url.pathname) ? assets[url.pathname] : undefined;
    if (request.method === 'GET' && found) {
      send(response, 200, ...found);
    } else if (request.method === 'GET' && url.pathname === '/api/files') {
      send(
        response,
        200,
        JSON.stringify({ version: VERSION, tzdata: TZDATA, files, rules: RULES }),
      );
    } else if (request.method === 'GET' && url.pathname === '/api/analysis') {
      const name = files[Number(url.searchParams.get('file') ?? NaN)];
      if (name === undefined) throw new RequestError(404, 'There is no such file.');
      let input;
      try {
        input = load(name);
      } catch (error) {
        throw new RequestError(404, (error as Error).message);
      }
      send(response, 200, JSON.stringify(view(input.bytes, url.searchParams)));
    } else if (request.method === 'POST' && url.pathname === '/api/analysis') {
      if (request.headers['content-type']?.split(';')[0] !== 'text/calendar')
        throw new RequestError(415, 'Send the calendar as text/calendar.');
      send(response, 200, JSON.stringify(view(await body(request), url.searchParams)));
    } else {
      throw new RequestError(404, 'Not found.');
    }
  }

  // Choosing an event, a zone or a date does not change the file, so the last analysis is kept.
  let latest: { bytes: Uint8Array; analysis: Analysis } | undefined;
  function analysisOf(bytes: Uint8Array): Analysis {
    if (!latest || Buffer.compare(latest.bytes, bytes) !== 0)
      latest = { bytes, analysis: analyze(bytes, options) };
    return latest.analysis;
  }

  function view(bytes: Uint8Array, query: URLSearchParams) {
    const names = (query.get('zones') ?? '').split(',').filter(Boolean);
    if (names.length > MAX_ZONES)
      throw new RequestError(400, `At most ${MAX_ZONES} zones can be shown.`);
    const zones = names.map((name) => {
      const zone = ianaZone(name);
      if (!zone) throw new RequestError(400, `"${name}" is not an IANA time zone.`);
      return zone;
    });
    const fromText = query.get('from');
    const from = fromText ? parseDateValue(fromText.replaceAll('-', '')) : undefined;
    if (fromText && !from?.isDate)
      throw new RequestError(400, 'The start date must look like 2026-01-31.');

    const { findings, events } = analysisOf(bytes);
    const shownEvents = events.slice(0, MAX_EVENTS);
    // Occurrences are sent for one event only: rows, times zones, times events would be too many.
    const event = shownEvents[Number(query.get('event') ?? 0)];
    const range = { count: MAX_ROWS, ...(from && { from: from.wall }) };
    const { rows, shown, more } = event
      ? selectRows(event, range)
      : { rows: [], shown: [], more: false };
    return {
      findings,
      events: shownEvents.map(
        ({ uid, summary, line, endLine, timing, tzid, zoneSource, rrule }) => ({
          ...{ uid, summary, line, endLine, timing, tzid, zoneSource, rrule },
        }),
      ),
      moreEvents: events.length - shownEvents.length,
      more,
      rows: rows.map((row, i) => ({
        ...row,
        readings: zones.map((zone) => reading(shown[i]!, zone, event!.timing === 'date')),
      })),
    };
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

const reading = (o: Occurrence, zone: Zone, allDay: boolean) => {
  const { local, offset, end, ianaLocal, ianaEnd } = toRow(o, zone, allDay);
  return { local, offset, end, ianaLocal, ianaEnd };
};

function send(response: ServerResponse, status: number, body: string | Buffer, type?: string) {
  response.writeHead(status, {
    ...HEADERS,
    'Content-Type': type ?? 'application/json; charset=utf-8',
  });
  response.end(body);
}

async function body(request: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BYTES)
      throw new RequestError(413, `The file is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
