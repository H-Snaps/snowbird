# Trying Snowbird on macOS without touching your profile

These steps run Thunderbird with a separate, throwaway profile. Your normal
profile, its accounts and its calendars are not opened or changed, and
nothing is added to Thunderbird's list of profiles.

Thunderbird 161 or later must be installed in `/Applications`.

To update a test profile that already has Snowbird, install the new file the
same way (step 3). The calendar and the sign-in are kept.

## 1. Get the add-on file

From your checkout of the repository:

```
git fetch origin claude/snowbird-implementation && git checkout claude/snowbird-implementation && ls -l dist/snowbird-1.0.2.xpi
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
open -R dist/snowbird-1.0.2.xpi
```

Then, in the test Thunderbird:

1. Open the menu (≡) and choose "Add-ons and Themes".
2. Choose the gear button, then "Install Add-on From File…".
3. Pick `snowbird-1.0.2.xpi` and accept the permissions.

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

## 5. Keep the test profile as your normal one (optional)

If the test went well and you want Thunderbird to open this profile from now
on, swap it into the place of your default profile. This is the one way that
was tried and worked; Thunderbird's own "Create Profile" wizard made a new,
empty profile instead of using the chosen folder.

Quit every Thunderbird, then run:

```
if pgrep -f "Thunderbird.app" > /dev/null; then echo "Thunderbird is still running. Quit it, then run this again."; else DEFAULT_PATH="$(grep -m1 '^Default=' "$HOME/Library/Thunderbird/installs.ini" 2>/dev/null | cut -d= -f2)"; DEFAULT_PROFILE="$HOME/Library/Thunderbird/$DEFAULT_PATH"; if [ -z "$DEFAULT_PATH" ] || [ ! -d "$DEFAULT_PROFILE" ] || [ ! -d "$HOME/snowbird-test-profile" ]; then echo "Could not find the default profile or the test profile. Nothing was changed."; else mv "$DEFAULT_PROFILE" "$DEFAULT_PROFILE.old" && mv "$HOME/snowbird-test-profile" "$DEFAULT_PROFILE" && echo "Done. Your earlier profile is now $DEFAULT_PROFILE.old"; fi; fi
```

It changes nothing while Thunderbird is running, or if it can't find both
profiles. Otherwise it sets your earlier default profile aside with `.old`
added to its name and gives the test profile its place. Thunderbird then opens
the test profile, with the calendar and the sign-in, whenever it starts.

The earlier profile is kept, not deleted. Remove the `.old` folder yourself
once you're sure you want nothing from it. If you took this step, skip the
clean-up below: the test profile is now your real one.

## 6. Clean up

Quit the test Thunderbird, then delete its profile. This removes the Snowbird
calendar, its settings and the Microsoft session cookies. Files saved in
`~/Downloads/snowbird-fixtures` stay.

```
rm -rf "$HOME/snowbird-test-profile"
```
