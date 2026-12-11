# Operations runbook

This is the minimum production checklist for running the API, publishing worker, web app, PostgreSQL, MCP server, and media storage.

## Required configuration

Set a unique long `AUTH_SECRET`, a managed `DATABASE_URL`, `APP_ORIGIN`, and `API_PUBLIC_ORIGIN`. For production media, configure S3-compatible storage (`MEDIA_S3_BUCKET`, region, access key, secret, and optional endpoint) instead of storing large objects in PostgreSQL. Configure transactional email, Stripe, Turnstile, and only the provider OAuth applications that have passed review.

Never commit `.env`, provider secrets, Stripe secrets, API keys, OAuth tokens, or MCP bearer tokens. API keys must be passed in the `Authorization` header, never in URLs.

## Deployment order

1. Build the image with `docker build -t sajilo-studio .`.
2. Start PostgreSQL and wait for its health check.
3. Start the API; it applies numbered migrations before accepting requests.
4. Verify `/healthz`, `/readyz`, and `/metrics`.
5. Start exactly one or more publishing workers against the same database.
6. Start the web preview/static host and the MCP server with a public HTTPS origin.
7. Run `npm run smoke` with `SMOKE_API_ORIGIN`, `SMOKE_MCP_ORIGIN`, and optionally `SMOKE_API_KEY`.

## Backups and recovery

Use managed PostgreSQL point-in-time recovery where available. At minimum, take a daily encrypted logical backup and test restoration monthly:

```powershell
pg_dump --format=custom --file=post-bridge-$(Get-Date -Format yyyyMMdd).dump $env:DATABASE_URL
pg_restore --list post-bridge-YYYYMMDD.dump
```

S3 media must have versioning or an equivalent retention policy. Do not delete the database backup and media object versions in the same operation. Account-deletion maintenance is intentionally separate from backup retention and legal holds.

## Incident checks

- Queue lag or repeated provider failures: inspect worker JSON events, then reconnect the affected social account before retrying only failed destinations.
- API errors or elevated latency: inspect `/metrics`, database health, and provider quota dashboards.
- OAuth compromise: revoke the affected API key and MCP token, rotate provider credentials, and invalidate sessions as required.
- Media failures: check object-storage permissions, signed URL expiry, MIME signatures, and ffprobe/ffmpeg availability.
