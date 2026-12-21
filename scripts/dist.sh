#!/usr/bin/env bash
# Build release artifacts into dist/:
#   wellbeing-VERSION-linux-ARCH.tar.gz   per-user install, any distro (./install.sh)
#   wellbeing_VERSION_ARCH.deb            system-wide install for Debian/Ubuntu
#   get.sh                                one-line installer (curl ... | bash)
#   SHA256SUMS
#
# Usage: scripts/dist.sh [VERSION]   (default: git tag, else the VERSION file)
# Env:   ARCHS="amd64 arm64"   MAINTAINER="Name <email>"

set -euo pipefail

cd "$(dirname "$0")/.."

VERSION="${1:-$(git describe --tags --abbrev=0 2>/dev/null || cat VERSION)}"
VERSION="${VERSION#v}"
ARCHS="${ARCHS:-amd64 arm64}"
MAINTAINER="${MAINTAINER:-0xpica <noreply@github.com>}"
APP_ID="io.github._0xpica.WellbeingApp"
EXT_UUID="wellbeing@0xpica.github.io"
DIST="dist"

step() { printf '\033[1m==> %s\033[0m\n' "$*"; }

rm -rf "$DIST"
mkdir -p "$DIST"

for arch in $ARCHS; do
  step "Building $VERSION for linux/$arch"
  bin="$DIST/build/$arch/wellbeing"
  CGO_ENABLED=0 GOOS=linux GOARCH="$arch" \
    go build -trimpath -ldflags "-s -w -X main.version=$VERSION" -o "$bin" ./cmd/wellbeing

  # Tarball: the source layout install.sh expects, with a prebuilt binary.
  name="wellbeing-$VERSION-linux-$arch"
  t="$DIST/build/$name"
  mkdir -p "$t/bin" "$t/gnome-extension" "$t/app"
  cp "$bin" "$t/bin/"
  cp -r app/wellbeing-app.js app/ui "$t/app/"
  cp -r "gnome-extension/$EXT_UUID" "$t/gnome-extension/"
  cp -r packaging "$t/"
  cp scripts/install.sh scripts/uninstall.sh README.md "$t/"
  [[ -f LICENSE ]] && cp LICENSE "$t/"
  tar -C "$DIST/build" --owner=0 --group=0 -czf "$DIST/$name.tar.gz" "$name"
  echo "    $DIST/$name.tar.gz"

  # .deb: system-wide paths; each user's session starts the service.
  if command -v dpkg-deb >/dev/null; then
    d="$DIST/build/deb-$arch"
    install -Dm755 "$bin" "$d/usr/bin/wellbeing"
    install -d "$d/usr/share/wellbeing/app"
    cp -r app/wellbeing-app.js app/ui "$d/usr/share/wellbeing/app/"
    install -d "$d/usr/share/gnome-shell/extensions/$EXT_UUID"
    cp "gnome-extension/$EXT_UUID/"* "$d/usr/share/gnome-shell/extensions/$EXT_UUID/"
    install -Dm644 "packaging/$APP_ID.svg" "$d/usr/share/icons/hicolor/scalable/apps/$APP_ID.svg"
    install -d "$d/usr/share/applications" "$d/usr/lib/systemd/user"
    sed 's|@APPDIR@|/usr/share/wellbeing/app|' "packaging/$APP_ID.desktop" > "$d/usr/share/applications/$APP_ID.desktop"
    sed 's|%h/.local/bin/wellbeing|/usr/bin/wellbeing|' packaging/wellbeing.service > "$d/usr/lib/systemd/user/wellbeing.service"
    install -Dm644 README.md "$d/usr/share/doc/wellbeing/README.md"
    find "$d" -type d -exec chmod 755 {} +
    find "$d/usr" -type f ! -path "$d/usr/bin/*" -exec chmod 644 {} +

    install -d "$d/DEBIAN"
    cat > "$d/DEBIAN/control" <<CTRL
Package: wellbeing
Version: $VERSION
Architecture: $arch
Maintainer: $MAINTAINER
Installed-Size: $(du -sk "$d/usr" | cut -f1)
Depends: gjs, gir1.2-gtk-3.0, gir1.2-webkit2-4.1, systemd
Recommends: gnome-shell (>= 47)
Section: gnome
Priority: optional
Homepage: https://github.com/0xpica/wellbeing
Description: Calendar, breaks and focus sessions in the GNOME top bar
 A personal assistant that lives in the GNOME top bar as a notch: next
 meeting with one-click Join, break reminders, focus sessions with Do Not
 Disturb, tasks, notes and quotes, plus a desktop app for everything else.
CTRL
    cat > "$d/DEBIAN/postinst" <<'SH'
#!/bin/sh
set -e
if [ "$1" = configure ]; then
  systemctl --global enable wellbeing.service >/dev/null 2>&1 || true
  if [ -z "$2" ]; then
    echo "Wellbeing installed. Log out and back in, then enable the top bar notch with:"
    echo "  gnome-extensions enable wellbeing@0xpica.github.io"
  else
    echo "Wellbeing updated. Run 'systemctl --user restart wellbeing' or log in again to use it."
  fi
fi
SH
    cat > "$d/DEBIAN/prerm" <<'SH'
#!/bin/sh
set -e
if [ "$1" = remove ]; then
  systemctl --global disable wellbeing.service >/dev/null 2>&1 || true
fi
SH
    chmod 755 "$d/DEBIAN/postinst" "$d/DEBIAN/prerm"
    dpkg-deb --root-owner-group -Zxz --build "$d" "$DIST/wellbeing_${VERSION}_$arch.deb" >/dev/null
    echo "    $DIST/wellbeing_${VERSION}_$arch.deb"
  else
    echo "    (dpkg-deb not found, skipping .deb)"
  fi
done

rm -rf "$DIST/build"
install -m755 scripts/get.sh "$DIST/get.sh"
(cd "$DIST" && sha256sum -- * > SHA256SUMS)
step "Done"
ls -lh "$DIST"
