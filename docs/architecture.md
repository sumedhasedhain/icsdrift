# Architecture

One pass turns bytes into findings and events. The commands only differ in how they print them.

```
bytes -> parse.ts -> analyze.ts -> output.ts -> terminal, JSON, SARIF
                      |   |  |  \-> server.ts -> public/ (viewer)
                      |   |  \- vtimezone.ts   the file's own zones
                      |   \- rrule.ts          recurrence rules
                      \- time.ts               IANA zones, clock readings to instants
rules.ts: the table of rules, used by all of them
```

## Clock readings and instants

Recurrence works on clock readings ("every Tuesday at 09:00"), while bugs show up as instants. `time.ts` keeps the two apart:

- A _wall_ value is a clock reading stored as the milliseconds it would have in UTC. Rules are expanded on wall values only.
- A `Zone` has one method, `offsetAt(utc)`. There are two kinds: IANA zones, read from Node's `Intl`, and `EmbeddedZone`, computed from a VTIMEZONE.
- `resolveLocal(wall, zone)` turns a reading into an instant for either kind. A reading that occurs twice means the first; one that is skipped uses the offset before the gap ([RFC 5545 section 3.3.5](https://www.rfc-editor.org/rfc/rfc5545.html#section-3.3.5)).

Because both kinds go through the same function, a difference between them is a difference in the data, not in the method. `vtimezone-drift` is that comparison at each occurrence. It does not look at names, labels or the shape of the rules, so two definitions that differ on paper but agree at the event dates produce no finding.

The offsets of a VTIMEZONE follow [section 3.6.5](https://www.rfc-editor.org/rfc/rfc5545.html#section-3.6.5): each onset is a local time read with TZOFFSETFROM, and the last onset before an instant applies. Before the first onset the file defines nothing. icsdrift then uses the first TZOFFSETFROM and reports `vtimezone-uncovered` instead of `vtimezone-drift`.

The file's definition decides the times that are shown, because RFC 5545 makes it authoritative and [MS-OXCICAL](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcical/65e61fa3-de85-4030-8245-1054e27208f7) requires importers to use it. [RFC 7809](https://www.rfc-editor.org/rfc/rfc7809.html) describes the other kind of client, which has its own definitions of IANA zones.

## Choices where RFC 5545 is unclear or was corrected

| Question                                   | Choice                                                                 | Source                                                    |
| ------------------------------------------ | ---------------------------------------------------------------------- | --------------------------------------------------------- |
| An occurrence in a skipped hour            | Kept and moved, not dropped                                            | [Erratum 4271](https://www.rfc-editor.org/errata/eid4271) |
| Numbered BYDAY in a YEARLY rule            | Counts in the month with BYMONTH, otherwise in the year                | [Erratum 1913](https://www.rfc-editor.org/errata/eid1913) |
| UNTIL in VTIMEZONE and with floating times | UTC in VTIMEZONE, local for floating events                            | [Erratum 4414](https://www.rfc-editor.org/errata/eid4414) |
| DTSTART that the rule does not generate    | Kept as the first occurrence and counted by COUNT, with a finding      | Section 3.8.5.3: the set is undefined                     |
| UNTIL of the wrong form                    | A date includes that whole day; a local time is compared as local time | No rule; a finding is reported                            |
| BYWEEKNO without a day                     | The weekday of DTSTART                                                 | Section 3.3.10: missing information comes from DTSTART    |
| Weeks that cross the new year              | Belong to the year of the week number                                  | Section 3.3.10 (ISO 8601 week numbering)                  |
| Several occurrences moved to one instant   | Listed once                                                            | Section 3.8.5.3: duplicates are ignored                   |

## How far an event is followed

Occurrences are examined until `--years` after today or DTSTART, whichever is later, and further if an EXDATE or RECURRENCE-ID lies beyond. `exdate-no-match` is therefore a fact, not a guess. If a limit stops the expansion first, the finding is `not-evaluated`.

Work is bounded in four ways: 5 MB per file, 10,000 occurrences per event (adjustable), a work budget for each file, and 1,000 findings. Each limit reports itself.

The budget is one counter. Reading lines, building time zones, expanding rules and checking occurrences all spend from it, at a price that follows the measured cost, and the check stops with `not-evaluated` when it is used up. Work that would grow with the product of two sizes in the file, such as zones times occurrences, is done in one pass instead.

## Positions

Lines are unfolded as bytes before UTF-8 is decoded, because a fold may split a character. Each property remembers where its name and value begin in the physical file. Columns count UTF-16 units, which SARIF calls `utf16CodeUnits`.

## Viewer

`server.ts` answers on 127.0.0.1. It reads only the files named on the command line, or content posted by the page, and sends the occurrences of one event at a time. All times are computed on the server, since the browser may have other time zone data. The page is one HTML file, one style sheet and one script without a build step, and puts calendar text on the page only as text.

The chart is a table. Each cell is one day in one zone, with the time written next to the line, so nothing depends on seeing the drawing.
