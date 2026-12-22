# icsdrift

Finds the calendar-file bugs that make meetings appear at the wrong time.

An `.ics` file can pass every syntax check and still put a meeting an hour off for some of its guests. icsdrift expands the events in the file and compares what the file says with what the IANA time zone does on those dates.

It is for developers who generate invitations and calendar feeds.

![The viewer: a weekly meeting drawn as a line down a chart, one column per time zone. On the dates where the file and IANA disagree, a second line runs an hour beside the first.](docs/screenshots/main.png)

## Quick start

You need [Node.js](https://nodejs.org) 24 or later. icsdrift has no other runtime dependencies.

```sh
git clone https://github.com/sumedhasedhain/icsdrift.git
cd icsdrift
npm ci
node dist/cli.js check public/sample.ics
```

`npm ci` also builds `dist`. The sample is synthetic and contains six mistakes:

```
public/sample.ics
  42:31   error    vtimezone-drift
          5 of 46 occurrences: the VTIMEZONE on line 4 disagrees with IANA. First on 2026-03-10
          09:00: the file gives 2026-03-10T14:00:00Z (-05:00), IANA gives 2026-03-10T13:00:00Z
          (-04:00). Clients that use IANA data show it 1 h earlier.
  50:9    warning  utc-recurrence
          The event repeats at 15:00 UTC. In New York that is 10:00 on 2026-02-05 but 11:00 on
          2026-03-12.
  58:28   warning  time-in-gap
          1 of 14 occurrences: 2026-03-29 02:30 does not exist in Europe/Berlin, because clocks
          skip it. RFC 5545 reads it as 2026-03-29 03:30.
...
1 file, 7 events: 2 errors, 4 warnings, 0 info
```

The complete output is in [docs/evidence](docs/evidence).

To use the command in another project, install it from the folder: `npm install ../icsdrift`, then `npx icsdrift check calendar.ics`. It is not on npm yet.

## Usage

```
icsdrift check FILE...    Report problems
icsdrift expand FILE...   List the occurrences of each event
icsdrift explain [RULE]   Explain a rule, or list all rules
icsdrift serve [FILE...]  Open the timeline viewer on http://127.0.0.1:4104
```

`icsdrift --help` lists the options. A file named `-` is standard input.

### In CI

```sh
icsdrift check feed.ics --fail-on warning
icsdrift check feed.ics --format sarif > icsdrift.sarif
```

| Exit code | Meaning                                            |
| --------- | -------------------------------------------------- |
| 0         | Nothing at the `--fail-on` level (default `error`) |
| 1         | Findings at or above that level                    |
| 2         | Wrong usage, or a file that cannot be read         |

Repeating events are followed for five years after today. Use `--as-of 2026-01-01` to get the same result on any day, and `--years` to look further.

### The occurrences in a zone

```
$ icsdrift expand public/sample.ics --tz Europe/London --from 2026-03-03 --count 5

  Transatlantic planning (line 38)
  America/New_York, offsets from the file's VTIMEZONE; shown in Europe/London
    Tue 2026-03-03 14:00 - 14:45 +00:00
    Tue 2026-03-10 14:00 - 14:45 +00:00   IANA: 2026-03-10 13:00 +00:00 (1 h earlier)
```

`expand` always exits with 0 for a readable file, and says on standard error if the file has errors.

### The viewer

`icsdrift serve calendar.ics` draws each event as a line down the page, one column per zone and one row per occurrence. A straight line means the local time is stable; a step means it moves. Rows in which nothing changes are folded. Reload the page after changing the file. Without a file it opens the sample, and you can open files from the page.

| A repeating event fixed to UTC                                                                                              | An occurrence in a skipped hour                                                                     | On a phone                                                    |
| --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| ![A UTC event whose local time steps by an hour in New York and Berlin on different dates](docs/screenshots/utc-series.png) | ![An event at 02:30 moved to 03:30 on the day clocks go forward](docs/screenshots/skipped-hour.png) | ![The viewer at 390 pixels wide](docs/screenshots/mobile.png) |

## What it finds

`icsdrift explain` lists all 34 rules, and `icsdrift explain RULE` gives the reason, the fix and the section of the standard. The main ones:

| Rule                                                        | Problem                                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| `vtimezone-drift`                                           | The VTIMEZONE in the file disagrees with IANA on the dates of the event  |
| `vtimezone-uncovered`                                       | The VTIMEZONE begins after the event                                     |
| `utc-recurrence`                                            | A repeating event is fixed to UTC, and a DST change moves its local time |
| `floating-time`                                             | A time with neither zone nor `Z`, different for each viewer              |
| `time-in-gap`, `time-ambiguous`                             | A local time that a DST change skips or repeats                          |
| `until-type`, `until-drops-last-day`                        | An `UNTIL` in the wrong form, or one that cuts off the last day          |
| `dtstart-not-in-rule`                                       | A first occurrence that the rule does not generate                       |
| `exdate-no-match`, `recurrence-id-no-match`                 | A cancellation or change that matches no occurrence                      |
| `short-month-skip`                                          | "Monthly on the 31st" skips the shorter months it passes through         |
| `end-before-start`, `duplicate-uid`, `unbounded-recurrence` | As named                                                                 |

## How it works

Recurrence rules are expanded on local clock readings. Each reading is then turned into an instant twice: with the offsets that the file's VTIMEZONE defines, and with the IANA data built into Node.js. If the two instants differ, someone will see the wrong time. Names and labels in the VTIMEZONE do not matter, only the result. [docs/architecture.md](docs/architecture.md) has the details and the choices made where RFC 5545 is unclear.

The expansion is tested against 39 examples printed in RFC 5545, 600 random rules expanded by python-dateutil, and 1,200 clock readings resolved by Python's zoneinfo.

## Limits

- HOURLY, MINUTELY and SECONDLY rules, RFC 7529 (`RSCALE`), several RRULEs on one event, and the later occurrences of `RANGE=THISANDFUTURE` are not expanded. A finding says so whenever this applies.
- A VTIMEZONE whose name is not an IANA name, such as "Eastern Standard Time", is used but not compared.
- Only events (VEVENT) are examined, not tasks, journals or alarms.
- Files up to 5 MB, and by default 10,000 occurrences per event. There is also a limit on the work for one file: about 650 daily events with 1,000 occurrences each. A file that needs more gets the error `not-evaluated` at the event where the check stopped. A smaller `--years` or `--max-occurrences`, or splitting the file, makes it fit.
- The IANA data is the version in your Node.js, which every report names. For future dates, any version can become outdated.
- icsdrift applies the standard. It has not been tested against particular calendar clients.

[docs/production-readiness.md](docs/production-readiness.md) is an assessment of what this version is ready for.

## Alternatives

As described by their own pages in December 2026:

| Tool                                                        | What it does                                                                            | Difference                                                                      |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [icsverify](https://github.com/typesafe-docs/icsverify)     | Strict RFC 5545 syntax and structure                                                    | Does not expand RRULEs or use time zone data. More thorough on syntax.          |
| [icslint](https://github.com/RakTikoo/icslint)              | 67 rules from RFC 5545 and known import failures in Google, Outlook and Apple calendars | Does not generate occurrences or judge offsets. Knows about particular clients. |
| [iCalendar Validator](https://icalendar.org/validator.html) | Online check against RFC 5545, up to 512 KB                                             | Does not mention occurrences or time zone data. The file is sent to a website.  |
| [node-ical](https://github.com/jens-maus/node-ical)         | Library that parses and expands events                                                  | For building applications. It returns occurrences, not problems.                |

They work well together with icsdrift: use one of the first two for syntax, and icsdrift for behaviour.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md), [ROADMAP.md](ROADMAP.md) and [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
