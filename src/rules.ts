export type Severity = 'error' | 'warning' | 'info';

export interface RuleInfo {
  severity: Severity;
  title: string;
  why: string;
  fix: string;
  reference: string;
}

const rfc = (section: string) => `RFC 5545 section ${section}`;

/** Every rule, with its default severity. `icsdrift explain` and the SARIF output read this table. */
export const RULES = {
  'vtimezone-drift': {
    severity: 'error',
    title: 'The embedded VTIMEZONE disagrees with IANA at the event dates',
    why: 'RFC 5545 makes the embedded definition authoritative, but some clients look the TZID up in their own time zone database instead. When the two disagree, people in the same meeting see different times. Typical causes are a definition with outdated DST rules, or one that only covers a single year.',
    fix: 'Regenerate the VTIMEZONE from current tz data for the years the event covers, or use a TZID whose IANA rules match what you mean.',
    reference: `${rfc('3.6.5')}; RFC 7809 (time zones by reference)`,
  },
  'vtimezone-uncovered': {
    severity: 'warning',
    title: 'The embedded VTIMEZONE starts after the event',
    why: 'The offset comes from the last onset before the event. When every onset is later, the file does not define one and each client picks its own answer. A VTIMEZONE must cover every occurrence of the events that refer to it.',
    fix: 'Give the first STANDARD or DAYLIGHT block a DTSTART earlier than the first event.',
    reference: `${rfc('3.6.5')}; erratum 3740`,
  },
  'vtimezone-invalid': {
    severity: 'error',
    title: 'A VTIMEZONE cannot be evaluated',
    why: 'Without a valid TZID, DTSTART, TZOFFSETFROM and TZOFFSETTO, the definition gives no usable offsets.',
    fix: 'Regenerate the component with a current tool such as vzic.',
    reference: rfc('3.6.5'),
  },
  'vtimezone-offset-chain': {
    severity: 'warning',
    title: 'TZOFFSETFROM does not match the offset before the change',
    why: 'TZOFFSETFROM fixes the instant at which an onset happens. If it differs from the offset that was in force, the change is applied at the wrong moment.',
    fix: 'Set TZOFFSETFROM to the TZOFFSETTO of the block that applied before.',
    reference: rfc('3.6.5'),
  },
  'tzid-unresolved': {
    severity: 'error',
    title: 'A TZID has no VTIMEZONE and is not an IANA name',
    why: 'Nothing says what the local time means. Clients drop the event, treat it as floating, or guess.',
    fix: 'Add the VTIMEZONE, or use an IANA name such as Europe/Berlin together with its VTIMEZONE.',
    reference: rfc('3.2.19'),
  },
  'tzid-no-vtimezone': {
    severity: 'warning',
    title: 'A TZID has no VTIMEZONE in the file',
    why: 'RFC 5545 requires a definition for each TZID used. Clients that know the IANA name cope; others cannot resolve the time.',
    fix: 'Include a VTIMEZONE for the TZID.',
    reference: rfc('3.2.19'),
  },
  'tzid-not-iana': {
    severity: 'info',
    title: 'The TZID is not an IANA name, so its VTIMEZONE was not compared',
    why: 'Names such as "Eastern Standard Time" work only while the embedded definition is used, and there is no IANA zone to check that definition against.',
    fix: 'Use the IANA name for both the VTIMEZONE and the TZID parameters.',
    reference: rfc('3.2.19'),
  },
  'tzid-on-utc': {
    severity: 'error',
    title: 'TZID is given on a UTC time or a date',
    why: 'A value ending in Z is UTC, and a DATE has no zone. With a TZID as well, some clients read the value as local time and the event moves by the UTC offset.',
    fix: 'Remove the TZID, or remove the Z and write the local time.',
    reference: rfc('3.2.19'),
  },
  'floating-time': {
    severity: 'warning',
    title: 'The event has a floating time',
    why: 'A time with neither Z nor TZID means that clock time in whatever zone the viewer is in, so it is a different instant for each viewer. A VTIMEZONE in the file does not change that.',
    fix: 'Add a TZID (or use UTC) unless the event really follows the viewer, like a daily reminder.',
    reference: rfc('3.3.5'),
  },
  'utc-recurrence': {
    severity: 'warning',
    title: 'A repeating event is fixed to UTC',
    why: 'The event stays at the same UTC time, so in every place that observes DST its local time moves by an hour twice a year.',
    fix: 'Write DTSTART as local time with a TZID so that it keeps its local time.',
    reference: rfc('3.8.5.3'),
  },
  'time-in-gap': {
    severity: 'warning',
    title: 'An occurrence falls in a skipped hour',
    why: 'When clocks go forward, some local times never happen. RFC 5545 reads them with the offset in force before the change, which shows the event later than written. RFC 5545 originally also said to drop such occurrences (corrected by erratum 4271), so implementations differ.',
    fix: 'Move the event out of the hour that the zone skips.',
    reference: `${rfc('3.3.5')} and 3.3.10; erratum 4271`,
  },
  'time-ambiguous': {
    severity: 'info',
    title: 'An occurrence falls in a repeated hour',
    why: 'When clocks go back, some local times happen twice. RFC 5545 means the first one; software that picks the second is an hour off.',
    fix: 'Move the event out of the hour that the zone repeats, or use UTC for a single event.',
    reference: rfc('3.3.5'),
  },
  'dtstart-not-in-rule': {
    severity: 'warning',
    title: 'DTSTART is not an occurrence of its own RRULE',
    why: 'DTSTART should match the rule; if it does not, the recurrence set is undefined. Some clients show the extra first occurrence, some do not, and with COUNT the series also ends on a different date.',
    fix: 'Set DTSTART to the first date the rule generates.',
    reference: rfc('3.8.5.3'),
  },
  'until-type': {
    severity: 'error',
    title: 'UNTIL has a different form from DTSTART',
    why: 'UNTIL must be a date when DTSTART is a date, local when DTSTART is floating, and UTC when DTSTART is UTC or has a TZID. Otherwise clients disagree about whether the last occurrence is included, or reject the rule.',
    fix: 'Write UNTIL in the required form. For a DTSTART with a TZID, convert the last occurrence to UTC.',
    reference: `${rfc('3.3.10')}; erratum 4414`,
  },
  'until-drops-last-day': {
    severity: 'info',
    title: 'UNTIL is on a day with an occurrence, but earlier than it',
    why: 'UNTIL is compared as an instant. An UNTIL of midnight UTC on the intended last day falls before the occurrence of that day, so the series ends one occurrence early.',
    fix: 'If that day should be included, set UNTIL to the start of the last occurrence in UTC.',
    reference: rfc('3.3.10'),
  },
  'until-before-start': {
    severity: 'warning',
    title: 'UNTIL is before DTSTART',
    why: 'The rule ends before it begins. Clients show one occurrence or none.',
    fix: 'Correct UNTIL, or remove the RRULE.',
    reference: rfc('3.3.10'),
  },
  'short-month-skip': {
    severity: 'warning',
    title: 'The rule skips months or years without that date',
    why: 'A date that does not exist, such as 31 April or 29 February 2027, is left out. It is not moved to the last day of the month.',
    fix: 'For the last day of each month use BYMONTHDAY=-1.',
    reference: rfc('3.3.10'),
  },
  'unbounded-recurrence': {
    severity: 'info',
    title: 'The event repeats forever',
    why: 'Without COUNT or UNTIL the series never ends. That is valid, but it is often an oversight in generated files, and software may cut it off at a limit of its own.',
    fix: 'Add UNTIL or COUNT if the series has an end.',
    reference: rfc('3.3.10'),
  },
  'empty-recurrence': {
    severity: 'warning',
    title: 'Every occurrence is excluded',
    why: 'The EXDATE values remove the whole series, so the event never appears.',
    fix: 'Remove the event, or correct its EXDATE values.',
    reference: rfc('3.8.5.1'),
  },
  'exdate-no-match': {
    severity: 'error',
    title: 'An EXDATE removes nothing',
    why: 'EXDATE must equal the start of an occurrence exactly, including its form. If it does not, the cancelled meeting stays in the calendar.',
    fix: 'Copy the start of the occurrence, with the same TZID and value type as DTSTART.',
    reference: rfc('3.8.5.1'),
  },
  'recurrence-id-no-match': {
    severity: 'error',
    title: 'A RECURRENCE-ID matches no occurrence',
    why: 'RECURRENCE-ID must be the original start of the occurrence being changed. If it is not, clients show both the original and the changed meeting, or drop the change.',
    fix: 'Use the original start of the occurrence, not the new one.',
    reference: rfc('3.8.4.4'),
  },
  'end-before-start': {
    severity: 'error',
    title: 'The event does not end after it starts',
    why: 'DTEND must be later than DTSTART as an instant, which also matters when the two have different time zones. Clients drop such events or give them a length of their own.',
    fix: 'Correct DTEND. The DTEND of an all-day event is the day after its last day.',
    reference: rfc('3.8.2.2'),
  },
  'end-type': {
    severity: 'error',
    title: 'DTEND has a different form from DTSTART',
    why: 'Both must be dates, or both date-times, and either both floating or neither. Otherwise the length of the event is unknown.',
    fix: 'Write DTEND in the same form as DTSTART.',
    reference: rfc('3.8.2.2'),
  },
  'duplicate-uid': {
    severity: 'error',
    title: 'Two events share a UID',
    why: 'Clients treat a UID as one event. The second replaces the first, or is dropped.',
    fix: 'Give each event its own UID. Add RECURRENCE-ID if the second event changes one occurrence of the first.',
    reference: `${rfc('3.8.4.7')}, 3.8.4.4 and 3.8.7.4`,
  },
  'multiple-rrule': {
    severity: 'warning',
    title: 'The event has more than one RRULE',
    why: 'The result of several RRULE properties is undefined. icsdrift does not expand them.',
    fix: 'Combine them into one rule, or split the event.',
    reference: rfc('3.8.5.3'),
  },
  'invalid-rrule': {
    severity: 'error',
    title: 'The RRULE is not valid',
    why: 'Clients drop the event, drop the repetition, or ignore the part they do not accept.',
    fix: 'Correct the part named in the message.',
    reference: rfc('3.3.10'),
  },
  'not-evaluated': {
    severity: 'warning',
    title: 'Part of the file was not checked',
    why: 'The file uses something icsdrift does not evaluate, or exceeds one of its limits. A clean result does not cover this part.',
    fix: 'Check it by other means, or raise --max-occurrences if the message says so.',
    reference: 'icsdrift README, Limits',
  },
  'missing-property': {
    severity: 'error',
    title: 'A required property is missing',
    why: 'Without UID, DTSTAMP or DTSTART an event cannot be placed, updated or matched. Strict clients reject the file.',
    fix: 'Add the property.',
    reference: `${rfc('3.6')} and 3.6.1`,
  },
  'duplicate-property': {
    severity: 'error',
    title: 'A property that may occur once occurs again',
    why: 'Clients differ in which value they use.',
    fix: 'Keep one.',
    reference: rfc('3.6.1'),
  },
  'invalid-value': {
    severity: 'error',
    title: 'A value does not have the right form',
    why: 'Clients drop the property or the whole event.',
    fix: 'Correct the value named in the message.',
    reference: `${rfc('3.3')} and 3.2.20`,
  },
  'text-escape': {
    severity: 'warning',
    title: 'Text contains an unknown escape',
    why: 'Only \\\\, \\;, \\, and \\n are defined. Other backslashes may disappear or appear literally.',
    fix: 'Write a literal backslash as \\\\.',
    reference: rfc('3.3.11'),
  },
  structure: {
    severity: 'error',
    title: 'Components are not nested correctly',
    why: 'A BEGIN without its END, or the reverse, changes which event a property belongs to.',
    fix: 'Close every component in the reverse order of opening.',
    reference: `${rfc('3.4')} and 3.6`,
  },
  'bad-line': {
    severity: 'error',
    title: 'A line is not a property',
    why: 'Usually this is a line break inside a text value that was not escaped as \\n or folded. Clients lose the rest of the text or reject the file.',
    fix: 'Escape line breaks in text as \\n, and begin continuation lines with a space.',
    reference: rfc('3.1'),
  },
  'line-format': {
    severity: 'warning',
    title: 'Lines do not follow the content line format',
    why: 'Lines should end in CRLF, stay within 75 octets, and contain valid UTF-8 without control characters. Most clients tolerate deviations; some do not.',
    fix: 'Write CRLF line ends and fold long lines.',
    reference: rfc('3.1'),
  },
} as const satisfies Record<string, RuleInfo>;

export type RuleId = keyof typeof RULES;

export interface Finding {
  rule: RuleId;
  severity: Severity;
  message: string;
  /** 1-based physical position. Columns count characters. */
  line: number;
  column: number;
}

export type Report = (
  rule: RuleId,
  at: { line: number; column: number },
  message: string,
  severity?: Severity,
) => void;

export const SEVERITIES: Severity[] = ['info', 'warning', 'error'];
