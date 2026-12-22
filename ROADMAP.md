# Roadmap

Not in version 0.1, roughly in order of usefulness:

1. Map Windows zone names ("Eastern Standard Time") to IANA with the CLDR table, so that their VTIMEZONE can be compared too. Today they are used as they are and reported by `tzid-not-iana`.
2. HOURLY, MINUTELY and SECONDLY rules. Today they are refused with `not-evaluated`.
3. `RECURRENCE-ID;RANGE=THISANDFUTURE` for the later occurrences.
4. VTODO and VJOURNAL components, and alarms.
5. A configuration to turn rules off or change their severity.
6. RFC 7529 (`RSCALE`, `SKIP`).
