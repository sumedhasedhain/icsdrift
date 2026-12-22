# Production readiness

An assessment of version 0.1.

## Ready

- **Use in CI on generated .ics files.** Exit codes, JSON and SARIF are covered by tests. The SARIF output was validated once against the 2.1.0 JSON schema.
- **Expansion of daily, weekly, monthly and yearly rules.** Checked against 39 examples printed in RFC 5545 and 600 random rules expanded by python-dateutil.
- **Time zones.** Checked against Python's zoneinfo on 1,200 clock readings near transitions in 20 zones, including half-hour changes and a skipped day.
- **Untrusted files.** Fuzz tests feed it random bytes and damaged calendars. Size, work and output are bounded, and tests run five files made to be slow.

## Know before you rely on it

- **It has not been tested against real calendar clients.** The rules rest on RFC 5545 and its errata. Where an explanation says what software "may" do, that is a consequence of the text, not an observation of a product. "Clients that use IANA data" describes a kind of client, not a list of products.
- **A finding compares two sets of data; it does not say which is right.** For future dates, a government may change the rules after either was published. Node's version decides the IANA data; every report names it.
- **A definition with a name that is not IANA is not compared.** That includes the Windows names written by some Outlook and Exchange versions. The finding `tzid-not-iana` says so.
- **Only VEVENT is examined.** Tasks, journals and alarms are parsed and otherwise ignored.
- **It is not a complete syntax validator.** It checks what affects when an event happens. Use it together with a syntax linter.
- **A file with very many occurrences is checked only in part.** The work limit then gives the error `not-evaluated`; see the limits in the README.
- **The viewer has no login.** It listens on 127.0.0.1 and refuses other host names and origins, but other programs and users on the same machine can reach it while it runs.

## Performance

On the development machine (Windows 11, Node 24), a 3 MB file with 25,000 single events takes about 0.7 s, and a 0.2 MB file with 2,000 weekly events without an end about 4 s. Of 23 files made to be slow, and those of an independent review, the slowest took about 9 s: 5,000 endless daily events, stopped by the work limit. The viewer analyses on its only thread, so it does not answer during that time.
