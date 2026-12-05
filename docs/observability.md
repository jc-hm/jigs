# Observability

Where to look when something breaks, and how to query it. Secrets never live in this file.

## Sources

| Source | What it has | Access |
|---|---|---|
| CloudWatch Logs | Structured JSON, one line per event (`api/src/lib/log.ts`). Groups: `/aws/lambda/jigs-api-prod` (eu-central-1), `/aws/lambda/jigs-api-staging` (us-west-2) | `aws logs filter-log-events ...` |
| CloudWatch Alarms | Bedrock stream failure / throttling / exhausted retries, router unrecovered (`cdk/lib/jigs-stack.ts`); CloudFront 5xx (`monitoring-stack.ts`, us-east-1). Metrics namespace `Jigs/{stage}` | `aws cloudwatch describe-alarms --state-value ALARM` |
| Sentry | Unhandled server errors + client-side catch blocks. EU region (`de.sentry.io`) | `scripts/sentry-api.sh` |

The browser reports API 4xx/5xx it sees (grouped by status + path via `beforeSend` in `web/src/lib/sentry.ts`, tags `http_status`/`api_path`); the server only reports unhandled errors. Check CloudWatch for server-side 4xx.

## Sentry token

- Lives only in the gitignored `.env.local` as `SENTRY_AUTH_TOKEN=` (read-only scopes: `event:read`, `project:read`, `org:read`).
- Use `scripts/sentry-api.sh /organizations/` — it passes the token to curl via stdin so it never appears in args or output.
- Issues: `/organizations/chasing-la-vida/issues/?statsPeriod=14d` (org slug `chasing-la-vida`, project `jigs-templates`). Events for one issue use the *numeric* id from that list: `/organizations/chasing-la-vida/issues/<id>/events/?full=true` (short ids like JIGS-TEMPLATES-2 404). Events come back 10 at a time.
- `.claude/settings.json` denies agent reads of `.env*`. Never print, paste or echo the token.

## CloudFront access logs

Standard logs go to the `CloudFrontLogBucket` S3 bucket (prefix `cloudfront/`, 30-day expiry). Use them when the browser sees a 5xx the Lambda never logged: `x-edge-result-type` / `sc-status` show whether the edge generated it. Contains client IPs and URLs — don't copy into tickets.

## Useful log events

`bedrock.call`, `bedrock.stream`, `bedrock.retry`, `bedrock.stream.iter_failed`, `request.unhandled_error`, `fill.unservable_intent` (router chose REFINE/UPDATE_TMPL with nothing to act on; user got a CLARIFY), `router.invalid_template` (router named a file not in the user's list; `recovered` says whether the one corrective retry fixed it).
Request lines look like `--> POST /api/v1/fill 404 1s`. Bots probing `/api/.env` etc. produce lots of harmless 401s — filter them out.

## Known gaps

- `bedrock.call` logs `inputPreview`/`outputPreview` (user dictation) — see GDPR item in `BACKLOG.md`.
- `lsRecursive` lists the user's templates per request; router quality depends on the exact filenames in that list.

- CloudFront `errorResponses` rewrites 404 → `/index.html` (200) for the **whole** distribution, including `/api/*`: an API 404 reaches the browser as HTML with status 200. See BACKLOG.
- Unexplained browser 503s on 5 Dec (Lambda 200, no CloudFront 5xx metric, all on cold starts) — check CloudFront logs once enabled.
