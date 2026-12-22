# Contributing

You need Node 24 or later.

```sh
npm ci
npm test              # unit and integration tests
npm run test:e2e      # viewer tests in the installed Chrome
npm run lint && npm run typecheck && npm run format:check
```

- A wrong or missing finding is best reported with the smallest calendar that shows it. Remove names and addresses first.
- A new rule needs an entry in `src/rules.ts` with a reference to the text it rests on, a test that triggers it, and a test that a correct file does not.
- `test/fixtures` holds results from Python's zoneinfo and python-dateutil. Regenerate them with `scripts/make-fixtures.py`; do not edit them.
- icsdrift has no runtime dependencies, and that should stay so.
