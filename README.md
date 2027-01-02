# Albion Economy - Price History

## Capture workflows

The repository runs two independent 20-minute capture groups:

- `west` and `eu` every 20 minutes.
- `east` every 20 minutes.

History and gold data are written to `albion prices/daily/<server>`.
Capture jobs publish recovered data after partial API failures, but the workflow
still fails so monitoring does not report an incomplete run as successful.
The checkout is limited to the server data used by that capture.

## Maintenance workflows

Albion's West/EU servers maintain at 10:00 UTC and the East/Asia server at
23:00 UTC. At each maintenance start, the matching maintenance workflow
cancels any active capture in its own concurrency group, moves that group's
daily folders to `albion prices/archive/<server>/<UTC-date>`, and recreates
empty daily folders. East and West/EU cannot rotate each other's data.

Normal captures scheduled while maintenance is running wait on the same
concurrency group and resume afterward.
Repeated maintenance for the same UTC date merges newly captured points into
that date's archive instead of refusing to overwrite it.

On the third UTC day of each month, the maintenance workflow also prunes only
its selected servers' archive for the previous month. The final three calendar
days are retained and all older dates in that server archive are removed.

Official timing reference:
https://albiononline.com/en/news/mist-and-smoke-event

## Data files

The `albion prices` directory is maintained by the capture and maintenance
workflows. The root-level `highs-prices.json` and `lows-prices.json` files are
legacy static snapshots and are not consumed by the current workflows.

## Local validation

```sh
node --test scripts/file-utils.test.js scripts/maintenance.test.js scripts/commit-and-push.test.js
actionlint
act --list
```

GitHub Actions also runs the Node syntax checks and unit tests in
`.github/workflows/validate.yml` for pull requests and relevant `main` branch
changes.
