#!/usr/bin/env bash
# Update an existing Wellbeing install from this source tree.
#
# Tests and builds first, then hands over to scripts/install.sh, which backs up
# your settings and data, replaces only program files, restarts the service and
# verifies config.toml is byte-for-byte unchanged.
#
# Usage: scripts/update.sh [--skip-tests]

set -euo pipefail

cd "$(dirname "$0")/.."

die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

skip_tests=false
for arg in "$@"; do
  case "$arg" in
    --skip-tests) skip_tests=true ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) die "unknown option $arg" ;;
  esac
done

[[ -x "$HOME/.local/bin/wellbeing" ]] || die "Wellbeing is not installed yet. Run 'make install' first."
command -v go >/dev/null || die "Go is required to build the update."

if ! $skip_tests; then
  printf '\033[1m==> Running tests\033[0m\n'
  go vet ./... && go test ./... >/dev/null || die "tests failed; nothing was changed"
fi
make --no-print-directory build
exec scripts/install.sh
