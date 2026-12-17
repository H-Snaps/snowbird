# Snowbird

Read-only Microsoft 365 calendar for Thunderbird.

Snowbird shows the main calendar of a Microsoft 365 work or school account in
Thunderbird 161 or later. It never changes anything on the server, checks for
changes every minute, and keeps showing its events when the network or the
sign-in fails.

The specification is `snowbird-spec.md`. The add-on is a clean-room
implementation; `docs/clean-room.md` records the sources it was built from.

## Status

Layers 1 and 2 (the OWA connection and the sync engine) are covered by
automated tests. Version 1.0.0 was run in Thunderbird 161 on macOS on
2026-12-17 with `docs/manual-tests.md`; everything passed except sign-in
renewal, which was still to be confirmed. Version 1.0.2 fixes what recordings
from that run showed (the location, the user's own answer, and a wasteful
repeated fetch) and has not itself been run in Thunderbird yet. The test
fixtures are hand-built; their shapes were checked against those recordings.

## Install

```
npm install && npm run package
```

Then in Thunderbird: Add-ons and Themes, gear menu, "Install Add-on From
File", and choose `dist/snowbird-1.0.2.xpi`. A built copy of that file is
committed, so the first step can be skipped.

To try it on macOS without touching your own profile, follow
`docs/install-on-macos.md`.

## Develop

| Command           | What it does                                                        |
| ----------------- | ------------------------------------------------------------------- |
| `npm test`        | Runs the Node tests.                                                |
| `npm run lint`    | Runs ESLint and checks formatting.                                  |
| `npm run format`  | Formats the code with Prettier.                                     |
| `npm run vendor`  | Copies the bundled libraries from `node_modules` into `src/vendor`. |
| `npm run package` | Builds the `.xpi` file in `dist`.                                   |

## Builds and releases

`.github/workflows/build.yml` runs the tests and the lint on every push and
pull request. On `main` it also builds the `.xpi`, attaches it to the workflow
run, and publishes a GitHub release tagged `v<version>` the first time a
version in `manifest.json` appears there. To release, raise the version in
`manifest.json` and `package.json` and merge to `main`.

## Layout

```
src/
  connection/            Layer 1: no Thunderbird APIs, runs in Node for tests
    calendar-source.js   the CalendarSource interface and shared event format
    owa/                 the OWA implementation
  sync/                  Layer 2: protocol-independent sync engine, runs in Node
  thunderbird/           Layer 3: background script, sign-in window, settings
  experiments/           the only privileged code (Thunderbird internals)
  vendor/                bundled libraries, unmodified
tests/                   Node tests (node:test), with hand-built OWA fixtures
docs/
```

## Bundled libraries

| Library      | Version | Licence | Used for                                    |
| ------------ | ------- | ------- | ------------------------------------------- |
| ical.js      | 2.2.1   | MPL-2.0 | Writing iCalendar text                      |
| luxon        | 3.7.2   | MIT     | Time zone offsets                           |
| windows-iana | 5.1.0   | MIT     | Windows to IANA time zone names (CLDR data) |

## Privacy

Snowbird contacts only `login.microsoftonline.com` and the configured Outlook
host. It has no telemetry, error reporting, licence check or update check. The
access token is kept in memory only, and logs go to the local console without
tokens.

## Licence

Mozilla Public License 2.0. See `LICENSE`.
