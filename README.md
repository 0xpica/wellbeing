# wellbeing

A personal assistant that lives in the GNOME top bar as a **notch**: a pill
next to the clock that shows what matters right now and changes colour with context.

| Notch shows | When |
| --- | --- |
| `Look away 0:17` (green) | 20-20-20 eye break running |
| `Break 4:31` (green) | You're on a break |
| `Time for a break` (red) | A break is due |
| `Standup · 12m left` (blue) | You're in a meeting |
| `Focus 18:22` (purple) | Focus session (notifications muted) |
| `Sprint planning in 4m` (orange) | Meeting starting within 5 min |
| `Break in 14m` | Otherwise, during work hours |

Click it for today's and tomorrow's agenda (one-click **Join** for Meet, Zoom,
Teams, Webex and Whereby), break and focus controls, a quote, today's stats and
calendar sync status.

## Desktop app

A full window for everything the notch can't fit. Open **Wellbeing** from the app grid or the notch menu.

- **Overview:** your next meeting with a Join button, a break timer, a focus timer, today's agenda,
  today's stats and a quote.
- **Schedule:** the next 7 days across all calendars. Add calendars (with steps for Google, Outlook and
  iCloud) or remove them, and see the sync status of each.
- **Tasks:** lists with a color and emoji, due dates and times, priorities, and reminders with
  Done and Snooze buttons. Quick-add understands phrases like `Call bank tomorrow 10am !high #work`.
- **Notes:** like iPhone Notes. Folders, #tags (detected automatically), pinned notes, search and
  autosave. The first line becomes the title, and a blank note is discarded when you leave it.
- **Events:** create, edit and delete events, and save each to one or several calendars: your
  Google or Microsoft calendars, or **On this computer** (not synced). Give each calendar a color
  and emoji; events also get an automatic emoji (🗣️ standup, 👥 1:1, 🎂 birthday, …), or put one
  in front of the title.
- **Focus:** a large session timer with presets and a Do Not Disturb toggle.
- **Insights:** active time over the last 7 days (as a chart or a table), focus time and break adherence.
- **Settings:** every option in `config.toml`, applied live without a restart.

It is a GTK window (GJS + WebKitGTK) that hosts a local HTML UI in `app/ui/` and talks to the daemon
over D-Bus. It needs no build step and no network access, and follows the system light/dark setting.
Type is Instrument Serif and Instrument Sans (SIL OFL, bundled in `app/ui/fonts`).

```sh
make app                          # run from source (WELLBEING_DEBUG=1: inspector + console)
open app/ui/index.html            # preview the UI in a browser with sample data
```

## Features

- **Calendar sync** from Google, Outlook / Microsoft 365, iCloud, Proton, Fastmail or a local file,
  via private ICS feeds. Handles recurring events, exceptions, moved occurrences, all-day events and
  Outlook's Windows time zone names. Feeds are cached so the agenda works offline.
- **Meeting alerts** 10 min and 1 min before, with a *Join* button.
- **Break reminders** that track real activity through Mutter's idle monitor: 20-20-20 eye breaks,
  plus a proper break every hour. Stepping away for 5+ minutes or locking the screen counts as a
  break. No nagging during meetings or focus sessions, or outside work hours.
- **Focus sessions** (25/50/90 min) that turn on GNOME Do Not Disturb and restore it afterwards.
- **Quotes**: a few at random times during the day, plus one in the dropdown (click it for another).
- **Hydration nudges**, a **morning brief** (meetings today plus a quote) and an **end-of-day wrap-up**.
- **Notification sounds**: Chime, Bell or Pop (or off), for reminders only or for everything.
  Set it in Settings → Sound, or `[sound]` in `config.toml`. Break and water reminders stay on
  screen until you answer them.
- **Notifications shown by the notch**: while the extension is enabled, Wellbeing's notifications
  come from GNOME Shell directly, so their buttons respond instantly (standard notifications make
  GNOME show a busy cursor for several seconds after a click). Without the extension it falls back
  to standard notifications.

## Architecture

```
┌──────────────────────┐   D-Bus (session)    ┌──────────────────────────┐
│  wellbeing daemon     │ ◀──────────────────▶ │ GNOME Shell extension     │
│  (systemd --user)     │  StateChanged(json)  │ "notch" in the top bar    │
│                       │  TakeBreak, Focus..  └──────────────────────────┘
│  calendar · breaks    │ ◀──── wellbeing CLI
│  focus · quotes       │ ───▶ org.freedesktop.Notifications (with actions)
└──────────────────────┘ ───▶ org.gnome.Mutter.IdleMonitor, gsettings (DND)
```

- `cmd/wellbeing`: one binary, both the daemon (`wellbeing daemon`) and the CLI.
- `internal/calendar`: ICS fetching, recurrence expansion and offline cache.
- `internal/assistant`: the scheduling logic and the state published to the notch.
- `internal/bus`: the D-Bus API (`io.github._0xpica.Wellbeing`).
- `internal/desktop`: notifications, idle time and DND.
- `gnome-extension/`: the notch UI (GNOME 47–50).
- `app/`: the desktop app (GTK host + web UI).

## Install

Wellbeing needs GNOME 47 or newer, plus `gjs` and WebKitGTK 4.1 for the app window
(`sudo apt install gjs gir1.2-webkit2-4.1` on Ubuntu/Debian, `sudo dnf install gjs webkit2gtk4.1`
on Fedora, `sudo pacman -S gjs webkit2gtk-4.1` on Arch).

**One line, latest release, just for you (any distro, no root):**

```sh
curl -fsSL https://github.com/0xpica/wellbeing/releases/latest/download/get.sh | bash
```

**One line, system-wide .deb (Ubuntu / Debian):**

```sh
curl -fsSL https://github.com/0xpica/wellbeing/releases/latest/download/get.sh | bash -s -- --deb
```

The script picks your architecture (x86_64 or arm64), downloads the latest
[release](https://github.com/0xpica/wellbeing/releases/latest), checks it against `SHA256SUMS` and
installs it. Run the same command again to update; settings and data are kept. Add
`--version v0.1.0` to install a specific release.

**Manually:** download a `.deb` or `.tar.gz` from the
[releases page](https://github.com/0xpica/wellbeing/releases/latest), then:

```sh
sudo apt install ./wellbeing_*_amd64.deb
# or
tar xzf wellbeing-*-linux-amd64.tar.gz && cd wellbeing-*-linux-amd64 && ./install.sh
```

To remove a per-user install, run `./uninstall.sh` from the tarball (`--purge` also deletes
settings and data), or `sudo apt remove wellbeing` for the .deb.

**From source** (needs Go):

```sh
make install          # binary, systemd user service, desktop app, notch extension
```

On Wayland, log out and back in once so GNOME Shell discovers the new extension. Then:

```sh
gnome-extensions enable wellbeing@0xpica.github.io
```

## Add your calendars

Edit `~/.config/wellbeing/config.toml` (run `wellbeing config` to print the path) and add one block per calendar:

```toml
[[calendar]]
name  = "Work"
url   = "https://outlook.office365.com/owa/calendar/.../calendar.ics"
color = "#3584e4"

[[calendar]]
name  = "Personal"
url   = "https://calendar.google.com/calendar/ical/.../basic.ics"
color = "#2ec27e"
```

Where to find the ICS link:

- **Google**: Settings → *your calendar* → Integrate calendar → *Secret address in iCal format*
- **Outlook / Microsoft 365**: Settings → Calendar → Shared calendars → Publish a calendar → ICS link
- **iCloud**: Calendar → share → *Public Calendar* → copy link (`webcal://` is fine)

Then run `systemctl --user restart wellbeing`. The config file is created with mode 0600 because these URLs are secrets.

## Updating

```sh
make update      # from source; or: scripts/update.sh [--skip-tests]
```

From a release, run the install one-liner again (or the new tarball's `./install.sh`, or the new `.deb`).

This replaces only program files: the binary, the app, the extension, the unit and the launcher.
Your settings (`~/.config/wellbeing/config.toml`), tasks, notes and stats are backed up to
`~/.local/state/wellbeing/backups/` first and are never rewritten. The script checks afterwards
that your settings file is byte-for-byte unchanged, and restores it from the backup if not.

## CLI

```sh
wellbeing status        # agenda, break timer, stats, sync health
wellbeing break | skip | snooze
wellbeing focus 50 | unfocus
wellbeing quote | water | pause | resume | sync
make logs               # follow the daemon log
```

## Releasing

Set the version in `VERSION` (or tag `vX.Y.Z`) and run `make dist`. Pushing a `v*` tag to GitHub
runs `.github/workflows/release.yml`, which builds the same files and attaches them to a release.

## Development

```sh
make test
make build && ./bin/wellbeing daemon     # run in the foreground (stop the service first)
make dist                                # release tarballs + .deb in dist/
# reload the extension on Wayland: log out/in, or test in a nested shell:
dbus-run-session gnome-shell --devkit --wayland
```
