# Clean-room record

Snowbird is implemented only from `snowbird-spec.md` and public documentation.
No source of any existing Exchange add-on for Thunderbird was searched for,
downloaded or read.

## Specification version

`snowbird-spec.md` version 1.5, dated 2026-12-16. The section 6.1 check and the
first round of questions were made against version 1.2, and the first complete
build against version 1.4.

## Questions and answers

Asked 2026-12-16, before any code was written. Answers marked "spec 1.4" are
in section 9 of the spec and its updated sections 4.2 and 4.3.

| # | Question | Answer |
|---|---|---|
| 1 | Recorded OWA fixtures: no tenant is reachable from the build environment. Will the user supply sanitised recordings, or should fixtures be hand-built from the spec and the EWS reference until a capture can be made? | Spec 1.4: hand-build fixtures and mark them as hand-built. Add a developer setting that saves sanitised OWA responses to a local folder. `MyResponseType` stays open, so the fallback in 4.3 is implemented. |
| 2 | Which account address identifies the signed-in user (for `myResponse` and for naming the calendar)? The spec doesn't say where it comes from. | Spec 1.4: read it from the access token's claims, locally, and show it in the settings page. |
| 3 | `notifications.create` doesn't support buttons in Thunderbird 161. Is a clickable notification acceptable instead of a "Sign in" button? | Spec 1.4: yes. Clicking the notification starts the sign-in. |
| 4 | `windows.create` doesn't support `focused: false` in Thunderbird 161. Is a minimised popup window acceptable for silent renewal, or should a hidden browser be built in the experiment? | Spec 1.4: a minimised popup window. A hidden browser may come later. |
| 5 | Which Outlook hosts get host permissions: only the default, or `outlook.office.com` and `outlook.cloud.microsoft` both? | Spec 1.4: `login.microsoftonline.com`, `outlook.office.com` and `outlook.cloud.microsoft`, all up front. |
| 6 | For a tenant on `outlook.cloud.microsoft`, what does the token request's `scope` contain? | Spec 1.4: the same scope, `https://outlook.office.com/.default`. Support both capture methods anyway. |
| 7 | Can two calendar items share one `UID`, and if so how should they be keyed? | Spec 1.4: unknown. Key the cache by `sourceId`; on a shared UID, log it and keep the most recently modified item in the Thunderbird calendar. |
| 8 | What GetItem batch size should be used? The spec gives none. | Spec 1.4: up to 50 ids per request. |
| 9 | Should `signOut()` also clear the Microsoft session cookies in the add-on's container? | Spec 1.4: yes, the token and every cookie in the add-on's container. |
| 10 | May the engine's cache be backed by the Thunderbird calendar itself (items) plus `storage.local` (sync state), rather than a second copy of every event? | User, 2026-12-16: yes. |
| 11 | Are `windows-iana`, `ical.js` and `luxon` acceptable as vendored libraries? | User, 2026-12-16: yes. |
| 12 | How should the developer setting write sanitised responses to a local folder? A WebExtension can't write to a chosen folder without the `downloads` permission or privileged code, and 4.2 says to request nothing broader. | User, 2026-12-16: add the `downloads` permission and save into a `snowbird-fixtures` folder inside the downloads folder. |
| 14 | The shared format has no week start. Exchange's `FirstDayOfWeek` is therefore dropped, and a rule such as "every 2 weeks on Sunday and Monday" can land on the wrong weeks when the mailbox's week starts on Sunday. Should `recurrence` gain a `weekStart` field? | Spec 1.5: yes, `weekStart`, from `FirstDayOfWeek`, default `"MO"`, written as `WKST`. |
| 13 | Should work be committed and pushed to `claude/snowbird-implementation` as it progresses? | User, 2026-12-16: commit as you go. |

## External sources

All fetched 2026-12-16.

### Thunderbird 161 source (tag `THUNDERBIRD_161_0_RELEASE`)

Base: `https://raw.githubusercontent.com/thunderbird/thunderbird-desktop/THUNDERBIRD_161_0_RELEASE/`

- `mail/config/version.txt`
- `mail/app/profile/all-thunderbird.js`
- `mail/components/extensions/ext-mail.json`
- `mail/components/extensions/schemas/tabs.json`
- `mail/components/extensions/schemas/windows.json`
- `mail/components/extensions/parent/ext-tabs.js`
- `mail/components/extensions/parent/ext-windows.js`
- `calendar/providers/storage/CalStorageCalendar.sys.mjs`
- `calendar/base/src/CalCalendarManager.sys.mjs`
- `calendar/base/src/CalEvent.sys.mjs`
- `calendar/base/src/CalItemBase.sys.mjs`
- `calendar/base/src/CalICSService.sys.mjs`
- `calendar/base/src/CalAlarmService.sys.mjs`
- `calendar/base/content/widgets/calendar-filter.js`
- `calendar/base/modules/utils/calDataUtils.sys.mjs`
- `calendar/base/src/CalTimezoneService.sys.mjs`
- `calendar/base/src/moz.build`
- `calendar/base/modules/Ical.sys.mjs` (also run under Node, outside the
  repository, to expand the recurrence rules Snowbird writes)
- `calendar/base/src/CalIcsParser.sys.mjs`
- `calendar/base/modules/calUtils.sys.mjs`
- `calendar/base/modules/utils/calProviderUtils.sys.mjs`
- `calendar/base/public/calICalendar.idl`
- `calendar/base/public/calICalendarManager.idl`
- `calendar/base/public/calIIcsParser.idl`

### Firefox toolkit source (branch `main`, not pinned to 161)

Base: `https://raw.githubusercontent.com/mozilla-firefox/firefox/main/`

- `toolkit/components/extensions/schemas/notifications.json`
- `toolkit/components/extensions/schemas/web_request.json`
- `toolkit/components/extensions/parent/ext-contextualIdentities.js`

### Bundled libraries (from the npm registry)

Vendored unmodified into `src/vendor/`, each with its licence file.

- `https://registry.npmjs.org/ical.js` 2.2.1, MPL-2.0. Its `LICENSE` file is
  also the source of this project's `LICENSE` (the standard MPL-2.0 text).
- `https://registry.npmjs.org/luxon` 3.7.2, MIT.
- `https://registry.npmjs.org/windows-iana` 5.1.0, MIT. It carries the CLDR
  `windowsZones` mapping.

Development tools, not shipped: `eslint`, `@eslint/js`, `globals`, `prettier`
and `yazl`, all from `https://registry.npmjs.org/`.

### Not consulted

Microsoft's EWS reference (`learn.microsoft.com`) and MDN were not reachable
from the build environment. The EWS structures used are the ones the spec
gives; anything beyond the spec is listed under "Decisions made without a
source" below.

## Findings from the section 6.1 check

- The built-in `storage` calendar type exists and is created through
  `cal.manager.createCalendar("storage", uri)` and `registerCalendar`.
- `adoptItem`, `modifyItem` and `deleteItem` of the storage calendar reject
  with `CAL_IS_READONLY` while `readOnly` is set, so read-only has to be
  lifted for the duration of each write batch.
- `readOnly` is an ordinary calendar property: changing it persists a
  preference and notifies observers.
- A calendar of a type with no registered provider is replaced by a disabled
  dummy calendar at startup. The `storage` type is built in, so this doesn't
  apply to the chosen approach.
- There is no built-in calendar WebExtension API, so an experiment is needed.
- `tabs.create` and `windows.create` accept `cookieStoreId`, and
  `contextualIdentities` is available.
- `windows.create` marks `focused` as unsupported; `state: "minimized"` is
  supported.
- `notifications.create` marks `buttons` as unsupported.
- `webRequest.filterResponseData` and `webRequest.onSendHeaders` are in the
  toolkit schema.
- Thunderbird reads an event's HTML description from the `ALTREP` parameter
  of `DESCRIPTION`, in the form `data:text/html,<percent-encoded HTML>`
  (`CalItemBase.sys.mjs`). Snowbird writes it that way, not as `X-ALT-DESC`.
- `TZID` values are resolved through Thunderbird's own time zone service, so
  no `VTIMEZONE` is written.
- Thunderbird 161's `Ical.sys.mjs` expands `BYMONTHDAY=28,29,30;BYSETPOS=-1`
  and `BYMONTHDAY=-1` as intended. The npm release of ical.js that Snowbird
  bundles for writing does not expand the first form correctly, but Snowbird
  never expands rules itself.
- The storage calendar's `modifyItem` does not give the new item its
  calendar, and the calendar views ignore a changed item without one, so the
  experiment sets it before modifying.
- The calendar manager loads its calendars from the preferences the first
  time `getCalendars()` is called, synchronously.
- `extensions.experiments.enabled` is true. A new preference pair,
  `extensions.experiments.suppressed` (default false) and
  `extensions.experiments.allowed` (an id list), exists; if suppression is
  ever switched on by default, Snowbird's id would have to be added to the
  allowed list by the user.

## Decisions made without a source

Where the spec is silent, these choices were made from general knowledge of
the public EWS and iCalendar (RFC 5545) formats. None came from another add-on.
Each should be checked against a real recording.

- **Request bodies beyond the spec.** GetItem sends `ItemIds` as
  `ItemId:#Exchange` objects, and GetFolder sends `FolderShape` and
  `FolderIds`; these mirror the FindItem structure the spec gives.
- **`calendar:MyResponseType`** is requested as an additional property, as
  spec 4.3 allows.
- **Recurrence range.** `NumberedRecurrence`, `EndDateRecurrence` and
  `NoEndRecurrence` are assumed as the `RecurrenceRange.__type` names.
- **GetItem results.** A result with `ResponseCode` `ErrorItemNotFound` is
  left out, as the item was deleted since it was listed. Any other failing
  result marks that event as failed (spec 1.5, engine rule 6). Results are
  matched to the requested ids by position.
- **A batch that fails as a whole.** When the server refuses a whole GetItem
  request, each of its items is asked for alone, so the bad one can be told
  from the rest. Throttling, an expired session and connection failures are
  not treated this way; they fail the sync as before.
- **Every item refused.** When every item of a batch of several is refused,
  the fault is taken to be the request or the server, and the sync fails with
  that error instead of listing each event as failing. The cost: two events
  that are both bad and alone in one batch fail the sync.
- **Rebuild.** Before the calendar is emptied, the first page of a first sync
  is read, to prove events can be fetched.
- **Sync state and failing events.** The source's sync state moves past a
  failing event at once. The engine keeps the list of failing events itself
  and fetches them again with `getEvents`: at every check until three checks
  in a row have failed, then hourly.
- **A series with a failing changed occurrence** counts as failing as a whole.
- **Listings.** A FindItem result without `RootFolder.TotalItemsInView` is an
  error, so it can never pass for a complete, empty listing.
- **OverBudgetException** is detected by its name anywhere in a failed
  response, or in the top-level text fields of a successful one's `Body`.
- **Reachability probe.** Before a silent sign-in, one `HEAD` request goes to
  the Outlook address. If it fails, the sign-in window isn't opened and the
  failure is reported as a connection error, not as a sign-in the user must
  complete.
- **Supported hosts.** The Outlook address must be on `outlook.office.com`
  (or `outlook.office365.com`, which is rewritten) or
  `outlook.cloud.microsoft`, the only hosts the add-on may contact.
- **Another account.** Signing in as a different address creates a second
  calendar with a full sync. The first calendar is left for the user to
  delete.
- **Sensitivity `Personal`** is treated as private.
- **Day of month above 28.** Day 31 becomes `BYMONTHDAY=-1`; days 29 and 30
  become "the last of days 28 to N". Exchange is assumed to fall back to the
  month's last day.
- **All-day events** take their dates from `Start` and `End` read in the
  event's own time zone.
- **First-sync paging overlap.** Each first-sync page starts 20 items early.
  The listing is sorted by modification time, so an item changed or deleted
  during the sync shifts later items; the overlap keeps them from being
  skipped.
- **Large deletions "agree"** when two consecutive syncs propose exactly the
  same set of events.
- **`listChanges` and `listAllEventIds`** take an optional `{ signal }`, and
  `listChanges` also returns `failedEventIds`. The interface gains
  `getAccount()`, `getEvents()`, `SignInHost.clearSession()` and a `signal`
  option on `openSignInPage`. These extend the spec's interface; nothing was
  removed.
- **Hidden events.** An event hidden behind another with the same UID is kept
  in the add-on's storage. An item that was displayed and then lost its place
  is kept without its details, which are fetched again if it is needed.
- **Unchanged events are not stored again.** The engine skips an event whose
  modification time equals the cached one, so the item at the high-water mark
  isn't rewritten every minute.
- **Offline.** When Thunderbird reports it is offline, the check is skipped
  without a sign-in attempt or a notification.

## Verification status

- Layers 1 and 2, the iCalendar conversion and the background script's wiring
  are covered by `node --test`. The wiring test uses fake WebExtension APIs.
- No code has run inside Thunderbird. `docs/manual-tests.md` lists the checks
  still to do.

## Code review

An independent review of the whole change set was run on 2026-12-16 under the
same clean-room rules. Its findings were fixed, except these, which are left
open on purpose:

- `RecurrenceId` is preferred over `OriginalStart`, as the spec says; check
  this against the first recording;
- CLDR's older zone names (such as `Asia/Calcutta`) are passed to Thunderbird
  as they are; check that Thunderbird knows them.

Spec 1.5 then settled the other three: the week start, the item hidden by a UID
clash, and a "Sign in" click during a silent attempt.

A second independent review, of the whole branch with the spec 1.5 changes in
focus, was run on 2026-12-16 before the first run in Thunderbird. All of its
findings were fixed. Its fix for a server that refuses every event carries the
cost noted under "Every item refused" above.

## Recordings from a real account

On 2026-12-17 the user supplied 99 responses saved by the developer setting
during a run of version 1.0.0 in Thunderbird 161 (42 FindItem, 55 GetItem,
2 GetFolder). They are not in the repository.

### How well they are sanitised

Every name, address, subject, body, location and id had been replaced. These
real values remain, which is why the recordings are kept out of the
repository:

- the dates and times of meetings, and when each item was created, changed
  and answered;
- recurrence patterns, the number of attendees and their answers;
- counts (items in the folder, an attachment's size) and the server version;
- the time zone;
- in the zip only, macOS metadata files naming the Thunderbird extension
  instance.

### What they showed

They covered incremental checks only, of four series and their changed
occurrences. No single event, all-day event, cancelled occurrence or error
was recorded.

| Point | Finding | Action |
|---|---|---|
| Listing | The folder listing names series and single events only, as spec 4.3 says. A series' changed occurrences are fetched only through its `ModifiedOccurrences`. | No change, beyond a guard: an occurrence that is ever listed by itself is skipped with a warning. |
| `MyResponseType` | Not sent, even though asked for. The item's own `ResponseType` carries the user's answer. | Read `MyResponseType`, then `ResponseType`. |
| Location | Sent as `Location.DisplayName`, not `EnhancedLocation`. | Read either. |
| `RecurrenceId` and `OriginalStart` | Both present on a changed occurrence and equal in all 757 cases. | No change; the open point from the first review is settled. |
| `FirstDayOfWeek` | Present on weekly patterns (`Sunday`). | No change. |
| Dates | `Start` and `End` are UTC with `Z`; range dates are a date followed by an offset or `Z`, such as `2026-01-05+01:00`. | No change. |
| Free/busy | Sent as `FreeBusyType`. | No change; already read. |
| Listing fields | `TotalItemsInView`, `IndexedPagingOffset` and `IncludesLastItemInRange` are as the spec says. | No change. |
| Item at the mark | Every check fetched the newest item again, with all 57 of its changed occurrences. | The items read at the mark are remembered in the sync state and not fetched again. |

Every recorded series converts with its changed occurrences, the resulting
iCalendar text parses, and each occurrence's original start falls on its
series' rule.

### A mistake made while reading them, and its correction

The 99 responses come from two recorder sessions, and each session numbers
its invented ids from 1. Ids were at first matched across both sessions, which
made changed occurrences appear to be in the folder listing. Version 1.0.1 was
built on that: it fetched a series for each listed occurrence, kept series ids
in the sync state, and emptied and refilled an existing calendar once. Matched
within each session, no occurrence is listed. Version 1.0.2 removes all of
that. The other findings above do not depend on matching ids and stand.

When reading recordings, never match invented values across sessions; the
counter in each file name restarts at 1 with every session.

Still unconfirmed by a recording: single and all-day events, cancelled
occurrences, throttling and expired-session responses, and whether the server
changes a series' modification time when one occurrence changes.

### Fixtures taken from them

On 2026-12-17, after checking them, the user approved committing four reduced
files (`tests/fixtures/owa/recorded-*.json`). Their dates are moved by one
fixed amount; times of day, weekday patterns and the time zone are real.
`tests/fixtures/owa/README.md` says what else was done to them.

## Why three libraries are bundled

Reviewed on 2026-12-17. The decision, passed on by the session coordinating
this work as the user's, is to keep all three as they are.

- **ical.js.** Thunderbird's own copy does what spec 6.1 asks: the experiment
  hands iCalendar text to Thunderbird's parser, which turns it into calendar
  items. The bundled copy only writes that text. Thunderbird's copy is a
  privileged module that the add-on's ordinary code can't load, and writing
  the text in ordinary code keeps privileged code small (spec section 2) and
  the conversion testable under Node (spec 6.3). The two copies differ in how
  they expand some rules, which doesn't matter because Snowbird never expands
  rules.
- **luxon.** It gives an instant's wall-clock time and offset in a named time
  zone, checks zone names, and finds the end of a day in a zone. `Intl` could
  do this only with date arithmetic of our own, which the project conventions
  advise against. ical.js's time zone support needs zone definitions that
  only Thunderbird's privileged code has.
- **windows-iana.** It carries the CLDR table that spec 4.5 requires for
  turning Windows time zone names into IANA ones.

Open for later: replacing luxon with `Temporal`, once it is confirmed that
Thunderbird 161 has it and the Node version used for tests has it without a
flag (Node 24 does not).
