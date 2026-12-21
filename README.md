# Albion Economy - Price History

## Capture workflows

The repository runs two independent 20-minute capture groups:

- `west` and `eu` every 20 minutes.
- `east` every 20 minutes.

History and gold data are written to `albion prices/daily/<server>`.

## Maintenance workflows

Albion's West/EU servers maintain at 10:00 UTC and the East/Asia server at
23:00 UTC. At each maintenance start, the matching maintenance workflow
cancels any active capture in its own concurrency group, moves that group's
daily folders to `albion prices/archive/<server>/<UTC-date>`, and recreates
empty daily folders. East and West/EU cannot rotate each other's data.

Normal captures scheduled while maintenance is running wait on the same
concurrency group and resume afterward.

On the third UTC day of each month, the maintenance workflow also prunes only
its selected servers' archive for the previous month. The final three calendar
days are retained and all older dates in that server archive are removed.

Official timing reference:
https://albiononline.com/en/news/mist-and-smoke-event

## Local validation

```sh
node --test scripts/file-utils.test.js scripts/maintenance.test.js scripts/commit-and-push.test.js
actionlint
act --list
```
