#!/bin/sh
# Captures real output for docs/evidence. Run "npm run build" first.
cd "$(dirname "$0")/.." || exit 1
show() {
  echo "\$ icsdrift $*"
  node dist/cli.js "$@"
  echo "(exit code $?)"
}
show check public/sample.ics --as-of 2026-01-01 > docs/evidence/check.txt
show expand public/sample.ics --tz Europe/London --from 2026-03-03 --count 5 > docs/evidence/expand.txt 2>&1
show explain > docs/evidence/rules.txt
show explain vtimezone-drift > docs/evidence/explain.txt
