# OWA fixtures

Every file here is **hand-built** from `snowbird-spec.md` and Microsoft's public
EWS reference. None is a recording of a real server, and all names, addresses
and ids are invented.

Replace them with sanitised recordings once the developer setting "Save
sanitised server responses" has been used against a real account (spec
section 9).

## Checked against recordings

On 2026-12-17 the field names and value forms here were compared with
sanitised recordings from a real account, and these were brought into line:

- every item has `CalendarItemType` (`Single`, `RecurringMaster` or
  `Exception`);
- the location arrives as `Location.DisplayName`;
- the user's own answer arrives as the item's `ResponseType`, and
  `MyResponseType` was not sent;
- a changed occurrence has both `RecurrenceId` and `OriginalStart`. The
  folder listing does not name it; only its series is listed.

The recordings themselves are not in the repository: they still carry the real
dates and times of meetings.
