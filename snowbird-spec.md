# Snowbird: specification

Read-only Microsoft 365 calendar for Thunderbird.

Version 1.5, 2026-12-16.

## 0. Clean-room rules (read first)

This specification was written by someone who studied an existing commercial
add-on. You, the implementer, must work only from this document and from public
documentation (Microsoft, Thunderbird/Mozilla, MDN, CLDR).

- Do not look for, download or read the source of any existing Exchange add-on
  for Thunderbird. That includes "Owl" / "Eule für Exchange", ExQuilla, TbSync
  providers and similar.
- If something is missing or unclear, write the question down and ask the user.
  Don't fill the gap from another add-on.
- Record in `docs/clean-room.md`:
  - the version of this spec you worked from;
  - every question you asked and its answer;
  - every external source you used, with its URL.

## 1. Goal

A Thunderbird add-on that shows the user's Microsoft 365 (Exchange Online)
main calendar in Thunderbird, read-only, kept up to date within about a minute,
and still available offline.

### Requirements

1. **Calendar only.** No mail, contacts, sending, tasks or free/busy lookups.
2. **Read-only.** It never changes anything on the server. Accepting or
   declining invitations, editing and deleting are not supported.
3. **Prompt updates.** By default it checks for changes every minute
   (configurable).
4. **Reliable deletions.** Cancelled or deleted meetings disappear at the next
   check. This must be proven by tests (see 6.3).
5. **Offline-safe.** Cached events stay visible when the network or the sign-in
   fails. No failure ever empties the calendar.
6. **Never hangs.** Every network request and every whole sync has a time
   limit, so one stalled request can't stop later syncs.
7. **Sign-in** happens in a Thunderbird window showing Microsoft's own page, so
   multi-factor sign-in and single sign-on work. The add-on never stores the
   user's password.
8. **Privacy.** The add-on contacts only Microsoft's sign-in and Outlook
   servers. There's no telemetry, error reporting, licence check or update
   check. Logs stay in the local console only, and don't include tokens.
9. **Main calendar only for now.** The design must not prevent adding further
   calendars later.
10. **The Exchange connection is a replaceable library** (section 3). OWA is
    the only implementation for now, but Microsoft Graph could be added later
    without touching the other layers.
11. **No reminders of its own.** Events are stored without reminders. A
    separate add-on, "Meeting Alerts", handles alerts. Copying Exchange's
    reminder may become an option later.

### Environment

- Thunderbird 161 or later on macOS. Windows and Linux shouldn't be broken on
  purpose, but aren't tested.
- Exchange Online (Microsoft 365) work or school accounts only. On-premises
  Exchange and personal outlook.com accounts are out of scope.
- The user installs the add-on unsigned, from a file.

## 2. Architecture

```
src/
  connection/            Layer 1: no Thunderbird APIs, runs in Node for tests
    calendar-source.js   the CalendarSource interface and shared event format
    owa/                 the OWA implementation
  sync/                  Layer 2: protocol-independent sync engine, runs in Node
  thunderbird/           Layer 3: background script, sign-in window, settings
  experiments/           the only privileged code (Thunderbird internals)
tests/                   Node tests (node:test), with recorded OWA fixtures
docs/
```

- **Layers 1 and 2** must not use any Thunderbird, WebExtension or DOM API.
  Their dependencies are passed in, such as `fetch` (or something equivalent),
  the clock and storage, so they run under Node.
- **Layer 3** wires them to Thunderbird.
- **Privileged code** goes only in `experiments/` and is kept as small as
  possible.

## 3. Layer 1: the `CalendarSource` interface

Write this interface in JSDoc. Every implementation must provide:

| Member | Description |
|---|---|
| `capabilities` | `{ reportsDeletions: boolean, canWrite: boolean }`. OWA is `{ reportsDeletions: false, canWrite: false }`. |
| `signIn({ interactive })` | Obtains credentials. If `interactive` is false and the user would have to act, it rejects with `SignInRequiredError` instead of showing anything. Signing in itself is delegated to a `SignInHost` (see below), so this layer stays free of Thunderbird code. |
| `signOut()` | Forgets the credentials. |
| `listCalendars()` | Returns `[{ id, name, isMain }]`. |
| `listChanges(calendarId, syncState)` | Returns `{ changedEvents, deletedEventIds \| null, nextSyncState, isComplete }`. `syncState` is an opaque string, or null for a first sync. `deletedEventIds` is null when the source can't report deletions. `isComplete` is false when more pages remain, in which case the engine calls again with `nextSyncState`. |
| `listAllEventIds(calendarId)` | Returns `{ eventIds, totalReported }`. `eventIds` is every event id currently visible in the calendar view, and `totalReported` is the total the server claims. Used for deletion detection. |

### `SignInHost` interface

Layer 3 provides this to the connection. It is:

`openSignInPage(url, { interactive, watch })` → resolves when `watch` reports
success, rejects if the user closes the page or it times out.

`watch` receives network events from the page (request headers and response
bodies on chosen URLs), so a connection can pick up a token. If a connection
needs a different method, extend the interface rather than adding Thunderbird
code to Layer 1.

### Shared event format

All dates are ISO 8601 strings with an offset, plus an IANA time zone name.

```
{
  id,                   // stable per event across syncs (the iCalendar UID)
  sourceId,             // the connection's own item id
  title, location, descriptionText, descriptionHtml,
  start, end, timeZone, isAllDay,
  status,               // "confirmed" | "cancelled"
  showAs,               // "busy" | "free"
  organizer: { name, email },
  attendees: [{ name, email, role: "required" | "optional",
                response: "accepted" | "tentative" | "declined" | "none" }],
  myResponse,           // as `response`; "organizer" if the user organised it
  categories: [],
  privacy,              // "public" | "private" | "confidential"
  created, lastModified,
  recurrence: null | {
    frequency,          // "daily" | "weekly" | "monthly" | "yearly"
    interval,
    daysOfWeek: [],     // "MO", "TU", ...
    weekStart,          // "MO", "SU", ...; the first day of the week
    weekOfMonth,        // 1-4, or -1 for last
    dayOfMonth, monthOfYear,
    count, until        // at most one is set; `until` is a date
  },
  cancelledOccurrences: [start, ...],   // original start of each removed occurrence
  changedOccurrences: [ { ...event, originalStart } ]
}
```

Each connection converts its own format into this one. Converting it to
iCalendar or Thunderbird objects is Layer 3's job.

## 4. The OWA connection

OWA is the private JSON API behind Outlook on the web. It isn't officially
documented, but it accepts Exchange Web Services (EWS) request structures in
JSON. Microsoft's public EWS reference is therefore the best guide to field
meanings: FindItem, GetItem, CalendarItem, Recurrence and so on.

### 4.1 Service endpoint

- **Base URL.** This is a setting. The default is `https://outlook.office.com/owa/`.
  Some tenants use `https://outlook.cloud.microsoft/owa/`. Treat
  `outlook.office365.com` as `outlook.office.com`, because it redirects there.
- **Calls** are `POST {base}service.svc` with these headers:
  - `Action: <ActionName>` (for example `FindItem` or `GetItem`);
  - `Content-Type: application/json; charset=utf-8`;
  - `Authorization: Bearer <access token>`.

  The body is a JSON object:
  ```
  { "__type": "<Action>JsonRequest:#Exchange",
    "Header": { "__type": "JsonRequestHeaders:#Exchange",
                "RequestServerVersion": "Exchange2013" },
    "Body": { "__type": "<Action>Request:#Exchange", ... } }
  ```
- **Responses** are JSON. The useful part is usually under `Body`. When
  `Body.ResponseMessages.Items` has a single entry, that entry is the result.
  An entry with `MessageText` is an error, and its `ResponseCode` gives the
  type.

### 4.2 Signing in and the token

- Open Outlook on the web (`https://<host>/mail/`) in a Thunderbird tab or
  window. Use its own cookie container (`contextualIdentities` and
  `cookieStoreId`), so the Microsoft session is separate from other sites and
  persists between sign-ins.
- After sign-in, Outlook on the web obtains an access token from
  `login.microsoftonline.com`. The request is a form POST (typically to the tenant's `/oauth2/v2.0/token` endpoint) whose
  `scope` includes `https://outlook.office.com/.default`, or
  whose `grant_type` is `authorization_code`. The JSON response contains
  `access_token`. There are two ways to capture it:
  - read that response with `webRequest.filterResponseData`;
  - read the `Authorization: Bearer ...` header on the page's own requests to
    `service.svc` with `webRequest.onSendHeaders`.

  Supporting both is more robust.
- **Check the token** by making one cheap call, for example GetFolder for the
  `calendar` folder. Then close the sign-in tab automatically.
- **Renewal.**
  - Keep the token in memory only.
  - When a call fails as expired (4.4), sign in again with
    `interactive: false`. The Microsoft session cookies in the add-on's
    container usually let this finish without the user doing anything. Do it
    in a minimised popup window, which Thunderbird 161 supports. A brief
    appearance in the macOS Dock is acceptable. A fully hidden browser may come
    later.
  - If user action is needed, don't pop up repeatedly. Show the state in the
    settings page and in one Thunderbird notification. Clicking the
    notification starts the sign-in, because notifications can't have
    buttons.
    Keep showing cached events, and keep retrying silently every 5 minutes.
  - When the user clicks the notification or the settings page's "Sign in"
    while a silent attempt is running, cancel that attempt and open the
    sign-in window straight away.
- Only one sign-in may run at a time. Callers that need a token while one is
  running wait for it.
- Permissions needed include `webRequest`, `webRequestBlocking`, `cookies`,
  `contextualIdentities` and `tabs`, plus host permissions for
  `login.microsoftonline.com`, `outlook.office.com` and
  `outlook.cloud.microsoft`, all requested up front. Request nothing broader.

### 4.3 Calls used

All three are read-only.

**FindItem: list the calendar folder.**

```
Body: {
  "__type": "FindItemRequest:#Exchange",
  "ItemShape": { "__type": "ItemResponseShape:#Exchange", "BaseShape": "IdOnly",
     "AdditionalProperties": [ { "__type": "PropertyUri:#Exchange",
                                 "FieldURI": "item:LastModifiedTime" } ] },
  "ParentFolderIds": [ { "__type": "DistinguishedFolderId:#Exchange", "Id": "calendar" } ],
  "Traversal": "Shallow",
  "Paging": { "__type": "IndexedPageView:#Exchange", "BasePoint": "Beginning",
              "Offset": <n>, "MaxEntriesReturned": <up to 1000> },
  "ViewFilter": "All",
  "SortOrder": [ { "__type": "SortResults:#Exchange", "Order": "Ascending" | "Descending",
                   "Path": { "__type": "PropertyUri:#Exchange",
                             "FieldURI": "item:LastModifiedTime" } } ]
}
```

- The response has `RootFolder.Items` (each with `ItemId.Id` and
  `LastModifiedTime`), `RootFolder.TotalItemsInView`, and
  `RootFolder.IndexedPagingOffset` (the offset of the next page).
- This lists series masters and single events, not individual occurrences.
- The listing can't be filtered by modification date, so incremental sync works
  as follows:
  1. Sort descending by `LastModifiedTime`.
  2. Read a small first page (about 5), then larger pages, until an item is
     older than the saved high-water mark.
  3. Re-fetch items whose time equals the mark, which is harmless.
- On the first sync, page through everything in ascending order. Save progress
  in the sync state, so a sync that's interrupted carries on from where it
  stopped.

**GetItem: fetch full details** for a batch of item ids.

- Send up to 50 ids per request (section 9).
- Use `"BaseShape": "Default"` plus these `AdditionalProperties` (FieldURI):
  - `item:` `Body`, `TextBody`, `Categories`, `Importance`,
    `DateTimeCreated`, `LastModifiedTime`, `Sensitivity`;
  - `calendar:` `IsAllDayEvent`, `EnhancedLocation`, `IsCancelled`,
    `RequiredAttendees`, `OptionalAttendees`, `Recurrence`,
    `ModifiedOccurrences`, `DeletedOccurrences`, `UID`, `RecurrenceId`,
    `DateTimeStamp`, `StartTimeZone`, `EndTimeZone`, `IsOnlineMeeting`.
- Each response item has `Subject`, `Start`, `End` (ISO strings that
  `Date.parse` accepts), `Organizer.Mailbox` (`Name`, `EmailAddress`), and the
  properties above.
- The user's own response isn't confirmed to be in this shape. Check for
  `MyResponseType` in a recorded response. If it's missing, request it as an
  additional property, or take it from the attendee whose address matches the
  signed-in user.
- `ModifiedOccurrences` lists only ids. Fetch their full details with a second
  GetItem.
- **Warning:** GetItem may still succeed for items that no longer appear in the
  calendar view. Never use GetItem to decide whether an item was deleted.

**GetFolder for `calendar`** is the cheap call used to check the token and the
connection.

### 4.4 Errors and throttling

| What the server returns | Meaning |
|---|---|
| HTTP 401 or 440 | Session or token expired. Sign in again (4.2), then retry once. |
| HTML instead of JSON, after a redirect | Session expired, same as above. |
| `ResponseCode` `ErrorTooManyObjectsOpened` or `ErrorExceededConnectionCount`, or an `OverBudgetException` | Throttling. An `OverBudgetException` message may contain the allowed concurrency (`'MaxConcurrency' ... '<n>' ... 'Owa'`). Reduce parallel requests (start at no more than 5; the floor is 1), then retry with back-off. |
| Any other `MessageText` | Error with `ResponseCode` as its type. |
| Network failure or time limit reached | Retry at the next sync. Keep the cache. |

### 4.5 Converting to the shared format

| OWA field | Shared format |
|---|---|
| `UID` (fall back to `ItemId.Id`) | `id` |
| `ItemId.Id` | `sourceId` |
| `Subject` | `title` |
| `EnhancedLocation.DisplayName` | `location` |
| `TextBody.Value` | `descriptionText` |
| `Body.Value`, when `Body.BodyType == "HTML"` | `descriptionHtml` |
| `Start` / `End` | `start` / `end` |
| `StartTimeZone.Id` (or `.Name`) | `timeZone`. These are Windows time zone names; map them to IANA with the CLDR `windowsZones` data, through a maintained library or the CLDR file itself. |
| `IsAllDayEvent` | `isAllDay` |
| `IsCancelled` | `status: "cancelled"` |
| `LegacyFreeBusyStatus` / `FreeBusyType`: `Free` | `"free"`. Everything else (`Busy`, `OOF`, `WorkingElsewhere`, `Tentative`) is `"busy"`. |
| `Sensitivity`: `Normal`, `Private`, `Confidential` | `privacy` |
| `ResponseType` / `MyResponseType`: `Organizer`, `Accept`, `Tentative`, `Decline`, `Unknown`, `NoResponseReceived` | `"organizer"` (for `myResponse` only; for attendees it is `"accepted"`), `"accepted"`, `"tentative"`, `"declined"`, `"none"`, `"none"` |
| `RequiredAttendees` / `OptionalAttendees` `[].Mailbox` | `attendees` |
| `Recurrence.RecurrencePattern.__type` starting with `Daily`, `Weekly`, `RelativeMonthly` / `AbsoluteMonthly`, `RelativeYearly` / `AbsoluteYearly` | `frequency` |
| `RecurrencePattern.Interval` | `interval` (default 1; yearly patterns have none) |
| `RecurrencePattern.DaysOfWeek` | Space-separated English day names, or one of `Day`, `Weekday`, `WeekendDay`. Becomes `daysOfWeek`. |
| `RecurrencePattern.FirstDayOfWeek` (English day name; documented for weekly patterns in the EWS reference) | `weekStart`. Default `"MO"` when it's missing. Layer 3 writes it as the rule's `WKST`. |
| `RecurrencePattern.DayOfWeekIndex`: `First` to `Fourth`, `Last` | `weekOfMonth` 1–4, or -1 for `Last` |
| `DayOfMonth`, `Month` (English month name) | `dayOfMonth`, `monthOfYear` |
| `RecurrenceRange.NumberOfOccurrences` | `count` |
| `RecurrenceRange.EndDate` (the first 10 characters are the date) | `until` |
| `DeletedOccurrences[].Start` | `cancelledOccurrences` |
| `ModifiedOccurrences[]` (full details from the second GetItem) | `changedOccurrences`, each with `originalStart` from its `RecurrenceId` |

Record a sample of every pattern type in tests as sanitised JSON fixtures:
- invent the names, addresses and ids;
- never commit real data.

## 5. Layer 2: sync engine

For each calendar:

1. **Load the sync state.** If there isn't one, this is a full first sync.
2. **Collect changes.** Call `listChanges` repeatedly until `isComplete`.
   Store each changed event, then save `nextSyncState` after every page, so an
   interrupted sync resumes from there.
3. **Deletions.** If `capabilities.reportsDeletions` is false, after every
   incremental sync call `listAllEventIds`. Every cached event whose
   `sourceId` isn't in the list has been deleted. Apply these safety rules;
   if any fails, skip deletions this time and log why:
   - the listing must contain at least `totalReported` ids, so a partial
     listing never deletes;
   - if the cache has more than one event, never delete all of them;
   - if more than half the cache would be deleted, require two consecutive
     syncs that agree before deleting.
4. **Time limits** (configurable constants):
   - 2 minutes per request;
   - 5 minutes per whole sync.

   When the sync limit is reached, the sync is abandoned, its partial results
   are kept, and the next sync starts normally. Two syncs never overlap: a
   sync that falls due while one is still running is skipped.
5. **Failures** never clear the cache. Show the last successful sync time and
   the last error in the settings page.
6. **One bad event must never stop syncing.** If fetching an event's details
   fails, sync the rest and retry that event at the next check.
   - After 3 consecutive failed checks, skip it, so the sync state advances.
   - Keep a list of skipped events and retry them once an hour. Remove an
     event from the list when it succeeds or disappears from the listing.
   - Show the number of skipped events in the settings page, with their
     titles where known.

The engine works through a cache interface (`getAll`, `put`, `remove`,
`getState`, `setState`). Tests use an in-memory version, and Layer 3 provides
the real one.

## 6. Layer 3: Thunderbird

### 6.1 Showing the calendar

The preferred approach, to be confirmed against the Thunderbird 161 source
before building:

- The add-on creates one Thunderbird **local calendar** (the built-in
  `storage` type) named after the account, and marks it read-only so the user
  can't edit it.
- The add-on's privileged code writes the events into it directly: add,
  modify and delete, briefly lifting read-only if Thunderbird requires that.
- Because it's a normal local calendar, it works offline and survives
  restarts, and other add-ons (such as Meeting Alerts) can read it.
- This avoids registering a custom calendar provider type. With a custom type,
  Thunderbird creates a placeholder calendar at startup if the add-on hasn't
  loaded yet, and the add-on then has to replace that placeholder.
- The calendar's id is stored in the add-on's settings, so it is reused across
  restarts. If the user deletes the calendar, the add-on creates a new one and
  runs a full sync.
- Convert events to Thunderbird items with Thunderbird's bundled `ical.js` or
  its calendar item APIs:
  - recurrence becomes an RRULE, with EXDATE for cancelled occurrences and
    exceptions for changed occurrences;
  - attendees become `ATTENDEE` entries with `PARTSTAT`, so Thunderbird and
    Meeting Alerts can tell which meetings the user has declined;
  - cancelled events get `STATUS:CANCELLED`;
  - no `VALARM`s (requirement 11).

If the local-calendar approach turns out to be impossible, stop and report to
the user before switching to a custom provider.

### 6.2 Settings page

- **Account section.** Outlook address (base URL), signed-in state as text,
  and Sign in / Sign out buttons.
- **Sync section.**
  - The check interval in minutes (default 1, minimum 1).
  - Last successful sync time, last error, and the number of cached events.
  - A "Sync now" button.
  - A "Rebuild calendar" button, which clears the cache and runs a full sync.
- **Colour-blind safe.** State must never rely on colour alone, so use text,
  icons and position.

### 6.3 Tests

**Node tests** (`node --test`), using recorded fixtures and a fake clock:
- converting every recurrence pattern type, cancelled and changed occurrences,
  all-day events and time zones;
- first sync with paging, and resuming an interrupted first sync;
- incremental sync with the descending-page high-water mark;
- each deletion safety rule;
- time limits, both per request and per sync;
- the expired-session flow, which signs in again and retries once;
- throttling back-off.

**Manual checklist** in Thunderbird, written to `docs/manual-tests.md`:
- first sign-in;
- a meeting created in Outlook appears within a minute;
- a cancelled meeting disappears within a minute;
- a recurring meeting with one moved occurrence displays correctly;
- turning the network off keeps events visible;
- sign-in renewal after a token expires, roughly every hour, happens without
  interrupting the user;
- the add-on keeps working after Thunderbird restarts.

## 7. Project conventions

- **Language and formatting:** JavaScript, indented with 2 spaces, no tabs.
- **Naming:** descriptive names that read like English, and no magic values
  (use named constants).
- **Duplication:** don't repeat code; shared code goes in common functions.
- **Dependencies:** prefer maintained, widely used libraries over writing your
  own. Each one needs a compatible licence, and must be vendored or bundled so
  the add-on makes no network requests for code.
- **Comments:** short, and describe the code as it is.
- **Licence:** Mozilla Public License 2.0 (MPL-2.0).
  - Put the full licence text in `LICENSE`.
  - Put the standard MPL-2.0 header at the top of each source file.
  - Every bundled library must have an MPL-compatible licence.
- **Name:** "Snowbird". The subtitle is "Read-only Microsoft 365 calendar
  for Thunderbird".
- **Add-on id:** `snowbird@calendar.local`. Never change it once released.

## 8. Out of scope for version 1

- Writing to the server: creating, editing or deleting events, or responding
  to invitations.
- Shared, delegated or extra calendars.
- Tasks, mail, contacts and free/busy lookups.
- Teams join links.
- Microsoft Graph, EWS, on-premises Exchange and personal accounts.
- Reminders (handled by the separate Meeting Alerts add-on).

## 9. Clarifications

Answers to the build session's questions on version 1.2. Sections 4.2 and 4.3
have been updated to match.

**Test fixtures.** Hand-build the fixtures from this spec and Microsoft's EWS
reference, and mark them as hand-built. Add a developer setting that saves the
OWA responses the add-on receives to a local folder, after sanitising them: it
replaces names, email addresses, subjects, bodies, locations and ids with
invented values. The user will record real responses with it later, check
them, and share them. Until then, the `MyResponseType` question in 4.3 stays
open, and the fallback described there must be implemented.

**The user's own address.** Read it from the access token's claims, locally.
Show it in the settings page so the user can check it. The user signs in
through Outlook on the web (section 4.2) and never types the address into
Snowbird.

**Token scope on `outlook.cloud.microsoft`.** Accounts served from
`outlook.cloud.microsoft` obtain their token with a scope naming
`https://outlook.office.com/.default`, the same as `outlook.office.com`.
Capturing the `Authorization` header (section 4.2, second method) doesn't
depend on the scope, so support both methods anyway.

**Shared UIDs.** It isn't known whether two calendar items can share one UID,
for example after an invitation to a single occurrence. Key the cache by
`sourceId`. If two items have the same UID, log it, and keep the most recently
modified one in the Thunderbird calendar. When that item is deleted, show the
next most recently modified item with the same UID straight away.

**GetItem batch size.** Use up to 50 item ids per request.

**Sign-out** clears the token and every cookie in the add-on's own cookie
container, so the next sign-in starts fresh.

### Added in version 1.5

- **Week start:** `weekStart` in the shared format (sections 3 and 4.5).
- **Per-event failures:** sync engine rule 6 (section 5).
- **Shared UIDs:** the replacement rule above.
- **Sign-in during silent renewal:** section 4.2.
