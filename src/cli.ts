#!/usr/bin/env node
import { openSync, readSync, closeSync, fstatSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { analyze, defaultOptions, MAX_BYTES } from './analyze.ts';
import type { Options } from './analyze.ts';
import {
  checkJson,
  checkSarif,
  checkText,
  expandJson,
  expandText,
  explainText,
  listRules,
  printable,
  reaches,
  TZDATA,
  VERSION,
} from './output.ts';
import type { FileResult } from './output.ts';
import { RULES, SEVERITIES } from './rules.ts';
import type { RuleId, Severity } from './rules.ts';
import { serve } from './server.ts';
import { ianaZone, parseDateValue } from './time.ts';

const HELP = `icsdrift ${VERSION} - finds the calendar-file bugs that make meetings appear at the wrong time

Usage
  icsdrift check FILE...    Report problems
  icsdrift expand FILE...   List the occurrences of each event
  icsdrift explain [RULE]   Explain a rule, or list all rules
  icsdrift serve [FILE...]  Open the timeline viewer on http://127.0.0.1:4104

FILE may be "-" for standard input, except with serve.

Options for check
  --format text|json|sarif  Output format (default text)
  --fail-on LEVEL           Exit 1 at error, warning or info; or never (default error)

Options for expand
  --tz ZONE                 Show times in this IANA zone (default: the event's own)
  --from YYYY-MM-DD         Leave out earlier occurrences
  --count N                 Occurrences per event (default 10)
  --format text|json        Output format (default text)

Options for serve
  --port N                  Port on 127.0.0.1 (default 4104)

Options for check, expand and serve
  --years N                 Follow repeating events this many years (default 5, at most 50)
  --as-of YYYY-MM-DD        Count those years from this date instead of today
  --max-occurrences N       Occurrences checked per event (default 10000, at most 100000)

  --help, --version

Exit codes: 0 no finding at the --fail-on level, 1 findings, 2 wrong usage or unreadable file.
IANA time zone data: ${TZDATA}, from Node.js.`;

class UsageError extends Error {}

function wholeNumber(name: string, text: string | undefined, max: number): number | undefined {
  if (text === undefined) return undefined;
  const n = /^\d{1,7}$/.test(text) ? Number(text) : 0;
  if (n < 1 || n > max) throw new UsageError(`--${name} must be a whole number from 1 to ${max}.`);
  return n;
}

function date(name: string, text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const value = /^\d{4}-\d\d-\d\d$/.test(text) && parseDateValue(text.replaceAll('-', ''));
  if (!value) throw new UsageError(`--${name} must be a date like 2026-01-31.`);
  return value.wall;
}

function oneOf<T extends string>(name: string, text: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(text))
    throw new UsageError(`--${name} must be one of: ${allowed.join(', ')}.`);
  return text as T;
}

/** Reads at most one byte more than the limit, so that a huge or endless input is not loaded. */
function readInput(file: string): Uint8Array {
  const fd = file === '-' ? 0 : openSync(file, 'r');
  try {
    if (fd !== 0 && fstatSync(fd).isDirectory()) throw new Error('is a directory');
    const chunks: Buffer[] = [];
    let size = 0;
    while (size <= MAX_BYTES) {
      const chunk = Buffer.alloc(65536);
      let n: number;
      try {
        n = readSync(fd, chunk);
      } catch (error) {
        // Windows reports the end of a pipe as an error.
        if ((error as NodeJS.ErrnoException).code === 'EOF') break;
        throw error;
      }
      if (n === 0) break;
      chunks.push(chunk.subarray(0, n));
      size += n;
    }
    return Buffer.concat(chunks);
  } finally {
    if (fd !== 0) closeSync(fd);
  }
}

function readFiles(files: string[]): { file: string; bytes: Uint8Array }[] {
  if (files.indexOf('-') !== files.lastIndexOf('-'))
    throw new UsageError('Standard input ("-") can be given only once.');
  return files.map((file) => {
    try {
      const inside = relative(process.cwd(), file);
      const name =
        isAbsolute(file) && !inside.startsWith('..') && !isAbsolute(inside) ? inside : file;
      return { file: file === '-' ? 'stdin' : name, bytes: readInput(file) };
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      const reason = { ENOENT: 'no such file', EACCES: 'permission denied' }[code ?? ''] ?? message;
      throw new UsageError(`Cannot read ${file}: ${reason}`);
    }
  });
}

async function main(argv: string[]): Promise<number> {
  const string = { type: 'string' } as const;
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        format: string,
        'fail-on': string,
        tz: string,
        from: string,
        count: string,
        port: string,
        years: string,
        'as-of': string,
        'max-occurrences': string,
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  const [command, ...args] = positionals;
  if (values.version) {
    console.log(`icsdrift ${VERSION} (IANA tzdata ${TZDATA})`);
    return 0;
  }
  if (values.help || !command) {
    console.log(HELP);
    return values.help ? 0 : 2;
  }

  const shared = ['years', 'as-of', 'max-occurrences'];
  const accepted: Record<string, string[]> = {
    check: ['format', 'fail-on', ...shared],
    expand: ['format', 'tz', 'from', 'count', ...shared],
    explain: [],
    serve: ['port', ...shared],
  };
  const allowed = accepted[command];
  if (!allowed) throw new UsageError(`Unknown command "${command}".`);
  for (const name of Object.keys(values))
    if (!allowed.includes(name)) throw new UsageError(`--${name} is not an option of ${command}.`);

  if (command === 'explain') {
    const [rule] = args;
    if (rule !== undefined && !Object.hasOwn(RULES, rule))
      throw new UsageError(`Unknown rule "${rule}". Run "icsdrift explain" for the list.`);
    console.log(rule === undefined ? listRules() : explainText(rule as RuleId));
    return 0;
  }

  const options: Options = defaultOptions();
  options.years = wholeNumber('years', values.years, 50) ?? options.years;
  options.asOf = date('as-of', values['as-of']) ?? options.asOf;
  options.maxOccurrences =
    wholeNumber('max-occurrences', values['max-occurrences'], 100_000) ?? options.maxOccurrences;

  if (command === 'serve') {
    if (args.includes('-'))
      throw new UsageError(
        'serve reads its files again on every request, so it cannot use standard input. Save the calendar to a file.',
      );
    const port = wholeNumber('port', values.port, 65535) ?? 4104;
    readFiles(args); // Report an unreadable file now rather than in the browser.
    // Files are read again for each request, so that reloading the page shows the current content.
    const server = await serve({
      port,
      files: args,
      load: (file) => readFiles([file])[0]!,
      options,
    });
    console.log(`icsdrift viewer: http://127.0.0.1:${port}\nPress Ctrl+C to stop.`);
    await new Promise<void>((resolve) => {
      process.once('SIGINT', () => server.close(() => resolve()));
    });
    return 0;
  }

  if (args.length === 0) throw new UsageError(`${command} needs at least one file.`);
  const formats =
    command === 'check' ? (['text', 'json', 'sarif'] as const) : (['text', 'json'] as const);
  const format = oneOf<string>('format', values.format ?? 'text', formats);
  const threshold = oneOf('fail-on', values['fail-on'] ?? 'error', [...SEVERITIES, 'never']);
  const zone = values.tz === undefined ? undefined : ianaZone(values.tz);
  if (values.tz !== undefined && !zone)
    throw new UsageError(`"${values.tz}" is not an IANA time zone, such as Europe/Berlin.`);
  const from = date('from', values.from);
  const count = wholeNumber('count', values.count, 100_000) ?? 10;

  const results: FileResult[] = readFiles(args).map(({ file, bytes }) => ({
    file,
    ...analyze(bytes, options),
  }));
  const json = (value: unknown) => JSON.stringify(value, null, 2);

  if (command === 'expand') {
    const range = { count, ...(zone && { zone }), ...(from !== undefined && { from }) };
    console.log(
      format === 'json' ? json(expandJson(results, range, options)) : expandText(results, range),
    );
    // Rows alone could look complete when part of the file was unusable.
    const errors = results.flatMap((r) => r.findings).filter((f) => f.severity === 'error').length;
    if (errors > 0)
      console.error(`${errors} error(s) found in the input. Run "icsdrift check" for details.`);
    return 0;
  }

  if (format === 'json') console.log(json(checkJson(results, options)));
  else if (format === 'sarif') console.log(json(checkSarif(results)));
  else console.log(checkText(results, options));
  if (threshold === 'never') return 0;
  return reaches(
    results.flatMap((r) => r.findings),
    threshold as Severity,
  )
    ? 1
    : 0;
}

// A closed pipe ("icsdrift check big.ics | head") is not an error.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error;
});

try {
  // Setting the code instead of calling exit() lets a slow pipe receive all of the output.
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof UsageError) && (error as NodeJS.ErrnoException).code !== 'EADDRINUSE')
    throw error;
  console.error(`icsdrift: ${printable((error as Error).message)}`);
  if (error instanceof UsageError) console.error('Run "icsdrift --help" for usage.');
  process.exitCode = 2;
}
