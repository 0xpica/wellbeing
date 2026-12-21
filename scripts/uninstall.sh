#!/usr/bin/env bash
# Remove a per-user Wellbeing install. Settings and data are kept unless --purge:
#   ~/.config/wellbeing, ~/.local/share/wellbeing/*.json, ~/.local/state/wellbeing
#
# Usage: uninstall.sh [--purge]

set -euo pipefail

SHARE="${XDG_DATA_HOME:-$HOME/.local/share}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/wellbeing"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/wellbeing"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/wellbeing"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
APP_ID="io.github._0xpica.WellbeingApp"
EXT_UUID="wellbeing@0xpica.github.io"

purge=false
case "${1:-}" in
  --purge) purge=true ;;
  "") ;;
  -h|--help) sed -n '2,5p' "$0"; exit 0 ;;
  *) echo "unknown option $1" >&2; exit 1 ;;
esac

systemctl --user disable --now wellbeing.service 2>/dev/null || true
gnome-extensions disable "$EXT_UUID" 2>/dev/null || true
rm -f "$UNIT_DIR/wellbeing.service" "$HOME/.local/bin/wellbeing"
rm -rf "$SHARE/gnome-shell/extensions/$EXT_UUID" "$SHARE/wellbeing/app"
rm -f "$SHARE/applications/$APP_ID.desktop" "$SHARE/icons/hicolor/scalable/apps/$APP_ID.svg"
systemctl --user daemon-reload 2>/dev/null || true
update-desktop-database -q "$SHARE/applications" 2>/dev/null || true

if $purge; then
  rm -rf "$CONFIG_DIR" "$SHARE/wellbeing" "$STATE_DIR" "$CACHE_DIR"
  echo "Wellbeing and all its settings and data were removed."
else
  echo "Wellbeing was removed. Your settings and data are kept in:"
  echo "  $CONFIG_DIR, $SHARE/wellbeing, $STATE_DIR"
  echo "Run with --purge to delete them too."
fi
