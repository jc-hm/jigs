# Monitoring follow-up: validate the 5 Dec observability/router changes

**TEMPORARY** — do this on or after **2026-12-07**, record findings at the bottom, move anything unresolved to `docs/BACKLOG.md`, then delete this file.

Shipped in commit `9a345a4`, deployed to staging then prod on 2026-12-05 at about 19:44 UTC (11:44 PST). Prod commit is in SSM `/jigs/prod/deploy-commit` (eu-central-1). Background on tooling: `docs/observability.md`.

Use `SINCE=1796499840000` (ms epoch for 2026-12-05T19:44:00Z) as the start time for log queries.

## What changed (and what to expect)

| Change | Expected effect |
|---|---|
| Router retries once when it names a template not in the user's list; `maxTokens` 100 → 512 | No more `Matched template not found` 404s; few `router.invalid_template` events, nearly all `recovered: true` |
| Router clarifying questions / REFINE with no session / UPDATE_TMPL return CLARIFY | No more 400 `Could not match a template`, 400 `No active session to refine`, 501 `Intent UPDATE_TMPL not yet implemented`; `fill.unservable_intent` warnings instead |
| Browser `ApiError` fingerprint by status + path | Sentry issues split per status/path; tags `http_status`, `api_path` |
| CloudFront standard logs → S3 (30-day expiry) | Edge-level view of 5xx the Lambda never saw |
| New alarm `jigs-{stage}-router-unrecovered` (≥3 unrecovered in 1 h) | Stays OK |

## Baseline before the change (prod, 28 Nov – 5 Dec)

- `POST /api/v1/fill`: 461 × 200, 8 × 404 (`Matched template not found`), 3 × 400. All failures from one user.
- 24 router calls ended with `stopReason: max_tokens` (limit was 100).
- Lambda p50 213 ms, p95 4.6 s; no Lambda errors, throttles or CloudFront 5xx in CloudWatch.
- Sentry (`jigs-templates`): 3 issues. `JIGS-TEMPLATES-2` mixed 400/501/503/504 under one title; `-6` a 503 on `GET /templates/ls`; `-5` Bedrock outage 13 Nov.
- Unexplained: browser 503s on 5 Dec (09:44 and 15:55 UTC) while Lambda logged 200s; all three on cold starts.

## Checks

### 1. Deploy is what we think it is
```bash
aws ssm get-parameter --name /jigs/prod/deploy-commit --region eu-central-1 --query Parameter.Value --output text   # expect 9a345a4...
aws cloudwatch describe-alarms --region eu-central-1 --alarm-names jigs-prod-router-unrecovered --query 'MetricAlarms[].[AlarmName,StateValue]' --output text
aws cloudwatch describe-alarms --region eu-central-1 --state-value ALARM --query 'MetricAlarms[].AlarmName' --output text   # expect empty
```

### 2. Router: did the invalid-template retry fire, and did it recover?
```bash
SINCE=1796499840000
aws logs filter-log-events --region eu-central-1 --log-group-name /aws/lambda/jigs-api-prod --start-time $SINCE \
  --filter-pattern '{ $.msg = "router.invalid_template" }' --query 'events[].message' --output text | cut -c1-400
aws cloudwatch get-metric-statistics --region eu-central-1 --namespace Jigs/prod --metric-name RouterInvalidTemplate \
  --start-time 2026-12-05T19:44:00Z --end-time $(date -u +%FT%TZ) --period 86400 --statistics Sum
```
- Expect: some events, `recovered: true`. Look at `rejected` vs `retryTemplateId` — is the retry picking the right file?
- If `recovered: false` shows up: read the dictation context in `bedrock.call` logs for that `requestId`, and decide whether the router prompt / file naming needs work.
- If zero events and users haven't hit the case, note that — absence isn't proof. The reporting user's pattern was ECO + shoulder dictations.

### 3. fill errors gone, new clarify path behaving
```bash
aws logs filter-log-events --region eu-central-1 --log-group-name /aws/lambda/jigs-api-prod --start-time $SINCE \
  --filter-pattern '"POST /api/v1/fill"' --query 'events[].message' --output text \
  | grep -E '\[3[0-9]m(400|404|501|5[0-9][0-9])' 
aws logs filter-log-events --region eu-central-1 --log-group-name /aws/lambda/jigs-api-prod --start-time $SINCE \
  --filter-pattern '{ $.msg = "fill.unservable_intent" }' --query 'events[].message' --output text | cut -c1-300
```
- Expect: no 404 `Matched template not found`; the only 400s should be "No templates found" (user has none) — none expected in prod.
- `fill.unservable_intent` events: check `reason` (`no_session`, `session_template_missing`, `not_implemented`). Frequent `no_session` means the router prompt over-picks REFINE — consider passing session state more explicitly.
- Open question: the CLARIFY fallback text is English-only; users write Spanish. Decide whether to localize.

### 4. router max_tokens truncation
```bash
aws logs filter-log-events --region eu-central-1 --log-group-name /aws/lambda/jigs-api-prod --start-time $SINCE \
  --filter-pattern '{ $.action = "router" && $.stopReason = "max_tokens" }' --query 'length(events)'
```
Expect 0 (was 24 per week).

### 5. Sentry: grouping and new issues
```bash
scripts/sentry-api.sh "/organizations/chasing-la-vida/issues/?statsPeriod=7d&limit=50&sort=date" \
  | python3 -I -c 'import json,sys; [print(i["lastSeen"][:16],i["count"],i["shortId"],i["title"][:80]) for i in json.load(sys.stdin)]'
```
- Expect new issues split by status/path (fingerprint `api-error|<status>|<path>`); new events carry tags `http_status`, `api_path`. Old `JIGS-TEMPLATES-2` stops receiving new mixed events.
- Fetch events by **numeric** issue id (see `docs/observability.md`).
- Any new 5xx issue: compare timestamp with Lambda logs (check 6).

### 6. The unexplained browser 503s (5 Dec)
CloudFront logs take up to a few hours to appear and are written as gzipped TSV.
```bash
BUCKET=$(aws cloudfront get-distribution-config --id ETPRLZ1VT6U6L --query 'DistributionConfig.Logging.Bucket' --output text | sed 's/\.s3.*//')
aws s3 ls s3://$BUCKET/cloudfront/ | tail -3        # confirm logs are arriving
mkdir -p "$TMPDIR/cf-logs" && aws s3 sync s3://$BUCKET/cloudfront/ "$TMPDIR/cf-logs" --region eu-central-1
# sc-status=$9, x-edge-result-type=$14, x-edge-detailed-result-type=$29, time-taken=$19
gzip -dc "$TMPDIR"/cf-logs/*.gz | grep -v '^#' | awk -F'\t' '$9>=500 {print $1,$2,$6,$8,$9,$14,$29,$19}'
```
- If edge 5xx exist: `x-edge-detailed-result-type` says whether it was `OriginConnectError`, `OriginCommError`, etc. → origin-side (cold start / Function URL). Correlate with Sentry events tagged `http_status:503`.
- If browser 503s recur but CloudFront logs show 200: the 503 is arriving from outside our stack (client network / proxy). Check `User-Agent` and client IP in the logs; consider asking the user about network/VPN.
- CloudFront logs contain client IPs — do not paste them into tickets or commits.

### 7. CloudFront rewriting API 404s to index.html (BACKLOG)
This is the likely reason the 8 prod 404s never reached Sentry and the user saw "nothing happens". With the router fix the common trigger is gone, but other API 404s (missing template on `cat`) still hit it.
- Verify empirically with an authenticated request to a known-missing path, e.g. `GET /api/v1/templates/cat?path=does-not-exist` → expect 404 JSON; if you get 200 + HTML, the rewrite is confirmed.
- Then decide: remove `errorResponses` in `cdk/lib/jigs-stack.ts` (app uses hash routing) or scope the SPA fallback to non-`/api` paths. Deploy staging first and check that `https://staging.rellena.me/` and deep links still load.

## Wrap-up
- [ ] Alarms quiet; deploy commit verified
- [ ] Router retry observed (or explicitly "not yet triggered")
- [ ] No `/fill` 400/404/501 regressions
- [ ] Sentry grouping looks right
- [ ] 503 question answered or escalated
- [ ] CloudFront 404 rewrite decided
- [ ] Threshold for `jigs-prod-router-unrecovered` still sensible (3/hour)
- [ ] Unresolved items copied to `docs/BACKLOG.md`; **this file deleted**

## Findings (fill in)

