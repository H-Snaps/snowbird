# Trying Snowbird on macOS without touching your profile

These steps run Thunderbird with a separate, throwaway profile. Your normal
profile, its accounts and its calendars are not opened or changed, and
nothing is added to Thunderbird's list of profiles.

Thunderbird 161 or later must be installed in `/Applications`.

To update a test profile that already has Snowbird, install the new file the
same way (step 3); the calendar is emptied and filled again by itself once.

## 1. Get the add-on file

From your checkout of the repository:

```
git fetch origin claude/snowbird-implementation && git checkout claude/snowbird-implementation && ls -l dist/snowbird-1.0.1.xpi
```

To rebuild the file yourself instead of using the committed one:

```
npm install && npm test && npm run package
```

## 2. Create the test profile and start Thunderbird with it

This makes an empty profile folder, allows unsigned add-ons in it, and starts
a second Thunderbird beside your normal one:

```
mkdir -p "$HOME/snowbird-test-profile" && echo 'user_pref("xpinstall.signatures.required", false);' >> "$HOME/snowbird-test-profile/user.js" && /Applications/Thunderbird.app/Contents/MacOS/thunderbird -no-remote -profile "$HOME/snowbird-test-profile" &
```

Thunderbird offers to set up an email account. Close that tab; Snowbird needs
no mail account.

## 3. Install the add-on

Show the file in Finder, ready to pick:

```
open -R dist/snowbird-1.0.1.xpi
```

Then, in the test Thunderbird:

1. Open the menu (≡) and choose "Add-ons and Themes".
2. Choose the gear button, then "Install Add-on From File…".
3. Pick `snowbird-1.0.1.xpi` and accept the permissions.

Snowbird's settings page opens by itself.

If the install is refused, open Settings, search for "Config Editor", and
check these preferences, then try again:

| Preference | Needed value |
|---|---|
| `xpinstall.signatures.required` | `false` |
| `extensions.experiments.enabled` | `true` |
| `extensions.experiments.suppressed` | `false`, or add `snowbird@calendar.local` to `extensions.experiments.allowed` |

## 4. Run the checks

Open the Error Console (menu ≡ > Tools > Developer Tools > Error Console),
then work through `docs/manual-tests.md` from "1. First sign-in". Skip its
"Before you start" section, which these steps replace.

To start the test Thunderbird again later, for the restart check:

```
/Applications/Thunderbird.app/Contents/MacOS/thunderbird -no-remote -profile "$HOME/snowbird-test-profile" &
```

## 5. Clean up

Quit the test Thunderbird, then delete its profile. This removes the Snowbird
calendar, its settings and the Microsoft session cookies. Files saved in
`~/Downloads/snowbird-fixtures` stay.

```
rm -rf "$HOME/snowbird-test-profile"
```
