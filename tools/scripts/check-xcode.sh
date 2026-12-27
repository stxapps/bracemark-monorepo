#!/usr/bin/env bash
#
# Is the selected Xcode new enough to build the iOS and macOS apps? Whichever Xcode
# `xcode-select` (or DEVELOPER_DIR) points at is the one that builds, and an older
# one builds without a word: the app just comes out linked against the older SDK.
# docs/dependency-upgrades.md, _Xcode 27 and macOS 27_.
#
#   check-xcode.sh           stops. ios-bundle.sh and `macos-app.sh bundle`,
#                            because those archives ship.
#   check-xcode.sh --warn    says so and carries on. The `expo run:ios` scripts and
#                            `macos-app.sh staging`.

set -euo pipefail

MIN_MAJOR=27

MODE="${1:-}"
[[ -z "$MODE" || "$MODE" == --warn ]] || { echo "usage: check-xcode.sh [--warn]" >&2; exit 2; }

FOUND="$(xcodebuild -version 2>/dev/null | sed -n 's/^Xcode //p')" || FOUND=""
MAJOR="${FOUND%%.*}"
if [[ "$MAJOR" =~ ^[0-9]+$ ]] && ((MAJOR >= MIN_MAJOR)); then
  exit 0
fi

SELECTED="${DEVELOPER_DIR:-$(xcode-select -p 2>/dev/null || echo 'nothing')}"
if [[ "$MODE" == --warn ]]; then
  printf '\033[33mwarning:\033[0m ' >&2
else
  printf '\033[31merror:\033[0m ' >&2
fi
cat >&2 <<MSG
Bracemark's Apple apps are built with Xcode $MIN_MAJOR or later; the selected one is ${FOUND:-not a usable Xcode} ($SELECTED).
  Select it for this Mac:  sudo xcode-select -s /Applications/Xcode-27.app/Contents/Developer
MSG
[[ -z "${DEVELOPER_DIR:-}" ]] || echo "  DEVELOPER_DIR is set in this shell and outranks xcode-select: unset it too." >&2

[[ "$MODE" == --warn ]] || exit 1
