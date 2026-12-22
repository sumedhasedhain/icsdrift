// All calendar text reaches the page through textContent, never through markup.
const $ = (id) => document.getElementById(id);
const PAGE = 100;

/** Builds an element: el('p', { className: 'x' }, 'text', child). */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== undefined && c !== false));
  return node;
}

const state = {
  info: undefined,
  /** { index } for a file named on the command line, or { name, text } for one opened here. */
  source: undefined,
  zones: [],
  data: undefined,
  /** The source that `data` came from. */
  shown: undefined,
  selected: 0,
  limit: PAGE,
};
let request = 0;

function showError(message) {
  $('error').textContent = message ?? '';
  $('error').hidden = !message;
}

async function api(path, init) {
  let response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new Error('The icsdrift server does not answer. Start it again and reload this page.');
  }
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body;
}

async function load(selected = state.selected) {
  const id = ++request;
  $('main').setAttribute('aria-busy', 'true');
  const query = new URLSearchParams({ zones: state.zones.join(','), event: selected });
  if ($('from').value) query.set('from', $('from').value);
  try {
    const { source } = state;
    let data;
    if (source.index !== undefined) {
      query.set('file', source.index);
      data = await api(`/api/analysis?${query}`);
    } else {
      data = await api(`/api/analysis?${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/calendar' },
        body: source.bytes,
      });
    }
    // A slower, older request must not replace a newer result.
    if (id !== request) return false;
    state.data = data;
    if (selected !== state.selected || state.source !== state.shown) state.limit = PAGE;
    state.shown = state.source;
    state.selected = selected;
    showError();
    render();
    return true;
  } catch (error) {
    if (id === request) showError(error.message);
    return false;
  } finally {
    if (id === request) $('main').setAttribute('aria-busy', 'false');
  }
}

async function openSource(source) {
  state.source = source;
  $('from').value = '';
  if (!(await load(0))) return;
  if (state.zones.length > 0) return;
  // Begin with the zones the file is about, then the viewer's own.
  const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const used = state.data.events.map((e) => e.tzid).filter(isZone);
  state.zones = [...new Set([...used, own, 'UTC'])].slice(0, 3);
  await load();
}

const isZone = (name) => {
  try {
    return (
      /[/]|^UTC$/.test(name ?? '') && Boolean(new Intl.DateTimeFormat('en', { timeZone: name }))
    );
  } catch {
    return false;
  }
};

const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const inEvent = (event) => (f) => f.line >= event.line && f.line <= (event.endLine ?? Infinity);

function tally(findings) {
  const parts = ['error', 'warning'].flatMap((level) => {
    const n = findings.filter((f) => f.severity === level).length;
    return n ? [count(n, level)] : [];
  });
  return parts.join(', ') || 'no problems';
}

function render() {
  const { events, findings, moreEvents } = state.data;
  $('events').replaceChildren(
    ...events.map((event, i) => {
      const button = el(
        'button',
        { type: 'button' },
        el('strong', {}, event.summary || event.uid || 'Untitled event'),
        el('small', {}, tally(findings.filter(inEvent(event)))),
      );
      if (i === state.selected) button.setAttribute('aria-current', 'true');
      button.addEventListener('click', async () => {
        if (await load(i)) $('event-title').focus();
      });
      return el('li', {}, button);
    }),
  );
  if (moreEvents > 0)
    $('events').append(
      el('li', { className: 'soft' }, `${count(moreEvents, 'more event')} not shown.`),
    );

  const rest = findings.filter((f) => !events.some((event) => inEvent(event)(f)));
  $('file-findings').replaceChildren(
    ...(rest.length > 0 ? [el('h2', {}, 'In the rest of the file'), ...rest.map(finding)] : []),
  );
  renderZones();
  renderEvent();
}

function finding({ rule, severity, message, line, column }) {
  const { title, why, fix, reference } = state.info.rules[rule];
  return el(
    'details',
    { className: 'finding' },
    el(
      'summary',
      {},
      el(
        'span',
        { className: `level ${severity}` },
        severity === 'info' ? 'Note' : severity[0].toUpperCase() + severity.slice(1),
      ),
      ` ${title} `,
      el('span', { className: 'soft' }, `line ${line}:${column}`),
      el('p', {}, message),
    ),
    el('p', {}, why),
    el('p', {}, fix),
    el('p', { className: 'soft' }, `${rule}. ${reference}`),
  );
}

function renderZones() {
  $('zones').replaceChildren(
    ...state.zones.map((zone) => {
      const button = el('button', { type: 'button', ariaLabel: `Remove ${zone}` }, `${zone} ×`);
      button.addEventListener('click', () => {
        state.zones = state.zones.filter((z) => z !== zone);
        load().then(() => $('zone').focus());
      });
      return el('li', {}, button);
    }),
  );
}

const TIMING = {
  date: 'All day',
  floating: "Floating time: the same clock reading in every viewer's zone",
  utc: 'Fixed to UTC',
};

function renderEvent() {
  const event = state.data.events[state.selected];
  if (!event) {
    $('event-title').textContent = 'This file has no events to show';
    $('event-meta').textContent = 'Open another file, or check the findings.';
    $('findings').replaceChildren();
    $('chart').replaceChildren();
    return;
  }
  $('event-title').textContent = event.summary || event.uid || 'Untitled event';
  const zone =
    TIMING[event.timing] ??
    (event.timing === 'unresolved'
      ? `Unknown zone ${event.tzid}; times as written`
      : `${event.tzid}, offsets from ${event.zoneSource === 'file' ? "the file's VTIMEZONE" : 'IANA'}`);
  $('event-meta').textContent = [`Line ${event.line}`, zone, event.rrule]
    .filter(Boolean)
    .join('. ');
  $('findings').replaceChildren(...state.data.findings.filter(inEvent(event)).map(finding));
  $('chart').replaceChildren(...chart(event));
}

const NOTES = {
  gap: 'Skipped hour',
  overlap: 'Repeated hour',
};

/** Whether a row looks the same as the one before it, apart from its date. */
function unchanged(row, before) {
  if (!before || note(row) || note(before) || row.drift !== before.drift) return false;
  if (row.local.slice(10) !== before.local.slice(10)) return false;
  return row.readings.every((r, i) => {
    const b = before.readings[i];
    return r.local.slice(10) === b.local.slice(10) && r.offset === b.offset;
  });
}

const note = (row) =>
  [
    NOTES[row.kind] && `${NOTES[row.kind]}, written ${row.written.slice(11)}`,
    row.source === 'RECURRENCE-ID' && 'Changed',
    row.cancelled && 'Cancelled',
  ]
    .filter(Boolean)
    .join('. ');

function chart(event) {
  const { rows: allRows, more: goesOn } = state.data;
  if (allRows.length === 0)
    return [el('p', {}, 'No occurrences from this date on. Choose an earlier date.')];
  const allDay = event.timing === 'date';
  const zones = allDay || state.zones.length === 0 ? [] : state.zones;

  const head = el('tr', {}, el('th', { scope: 'col' }, 'Date'));
  if (zones.length === 0) head.append(el('th', { scope: 'col' }, allDay ? 'Until' : 'Time'));
  for (const zone of zones)
    head.append(
      el(
        'th',
        { scope: 'col' },
        ...zone
          .replaceAll('_', ' ')
          .split(/(?<=[/])/)
          .flatMap((part) => [part, el('wbr')]),
        el(
          'span',
          { className: 'hours', ariaHidden: 'true' },
          ...['0', '6', '12', '18', '24'].map((h) => el('span', {}, h)),
        ),
      ),
    );

  const body = el('tbody');
  const rows = allRows.slice(0, state.limit);
  const folding = $('changes').checked;
  // Keep the row on either side of every change, and fold the run between them.
  const same = rows.map((row, i) => unchanged(row, rows[i - 1]));
  const folded = rows.map(
    (_, i) => folding && i > 0 && i < rows.length - 1 && same[i] && same[i + 1],
  );
  let drawn;
  for (let i = 0; i < rows.length; i++) {
    let end = i;
    while (folded[end]) end++;
    if (end - i > 1) {
      const span = `${end - i} unchanged, ${rows[i].local.slice(0, 10)} to ${rows[end - 1].local.slice(0, 10)}`;
      body.append(
        el('tr', { className: 'fold' }, el('td', { colSpan: zones.length + 1 || 2 }, span)),
      );
      i = end;
    }
    const row = rows[i];
    const line = el(
      'tr',
      {},
      el(
        'th',
        { scope: 'row' },
        `${row.weekday} `,
        el('span', { className: 'date' }, row.local.slice(0, 10)),
        note(row) && el('span', { className: 'note' }, note(row)),
      ),
    );
    if (zones.length === 0)
      line.append(
        el(
          'td',
          {},
          allDay
            ? (row.end ?? '')
            : `${row.local.slice(11)}${row.end ? ` to ${row.end.slice(11)}` : ''}`,
        ),
      );
    zones.forEach((zone, k) =>
      line.append(el('td', {}, lane(row.readings[k], drawn?.readings[k], row.local.slice(0, 10)))),
    );
    body.append(line);
    drawn = row;
  }

  const parts = [el('table', {}, el('thead', {}, head), body)];
  if (allRows.length > state.limit) {
    const more = el('button', { type: 'button' }, 'Show more');
    more.addEventListener('click', () => {
      state.limit += PAGE;
      renderEvent();
    });
    parts.push(el('p', {}, more));
  } else if (goesOn) {
    parts.push(
      el(
        'p',
        { className: 'soft' },
        `The series goes on after ${rows.at(-1).local.slice(0, 10)}. Set a later date to see more.`,
      ),
    );
  }
  return parts;
}

/** Position of "2026-03-10 09:30" within its day, in percent. */
const position = (local) =>
  ((Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16))) / 1440) * 100;

function lane(reading, before, date) {
  const at = position(reading.local);
  const node = el('div', { className: 'lane' });
  const mark = (className, left, right) => {
    const item = el('span', { className });
    item.style.left = `${Math.min(left, right ?? left)}%`;
    if (right !== undefined) item.style.width = `${Math.abs(right - left)}%`;
    node.append(item);
  };
  if (reading.end) {
    const sameDay = reading.end.slice(0, 10) === reading.local.slice(0, 10);
    mark('length', at, sameDay ? position(reading.end) : 100);
  }
  if (before && position(before.local) !== at) mark('jog', position(before.local), at);
  mark('pen', at);
  if (reading.ianaLocal) {
    const other = position(reading.ianaLocal);
    mark('pen iana', other);
    mark('jog iana', before?.ianaLocal ? position(before.ianaLocal) : at, other);
  }

  const time = (local) =>
    local.slice(0, 10) === date
      ? [local.slice(11, 16)]
      : [`${local.slice(11, 16)} on `, el('span', { className: 'date' }, local.slice(5, 10))];
  const label = el(
    'span',
    { className: 'reading' },
    ...time(reading.local),
    ' ',
    el('small', {}, reading.offset ?? ''),
  );
  if (reading.ianaLocal)
    label.append(el('span', { className: 'other' }, 'IANA ', ...time(reading.ianaLocal)));
  if (reading.ianaEnd)
    label.append(el('span', { className: 'other' }, 'IANA ends ', ...time(reading.ianaEnd)));
  // Put the label on the side of the pen that has room, clear of the event's length.
  const right = Math.max(at, reading.ianaLocal ? position(reading.ianaLocal) : 0);
  const left = Math.min(at, reading.ianaLocal ? position(reading.ianaLocal) : 100);
  if (right > 55) label.style.margin = `0 ${100 - left}% 0 auto`;
  else {
    const end =
      reading.end?.slice(0, 10) === reading.local.slice(0, 10) ? position(reading.end) : at;
    label.style.marginLeft = `${end > 55 ? right : Math.max(right, end)}%`;
  }
  node.append(label);
  return node;
}

$('controls').addEventListener('submit', async (event) => {
  event.preventDefault();
  const zone = $('zone').value.trim();
  if (!zone) return;
  if (state.zones.includes(zone)) return showError(`${zone} is already shown.`);
  const previous = state.zones;
  state.zones = [...previous, zone];
  if (await load()) $('zone').value = '';
  else state.zones = previous;
});
$('from').addEventListener('change', () => {
  state.limit = PAGE;
  load();
});
$('changes').addEventListener('change', renderEvent);

$('file').addEventListener('change', () => openSource(sources[$('file').value]));
$('open').addEventListener('change', async () => {
  const file = $('open').files[0];
  if (!file) return;
  const bytes = await file.arrayBuffer();
  $('open').value = '';
  addSource(file.name, { bytes });
  await openSource(sources.at(-1));
});

const sources = [];
function addSource(name, source) {
  sources.push(source);
  $('file').append(el('option', { value: String(sources.length - 1) }, name));
  $('file').value = String(sources.length - 1);
}

try {
  state.info = await api('/api/files');
  $('tzdata').textContent = `IANA tzdata ${state.info.tzdata}`;
  $('zone-names').append(
    ...Intl.supportedValuesOf('timeZone').map((value) => el('option', { value })),
  );
  state.info.files.forEach((name, index) => addSource(name, { index }));
  if (sources.length === 0) {
    const sample = await fetch('/sample.ics');
    addSource('Synthetic sample', { bytes: await sample.arrayBuffer() });
  }
  $('file').value = '0';
  await openSource(sources[0]);
} catch (error) {
  showError(error.message);
  $('event-title').textContent = 'Nothing to show';
}
