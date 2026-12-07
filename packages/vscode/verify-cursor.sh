#!/bin/sh
# Verify the shared VSIX without installing into the user's Cursor profile.
set -eu

if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
  echo "Usage: sh verify-cursor.sh path/to/agent-pr-alerts.vsix" >&2
  exit 2
fi
vsix="$(cd "$(dirname "$1")" && pwd -P)/$(basename "$1")"
cursor_bin=${CURSOR_BIN:-cursor}
profile=$(mktemp -d "${TMPDIR:-/tmp}/pr-alerts-cursor.XXXXXXXX")
trap 'rm -rf "$profile"' EXIT
mkdir -p "$profile/data" "$profile/extensions"

"$cursor_bin" --version
"$cursor_bin" --user-data-dir "$profile/data" --extensions-dir "$profile/extensions" --install-extension "$vsix"
"$cursor_bin" --user-data-dir "$profile/data" --extensions-dir "$profile/extensions" --list-extensions --show-versions |
  grep -E '^rwjblue\.agent-pr-alerts@[[:digit:]]'
