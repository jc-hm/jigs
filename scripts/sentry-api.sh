#!/usr/bin/env bash
# Read-only Sentry API helper. Token comes from the gitignored .env.local
# (SENTRY_AUTH_TOKEN=...) and is passed to curl via stdin config so it never
# appears in process args or output. Usage:
#   scripts/sentry-api.sh /organizations/
#   scripts/sentry-api.sh "/projects/<org>/<project>/issues/?statsPeriod=7d&query=is:unresolved"
# EU region (DSN host ingest.de.sentry.io) -> https://de.sentry.io/api/0
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
token="$(sed -n 's/^SENTRY_AUTH_TOKEN=//p' "$root/.env.local" 2>/dev/null | tail -1)"
[ -n "$token" ] || { echo "SENTRY_AUTH_TOKEN is empty in .env.local" >&2; exit 1; }
path="${1:?usage: sentry-api.sh /api/path}"
printf 'header = "Authorization: Bearer %s"\n' "$token" |
  curl -sS --fail-with-body -K - "${SENTRY_BASE_URL:-https://de.sentry.io/api/0}${path}"
