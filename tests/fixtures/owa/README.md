# OWA fixtures

Every file here except the four `recorded-*.json` files is **hand-built** from
`snowbird-spec.md` and Microsoft's public EWS reference. All names, addresses
and ids are invented.

The hand-built files still cover what no recording has shown yet: single and
all-day events, cancelled occurrences and error responses. Replace them as
recordings of those arrive (spec section 9).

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

The full recordings are not in the repository: they still carry the real
dates and times of meetings.

## Recorded fixtures

The four `recorded-*.json` files are the exception to "hand-built". They come
from those recordings, reduced to three series and six of their changed
occurrences, and the user checked them before they were committed.

| File | Holds |
|---|---|
| `recorded-find-item.json` | a folder listing naming the three series |
| `recorded-get-item-series.json` | the three series |
| `recorded-get-item-occurrences.json` | their changed occurrences |
| `recorded-get-folder.json` | the calendar folder |

What was done to them:

- every name, address, subject, body, location and id is invented;
- every date is moved by one fixed amount, chosen so that weekdays and
  daylight-saving weeks still line up;
- fields the tests don't use are dropped, attendee lists and occurrence lists
  are cut short, and counts are replaced.

What is still real: times of day, weekday patterns and the time zone.

Invented ids match only within these four files. In the full recordings each
recorder session numbers its invented values from 1, so they must never be
matched across sessions.
