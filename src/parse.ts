import type { Budget } from './rrule.ts';
import type { Report } from './rules.ts';

export interface Position {
  line: number;
  column: number;
}

export interface Property extends Position {
  /** Upper case. */
  name: string;
  /** Parameter names in upper case, values without their quotes. */
  params: Map<string, string[]>;
  value: string;
  valueAt: Position;
}

export interface Component extends Position {
  name: string;
  properties: Property[];
  children: Component[];
  /** Line of the matching END, or of the END that closed it by force. */
  endLine?: number;
}

/**
 * Reads the components of an iCalendar stream. It never throws on bad input: it reports the problem
 * and continues, so that one broken line does not hide the rest of the file.
 */
export function parse(bytes: Uint8Array, report: Report, budget: Budget): Component[] {
  // Unfolding works on bytes, because a fold may split a UTF-8 sequence (RFC 5545 3.1). In latin1
  // each byte is one character, so the text functions below are byte functions.
  let text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  if (text.startsWith('\u00ef\u00bb\u00bf')) text = text.slice(3);
  if (!text.trim()) {
    report('structure', { line: 1, column: 1 }, 'The file is empty.');
    return [];
  }

  const roots: Component[] = [];
  const stack: Component[] = [];
  /** How many components of each name are open, so that a stray END is recognised at once. */
  const open = new Map<string, number>();
  const format = new LineFormat(report);
  let pieces: string[] = [];
  let firstLine = 0;

  const flush = () => {
    if (pieces.length === 0) return;
    const property = parseLine(pieces, firstLine, report, format);
    pieces = [];
    budget.spend(10);
    if (!property) return;
    if (property.name === 'BEGIN') {
      const { line, column } = property;
      const name = property.value.trim().toUpperCase();
      const component: Component = { name, line, column, properties: [], children: [] };
      (stack.at(-1)?.children ?? roots).push(component);
      stack.push(component);
      open.set(name, (open.get(name) ?? 0) + 1);
    } else if (property.name === 'END') {
      close(stack, open, property, report);
    } else if (stack.length > 0) {
      stack.at(-1)!.properties.push(property);
    } else {
      report('structure', property, `${property.name} is outside BEGIN:VCALENDAR.`);
    }
  };

  const lines = /([^\r\n]*)(\r\n|\n|\r|$)/g;
  for (let line = 1; lines.lastIndex < text.length; line++) {
    budget.spend(5);
    const [, content, ending] = lines.exec(text) as unknown as [string, string, string];
    if (ending !== '\r\n' && ending !== '') format.bareEnding.add(line);
    if (content.length > 75) format.tooLong.add(line);
    if (/^[ \t]/.test(content) && pieces.length > 0) {
      pieces.push(content.slice(1));
    } else if (content === '') {
      flush();
      format.blank.add(line);
    } else {
      flush();
      pieces = [content];
      firstLine = line;
    }
  }
  flush();
  for (const component of stack)
    report(
      'structure',
      component,
      `BEGIN:${component.name} has no matching END:${component.name}.`,
    );
  format.finish();
  return roots;
}

/** Closes the innermost component of that name and everything still open inside it. */
function close(stack: Component[], open: Map<string, number>, end: Property, report: Report): void {
  const name = end.value.trim().toUpperCase();
  if (!open.get(name)) {
    report('structure', end, `END:${name} has no matching BEGIN:${name}.`);
    return;
  }
  // Each component is taken off once, so all calls together are linear in the size of the file.
  for (;;) {
    const component = stack.pop()!;
    component.endLine = end.line;
    open.set(component.name, open.get(component.name)! - 1);
    if (component.name === name) return;
    report('structure', component, `BEGIN:${component.name} is not closed before END:${name}.`);
  }
}

/** Collects line-level problems and reports each kind once per file. */
class LineFormat {
  bareEnding = new Tally();
  tooLong = new Tally();
  blank = new Tally();
  control = new Tally();
  encoding = new Tally();
  report: Report;

  constructor(report: Report) {
    this.report = report;
  }

  finish(): void {
    const kinds: [Tally, string][] = [
      [this.bareEnding, 'not ended by CRLF'],
      [this.tooLong, 'longer than 75 octets'],
      [this.blank, 'blank'],
      [this.control, 'with a control character'],
      [this.encoding, 'that are not valid UTF-8'],
    ];
    for (const [{ count, first }, what] of kinds)
      if (count > 0)
        this.report(
          'line-format',
          { line: first, column: 1 },
          `${count} ${count === 1 ? 'line' : 'lines'} ${what}, the first on line ${first}.`,
        );
  }
}

class Tally {
  count = 0;
  first = 0;
  add(line: number): void {
    if (this.count++ === 0) this.first = line;
  }
}

const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const decode = (latin1: string) => Buffer.from(latin1, 'latin1').toString('utf8');

function parseLine(
  pieces: string[],
  line: number,
  report: Report,
  format: LineFormat,
): Property | undefined {
  const raw = pieces.join('');
  let text = raw;
  // eslint-disable-next-line no-control-regex -- control characters are what this looks for
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(raw)) format.control.add(line);
  // eslint-disable-next-line no-control-regex -- anything outside ASCII needs decoding
  if (/[^\x00-\x7f]/.test(raw)) {
    text = decode(raw);
    try {
      strict.decode(Buffer.from(raw, 'latin1'));
    } catch {
      format.encoding.add(line);
    }
  }

  /** Maps an index in the unfolded text to the physical file. */
  const at = (index: number): Position => {
    const octets = Buffer.byteLength(text.slice(0, index));
    let start = 0;
    for (const [i, piece] of pieces.entries()) {
      if (octets < start + piece.length || i === pieces.length - 1) {
        const column = decode(piece.slice(0, octets - start)).length;
        return { line: line + i, column: column + (i === 0 ? 1 : 2) };
      }
      start += piece.length;
    }
    return { line, column: 1 };
  };

  const fail = (index: number, message: string) => {
    report('bad-line', at(index), message);
    return undefined;
  };

  const name = /^[A-Za-z0-9-]+/.exec(text)?.[0];
  if (!name || !/[:;]/.test(text[name.length] ?? '')) {
    const shown = text.length > 40 ? `${text.slice(0, 40)}...` : text;
    return fail(0, `"${shown}" does not begin with a property name followed by ":" or ";".`);
  }
  const params = new Map<string, string[]>();
  let i = name.length;
  while (text[i] === ';') {
    const eq = text.indexOf('=', i);
    const param = eq < 0 ? '' : text.slice(i + 1, eq);
    if (!/^[A-Za-z0-9-]+$/.test(param))
      return fail(i + 1, `${name} has a parameter without NAME=VALUE form.`);
    const values: string[] = [];
    i = eq;
    do {
      i++;
      let end: number;
      if (text[i] === '"') {
        end = text.indexOf('"', i + 1);
        if (end < 0) return fail(i, `The quoted value of ${param} is not closed.`);
        values.push(text.slice(i + 1, end));
        end++;
      } else {
        end = i;
        while (end < text.length && !/[;:,"]/.test(text[end]!)) end++;
        values.push(text.slice(i, end));
      }
      i = end;
    } while (text[i] === ',');
    params.set(param.toUpperCase(), values);
  }
  if (text[i] !== ':') return fail(i, `${name} has no ":" before its value.`);
  return {
    name: name.toUpperCase(),
    params,
    value: text.slice(i + 1),
    ...at(0),
    valueAt: at(i + 1),
  };
}

export const all = (component: Component, name: string) =>
  component.properties.filter((p) => p.name === name);

export const first = (component: Component, name: string) =>
  component.properties.find((p) => p.name === name);

/** RFC 5545 3.3.11. Unknown escapes keep their character. */
export const unescapeText = (value: string) =>
  value.replace(/\\(.)/gs, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
