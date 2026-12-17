# Manual test checklist

These checks need a real Thunderbird and a real Microsoft 365 work or school
account. Version 1.0.0 was run through them on 2026-12-17 and passed all but
sign-in renewal (check 6), which was still to be confirmed. Run them again
after each update; version 1.0.1 changes how series are stored, so check 4
matters most.

Open the Error Console (Tools > Developer Tools > Error Console) before you
start. Snowbird's log lines begin with `Snowbird:`.

## Before you start

On macOS, `docs/install-on-macos.md` has copy-and-paste steps that do all of
this in a separate, throwaway profile; use those instead of this section.

1. Build the add-on file:

   ```
   npm install && npm run package
   ```

2. In Thunderbird 161 or later, open Add-ons and Themes, choose the gear menu,
   then "Install Add-on From File", and pick `dist/snowbird-1.0.1.xpi`.
3. Accept the permissions prompt. The settings page opens by itself.

If Thunderbird refuses the add-on's privileged part, check the preference
`extensions.experiments.suppressed` in the Config Editor. If it is `true`, add
`snowbird@calendar.local` to `extensions.experiments.allowed` and restart.

## 1. First sign-in

1. In the settings page, check the state reads "○ Not signed in".
2. Choose "Sign in". A window opens showing Microsoft's sign-in page.
3. Sign in, including any multi-factor step.

Expected:

- The window closes by itself once Outlook on the web has loaded.
- The state reads "✓ Signed in" and "Signed-in address" shows your address.
- A calendar named after your address appears in the Calendar tab, marked
  read-only, and fills with your events.
- "Last successful sync" shows a time, "Last error" reads "✓ None", and
  "Cached events" shows a number.
- Thunderbird's saved passwords contain nothing for Microsoft.

## 2. A new meeting appears within a minute

1. In Outlook on the web, create a meeting for later today.
2. Wait up to one minute.

Expected: the meeting appears in the Thunderbird calendar with the right
title, time, location and attendees.

## 3. A cancelled meeting disappears within a minute

1. In Outlook on the web, delete the meeting from step 2.
2. Wait up to one minute.

Expected: the meeting is gone from the Thunderbird calendar.

Also check a meeting someone else cancels: it shows as cancelled while Outlook
still lists it, and disappears once you remove it in Outlook.

## 4. A recurring meeting with one moved occurrence

1. In Outlook on the web, create a weekly meeting.
2. Move one occurrence to another day and time. Delete another occurrence.
3. Wait up to one minute.

Expected: Thunderbird shows the series, with the moved occurrence at its new
time only and the deleted occurrence missing.

Do this with the Calendar tab open the whole time, without switching views:
the change must show without a restart. Then rename a single meeting in
Outlook and check the new title appears the same way.

Repeat with at least one of each: daily, monthly on a date, monthly on the
31st, monthly on "the last Tuesday", yearly, every two weeks on two days, and
an all-day event. For the all-day event, check it sits on the right day. For
the fortnightly one, check it falls in the same weeks as in Outlook.

Also check:

- a meeting with a formatted description shows its formatting when opened;
- a meeting created in a time zone such as India's or Ukraine's shows at the
  right time, and the Error Console reports no unknown time zone.

## 5. Offline

1. Turn the network off, or choose File > Offline > Work Offline.
2. Wait two minutes, then restart Thunderbird while still offline.

Expected: every event stays visible. No sign-in window opens and no
notification appears. The settings page shows "⚠" with an offline or network
error under "Last error".

3. Turn the network back on.

Expected: the next check succeeds and "Last error" returns to "✓ None".

## 6. Sign-in renewal

1. Leave Thunderbird running for at least 90 minutes.

Expected:

- "Last successful sync" keeps advancing the whole time.
- About once an hour a minimised window appears briefly in the Dock and closes
  by itself. It never takes the keyboard focus.
- No notification appears.

2. To test the case where you must act: in Outlook on the web, sign out of all
   sessions (or have an administrator revoke your sessions), then wait.

Expected:

- One notification appears asking you to sign in. No second one follows.
- The settings page reads "⚠ Sign-in needed".
- Events stay visible.
- A minimised window appears at most every five minutes.
- Clicking the notification opens the sign-in window; after signing in,
  syncing resumes.
- Choosing "Sign in" while a minimised window is open closes that window and
  opens the sign-in window at once.

## 7. After a restart

1. Quit and reopen Thunderbird.

Expected: the same calendar is there with its events at once (no second
calendar is created), and a sync completes within a minute or so after a
minimised sign-in window closes by itself.

## 8. Read-only and settings

- Try to edit, move and delete an event in the Snowbird calendar. Thunderbird
  should refuse each.
- Check no event has a reminder.
- "Skipped events" reads "✓ None". If it ever shows a number, the titles
  listed are events Snowbird could not fetch; note the Error Console lines
  beside them.
- "Sync now" runs a check; "Rebuild calendar" empties and refills the
  calendar.
- Delete the Snowbird calendar in Thunderbird. Within a minute a new one is
  created and filled.
- Change the check interval to 5 and save. Checks then happen every five
  minutes.
- "Sign out" returns the state to "○ Not signed in", keeps the events, and the
  next "Sign in" asks for your account again.
- Type an Outlook address on another host, such as `https://example.com/owa/`,
  and save. It is refused with a message.
- Go offline and choose "Rebuild calendar". It is refused and the events stay.
- If you have a second account: sign out, sign in with it, and check it gets a
  calendar of its own while the first calendar is left as it was.

## 9. Recording fixtures

1. In the settings page, tick "Developer: save sanitised server responses" and
   save.
2. Choose "Rebuild calendar".
3. Open the `snowbird-fixtures` folder in your downloads folder.

Expected: one JSON file per server response. Read them before sharing: no real
name, address, subject, body, location or id should remain. Then untick the
setting.

Things to look for in the recordings, which the spec leaves open:

- whether GetItem returns `MyResponseType`;
- the exact form of `Start`, `End` and `RecurrenceId`, and of all-day events;
- how throttling and expired sessions are reported.
