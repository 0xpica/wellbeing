#!/usr/bin/env bash
# Install or update Wellbeing for the current user. No root and no Go needed.
#
# Run it from an extracted release tarball (./install.sh) or from a source
# checkout after `make build` (scripts/install.sh). It installs:
#   ~/.local/bin/wellbeing                          the service and CLI
#   ~/.config/systemd/user/wellbeing.service        starts it with your session
#   ~/.local/share/wellbeing/app/                   the desktop app
#   ~/.local/share/applications, icons              the launcher
#   ~/.local/share/gnome-shell/extensions/...       the top bar notch
#
# Your settings and data are never written, only backed up first:
#   ~/.config/wellbeing/config.toml, ~/.local/share/wellbeing/{tasks,notes}.json,
#   ~/.local/state/wellbeing/history.json
#
# Usage: install.sh [--no-start]

set -euo pipefail

# The tarball has install.sh at its root; the source tree has it in scripts/.
here="$(cd "$(dirname "$0")" && pwd)"
if [[ -d "$here/packaging" ]]; then ROOT="$here"; else ROOT="$(dirname "$here")"; fi
cd "$ROOT"

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/wellbeing"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/wellbeing"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/wellbeing"
SHARE="${XDG_DATA_HOME:-$HOME/.local/share}"
BIN_DIR="$HOME/.local/bin"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
APP_ID="io.github._0xpica.WellbeingApp"
EXT_UUID="wellbeing@0xpica.github.io"
EXT_DIR="$SHARE/gnome-shell/extensions/$EXT_UUID"
BACKUP="$STATE_DIR/backups/$(date +%Y%m%d-%H%M%S)"
CONFIG_FILE="$CONFIG_DIR/config.toml"

step() { printf '\033[1m==> %s\033[0m\n' "$*"; }
ok()   { printf '    %s\n' "$*"; }
warn() { printf '    \033[33mwarning:\033[0m %s\n' "$*"; }
die()  { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

start=true
for arg in "$@"; do
  case "$arg" in
    --no-start) start=false ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    *) die "unknown option $arg" ;;
  esac
done

[[ $EUID -ne 0 ]] || die "run this as your normal user, not root (it installs into your home directory)"
[[ -x bin/wellbeing ]] || die "bin/wellbeing not found in $ROOT (from source, run 'make build' first)"
bin/wellbeing version >/dev/null 2>&1 || die "bin/wellbeing does not run on this machine (wrong architecture?)"

fresh=true
[[ -x "$BIN_DIR/wellbeing" ]] && fresh=false

# 1. Check what the desktop pieces need. Missing pieces are reported, not fatal:
#    the service and the notch work without the app window.
step "Checking requirements"
command -v systemctl >/dev/null || die "systemd is required"
if command -v gnome-shell >/dev/null; then
  ok "GNOME Shell $(gnome-shell --version 2>/dev/null | awk '{print $NF}')"
else
  warn "GNOME Shell not found: the top bar notch needs GNOME 47 or newer"
fi
if command -v gjs >/dev/null && gjs -c "imports.gi.versions.Gtk='3.0'; imports.gi.versions.WebKit2='4.1'; imports.gi.Gtk; imports.gi.WebKit2" 2>/dev/null; then
  ok "gjs, GTK 3 and WebKitGTK 4.1"
else
  warn "the app window needs gjs and WebKitGTK 4.1. Install them with:"
  warn "  Ubuntu/Debian: sudo apt install gjs gir1.2-webkit2-4.1"
  warn "  Fedora:        sudo dnf install gjs webkit2gtk4.1"
  warn "  Arch:          sudo pacman -S gjs webkit2gtk-4.1"
fi
if [[ -f /usr/bin/wellbeing ]]; then
  warn "the system package is also installed; this per-user copy takes precedence for you"
fi

# 2. Back up settings and data.
user_files=()
for f in "$CONFIG_FILE" "$DATA_DIR/tasks.json" "$DATA_DIR/notes.json" "$STATE_DIR/history.json"; do
  [[ -f "$f" ]] && user_files+=("$f")
done
backed_up=false
if ((${#user_files[@]})); then
  step "Backing up your settings and data"
  mkdir -p "$BACKUP"
  for f in "${user_files[@]}"; do
    cp -p "$f" "$BACKUP/"
    ok "$(basename "$f")"
  done
  chmod 700 "$BACKUP"
  backed_up=true
  ok "saved to $BACKUP"
  # Keep the 10 most recent backups.
  ls -1dt "$STATE_DIR"/backups/*/ 2>/dev/null | tail -n +11 | xargs -r rm -rf
fi

config_sum=""
[[ -f "$CONFIG_FILE" ]] && config_sum=$(sha256sum "$CONFIG_FILE" | cut -d' ' -f1)

# 3. Install program files. Each is staged next to its target, then moved into place.
step "Installing $(bin/wellbeing version)"
mkdir -p "$BIN_DIR"
install -m755 bin/wellbeing "$BIN_DIR/.wellbeing.new"
mv -f "$BIN_DIR/.wellbeing.new" "$BIN_DIR/wellbeing"
ok "service and CLI: $BIN_DIR/wellbeing"

rm -rf "$DATA_DIR/app.new"
mkdir -p "$DATA_DIR/app.new"
cp -r app/wellbeing-app.js app/ui "$DATA_DIR/app.new/"
rm -rf "$DATA_DIR/app"
mv "$DATA_DIR/app.new" "$DATA_DIR/app"
ok "desktop app"

mkdir -p "$SHARE/applications" "$SHARE/icons/hicolor/scalable/apps"
sed "s|@APPDIR@|$DATA_DIR/app|" "packaging/$APP_ID.desktop" > "$SHARE/applications/$APP_ID.desktop"
install -m644 "packaging/$APP_ID.svg" "$SHARE/icons/hicolor/scalable/apps/$APP_ID.svg"
gtk-update-icon-cache -q -t "$SHARE/icons/hicolor" 2>/dev/null || true
update-desktop-database -q "$SHARE/applications" 2>/dev/null || true
ok "launcher and icon"

mkdir -p "$EXT_DIR"
cp "gnome-extension/$EXT_UUID/"* "$EXT_DIR/"
ok "top bar extension"

unit_changed=false
if ! cmp -s packaging/wellbeing.service "$UNIT_DIR/wellbeing.service"; then
  install -Dm644 packaging/wellbeing.service "$UNIT_DIR/wellbeing.service"
  unit_changed=true
  ok "systemd unit"
fi

# 4. Start the service and wait for it to come up.
if $start; then
  step "Starting the service"
  $unit_changed && systemctl --user daemon-reload
  systemctl --user enable --quiet wellbeing.service
  systemctl --user restart wellbeing.service
  for _ in $(seq 1 20); do
    busctl --user status io.github._0xpica.Wellbeing >/dev/null 2>&1 && break
    sleep 0.25
  done
  if systemctl --user is-active --quiet wellbeing.service; then
    ok "running"
  else
    journalctl --user -u wellbeing -n 20 --no-pager >&2 || true
    $backed_up || die "the service did not start"
    die "the service did not start; your files are backed up in $BACKUP"
  fi
fi

# 5. Verify settings were left exactly as they were.
if [[ -n "$config_sum" ]]; then
  step "Checking your settings"
  now_sum=$(sha256sum "$CONFIG_FILE" | cut -d' ' -f1)
  if [[ "$now_sum" == "$config_sum" ]]; then
    ok "config.toml unchanged"
  else
    cp -p "$BACKUP/config.toml" "$CONFIG_FILE"
    $start && systemctl --user restart wellbeing.service
    ok "config.toml had changed and was restored from the backup"
  fi
fi

echo
if $fresh; then
  printf '\033[1mWellbeing installed.\033[0m\n'
  echo "  - Open Wellbeing from the app grid and choose Schedule > Connect calendar."
  echo "  - To show the notch in the top bar, log out and back in once, then run:"
  echo "      gnome-extensions enable $EXT_UUID"
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *) echo "  - Add $BIN_DIR to your PATH to use the 'wellbeing' command." ;;
  esac
else
  printf '\033[1mWellbeing updated.\033[0m\n'
  if pgrep -f "wellbeing-app.js" >/dev/null; then
    echo "  - The Wellbeing window is open: close and reopen it to load the new version."
  fi
  if gnome-extensions info "$EXT_UUID" >/dev/null 2>&1; then
    echo "  - The top bar notch updates the next time you log in (GNOME can't reload extensions live on Wayland)."
  fi
  $backed_up && echo "  - Backup: $BACKUP"
fi
