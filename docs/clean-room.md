# Clean-room record

Snowbird is implemented only from `snowbird-spec.md` and public documentation.
No source of any existing Exchange add-on for Thunderbird was searched for,
downloaded or read.

## Specification version

`snowbird-spec.md` version 1.2, dated 2026-12-16.

## Questions and answers

Asked 2026-12-16, before any code was written. Answers are filled in as they
arrive.

| # | Question | Answer |
|---|---|---|
| 1 | Recorded OWA fixtures: no tenant is reachable from the build environment. Will the user supply sanitised recordings, or should fixtures be hand-built from the spec and the EWS reference until a capture can be made? | open |
| 2 | Which account address identifies the signed-in user (for `myResponse` and for naming the calendar)? The spec doesn't say where it comes from. | open |
| 3 | `notifications.create` doesn't support buttons in Thunderbird 161. Is a clickable notification acceptable instead of a "Sign in" button? | open |
| 4 | `windows.create` doesn't support `focused: false` in Thunderbird 161. Is a minimised popup window acceptable for silent renewal, or should a hidden browser be built in the experiment? | open |
| 5 | Which Outlook hosts get host permissions: only the default, or `outlook.office.com` and `outlook.cloud.microsoft` both? | open |
| 6 | For a tenant on `outlook.cloud.microsoft`, what does the token request's `scope` contain? | open |
| 7 | Can two calendar items share one `UID`, and if so how should they be keyed? | open |
| 8 | What GetItem batch size should be used? The spec gives none. | open |
| 9 | Should `signOut()` also clear the Microsoft session cookies in the add-on's container? | open |
| 10 | May the engine's cache be backed by the Thunderbird calendar itself (items) plus `storage.local` (sync state), rather than a second copy of every event? | open |
| 11 | Are `windows-iana`, `ical.js` and `luxon` acceptable as vendored libraries? | open |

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

### Package registry metadata

- `https://registry.npmjs.org/windows-iana` (version and licence only)
- `https://registry.npmjs.org/ical.js` (version and licence only)
- `https://registry.npmjs.org/luxon` (version and licence only)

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
- `extensions.experiments.enabled` is true. A new preference pair,
  `extensions.experiments.suppressed` (default false) and
  `extensions.experiments.allowed` (an id list), exists; if suppression is
  ever switched on by default, Snowbird's id would have to be added to the
  allowed list by the user.
