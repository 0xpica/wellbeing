#!/usr/bin/env bash
# Download and install the latest Wellbeing release.
#
#   curl -fsSL https://github.com/0xpica/wellbeing/releases/latest/download/get.sh | bash
#
# By default it installs just for you (no root). Options, after `bash -s --`:
#   --deb            install the .deb system-wide with apt (Ubuntu/Debian, uses sudo)
#   --version vX.Y.Z install that release instead of the latest

set -euo pipefail

REPO="0xpica/wellbeing"

die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

mode=tarball
tag=""
while (($#)); do
  case "$1" in
    --deb) mode=deb ;;
    --version) tag="${2:?--version needs a value}"; shift ;;
    -h|--help) sed -n '2,9p' "$0" 2>/dev/null || true; exit 0 ;;
    *) die "unknown option $1" ;;
  esac
  shift
done

[[ $EUID -ne 0 ]] || die "run this as your normal user, not root"
command -v curl >/dev/null || die "curl is required"

case "$(uname -m)" in
  x86_64|amd64) arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) die "unsupported architecture $(uname -m) (releases exist for x86_64 and arm64)" ;;
esac

# The latest release's tag, from the redirect (no API rate limit).
if [[ -z "$tag" ]]; then
  tag="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest")"
  tag="${tag##*/}"
  [[ "$tag" == v* ]] || die "could not find the latest release"
fi
version="${tag#v}"
base="https://github.com/$REPO/releases/download/$tag"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

if [[ $mode == deb ]]; then
  file="wellbeing_${version}_${arch}.deb"
else
  file="wellbeing-${version}-linux-${arch}.tar.gz"
fi

printf '\033[1m==> Downloading Wellbeing %s (%s)\033[0m\n' "$version" "$arch"
curl -fSL --progress-bar -o "$tmp/$file" "$base/$file"
curl -fsSL -o "$tmp/SHA256SUMS" "$base/SHA256SUMS"
(cd "$tmp" && grep " $file\$" SHA256SUMS | sha256sum -c --quiet -) || die "checksum mismatch for $file"
echo "    checksum OK"

if [[ $mode == deb ]]; then
  command -v apt >/dev/null || die "--deb needs apt (Ubuntu/Debian)"
  sudo apt install -y "$tmp/$file"
else
  tar -C "$tmp" -xzf "$tmp/$file"
  "$tmp/wellbeing-${version}-linux-${arch}/install.sh"
fi
