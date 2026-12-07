#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

version="$(node -p 'require("./packages/pi/package.json").version')"
if [[ ! "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo 'Release tags must use a stable version.' >&2
  exit 1
fi
if [[ "${GITHUB_EVENT_NAME:-}" != push || "${GITHUB_REF_TYPE:-}" != tag || "${GITHUB_REF:-}" != "refs/tags/v$version" || "${GITHUB_REF_PROTECTED:-}" != true ]] ||
   ! node -e 'const e = require(process.env.GITHUB_EVENT_PATH); if (!e.created || e.deleted || e.forced || e.ref !== process.env.GITHUB_REF) process.exit(1)'; then
  echo "Expected a protected creation push for v$version." >&2
  exit 1
fi
node scripts/release.ts guard "$version"
commit="$(git rev-parse "refs/tags/v$version^{commit}")"
if [[ "$commit" != "$(git rev-parse HEAD)" || "$commit" != "$(git rev-parse --verify "${GITHUB_SHA:?}^{commit}")" ]] || ! git merge-base --is-ancestor "$commit" refs/remotes/origin/main; then
  echo 'Only release the tagged commit from main.' >&2
  exit 1
fi
cargo_version="$(cargo metadata --locked --no-deps --format-version 1 | node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const { packages } = JSON.parse(readFileSync(0, "utf8"));
  process.stdout.write(packages.find(pkg => pkg.name === "agent-pr-alerts").version);
')"
if [[ "$cargo_version" != "$version" ]]; then
  echo "Release v$version does not match the CLI version ($cargo_version)." >&2
  exit 1
fi
node scripts/release.ts notes
