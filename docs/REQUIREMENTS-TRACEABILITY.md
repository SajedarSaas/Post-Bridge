# Requirements traceability

This project follows the supplied requirements specification in phases. The specification is treated as product requirements, while its notes marked unknown or inferred remain assumptions until verified.

## Implemented in the foundation

- Ten-platform provider model
- Per-platform caption and media validation
- Per-destination publishing status and partial-failure model
- Platform configuration overrides
- API and publishing rate-limit constants
- OAuth/provider adapter contract
- Core post service with validation and isolated destination publishing
- In-memory repository and fake provider for development
- PostgreSQL baseline schema for users, workspaces, subscriptions, accounts, media, posts, jobs, API keys, connect-links, and analytics
- Auth/session and tenant-access contracts
- Signed-upload validation boundary with the 500 MB limit
- Local development session flow and bearer-token API boundary
- Expiring email one-time-code sign-in with one-use verification and attempt limits
- Frontend authentication gate with email-code sign-in and explicit local demo access
- Signed upload URL and upload completion endpoints
- PostgreSQL-backed repository selected through `DATABASE_URL`
- Durable publishing-job contract with idempotency keys, due-job claiming, completion, failure, and retry states
- Workspace-scoped post listing with status/date filters for calendar and list views
- PostgreSQL worker entrypoint that claims and processes due jobs every 10 seconds
- Free, Marketer, and Operator plan definitions with account-cap checks
- Billing status and Stripe Checkout boundary
- Workspace-member roles, Operator-plan team gating, invite limits, and removal API
- Hashed/revocable API keys with scopes and a 10 requests/second guard
- Versioned `/v1` developer routes for models, posts, social accounts, and analytics
- Per-account post creation limits (100 per 5 minutes, 400 per hour)
- Dashboard duplicate-platform guardrail with explicit API multi-account exception
- Workspace-scoped account groups with composer group selection and API lifecycle routes
- Composer controls for per-platform caption, media type, title/privacy, CTA, link, comment, and post-type overrides
- Composer scheduling with local-time input, draft saving, and queued publishing payloads
- External connect-link redemption with provider OAuth handoff, expiry, workspace routing, and single-use marking
- Public marketing homepage with platform coverage, feature explanation, pricing, FAQ, workspace CTA, sitemap, robots.txt, and llms.txt
- Official YouTube OAuth adapter with channel lookup, refresh-token support, metadata upload, and connected-account UI entry
- Official TikTok Login Kit and Content Posting API adapter with token refresh, creator lookup, video Direct Post, and connected-account UI entry
- PostgreSQL-backed analytics repository selected automatically when `DATABASE_URL` is configured
- Signed Stripe webhook verification with subscription activation, trial, cancellation, and payment-failure state updates
- Team dashboard with Operator-gated member listing, invitations, roles, and removal controls
- Authenticated post get/edit/delete, scheduled cancellation, and failed-destination retry controls in API and post list UI
- PostgreSQL-backed hashed API-key storage with persistent scopes, revocation, and last-used timestamps
- Expiring provider-bound OAuth state records with callback validation and replay protection
- API `Idempotency-Key` support with request fingerprints, replay responses, and persistent PostgreSQL records
- HMAC-signed, expiring media upload URLs with workspace ownership and exact-size validation
- Worker retry handling that converts recorded destination failures into bounded exponential backoff jobs
- Scheduled post edits resynchronize queue jobs, while service-level cancellation marks destinations and queued/running jobs non-publishable
- Shared provider registry exposes all ten platforms in development while production only enables explicitly configured official adapters
- Email-code sessions receive deterministic, user-specific workspace IDs and cannot inherit the demo workspace
- Development workspace seeds one demo connection for each of the ten supported platforms so the full cross-post loop is exercisable locally
- Developer post listing supports bounded `limit`/`offset` pagination with next-page metadata in both storage backends
- Analytics sync throttling is keyed by connected account and analytics records retain the social-account scope
- Subscription defaults now remain Free, with a five-destination free quota and paid/trial entitlement checks on every publishing entrypoint
- Google OpenID Connect authorization-code sign-in with expiring single-use state and server-side profile exchange
- Browser Google callbacks redirect to the workspace via a URL fragment and immediately remove the token from browser history
- MCP tool schemas expose actionable inputs, and `get_analytics_daily` returns provider/day aggregates rather than raw records
- Authenticated account deletion requests are persisted with a 30-day purge deadline and cancellable pending state
- PostgreSQL startup and hourly maintenance now purge expired deletion requests: posts, provider/media workspace data, workspace records, and orphaned users are removed, with structured success/failure events.
- Stripe customer and subscription identifiers are retained from webhook events and exposed through a workspace-scoped billing portal route
- OAuth callback connections are forcibly bound to the workspace stored in the validated server-side state record
- Connection disconnects now require both authentication and matching workspace ownership
- Post deletion cancels queued/running publishing jobs before removing the post record
- Email authentication endpoints support mandatory server-side Cloudflare Turnstile validation when configured, with production fail-closed behavior
- Provider authentication/token failures mark the affected social connection as `needs_reconnect` while preserving the per-post failure result
- PostgreSQL deployments persist hashed OAuth state and connect-link tokens with expiry and single-use consumption across API restarts
- PostgreSQL API startup applies numbered schema migrations idempotently before accepting requests
- PostgreSQL deployments persist media upload sessions, ownership metadata, upload bytes, and completion state; local development retains the in-memory fallback
- PostgreSQL deployments read and persist Stripe subscription entitlements, plan caps, trial state, customer IDs, and cancellation/payment-failure status
- PostgreSQL deployments persist users, workspaces, memberships, sessions, email-code challenges, and Google OAuth state with expiry and one-use consumption; local development retains the in-memory auth fallback
- Password registration and sign-in are available with salted scrypt hashes, PostgreSQL persistence, minimum-length validation, and Turnstile enforcement on both routes
- Password recovery now uses a generic response, expiring six-digit reset challenge, attempt limits, PostgreSQL persistence, session revocation, and a frontend recovery flow
- Login-code and password-reset messages use a transactional email abstraction with a Resend adapter, development console fallback, and production configuration guard
- PostgreSQL deployments persist team invitations, roles, statuses, and removals while exposing workspace owners/members from the durable membership tables
- Reusable SEO landing pages are routed for all ten supported platforms with platform-specific capability copy and sitemap entries
- API responses include deployment-safe security headers, CORS uses configurable `APP_ORIGIN`, request bodies are bounded, and demo authentication is disabled by default in production
- OpenAPI documentation now correctly describes `POST /v1/posts`, `POST /v1/posts/bulk`, idempotency behavior, and the bounded bulk schema
- Publishing jobs record lock timestamps and are automatically requeued after a five-minute worker interruption window
- Team invitations now use seven-day hashed single-use tokens, match the authenticated recipient email, and activate the member under the recipient's real user ID
- Connections marked `needs_reconnect` now show an explicit recovery state and reconnect action in the dashboard for configured OAuth providers
- Developer API supports bounded bulk post creation/scheduling for up to 100 items with per-item validation, entitlement/rate-limit enforcement, partial results, and isolated publishing outcomes
- Dashboard now exposes a CSV bulk-import workflow for up to 100 scheduled/draft posts, including batch-uploaded images/videos, semicolon-separated connection IDs, and asset-position or asset-ID references
- CLI supports batch scheduling from a JSON array/object file through the bulk API
- MCP exposes `create_posts_bulk` with a 1–100 item schema and the same per-item REST results
- Recurring daily/weekly schedules are persisted in PostgreSQL or memory, exposed through authenticated CRUD routes, shown in the dashboard, and materialized by the worker into normal queued posts
- Team invitation links now have a frontend acceptance route that preserves the token through sign-in and accepts it after authentication
- Team invitations now send a transactional email containing the single-use acceptance URL
- MCP exposes OAuth authorization-server discovery, dynamic public-client registration, authorization-code flow with S256 PKCE, scoped opaque access tokens, and API-key validation without accepting keys in URLs
- Official LinkedIn OAuth/OIDC connection and UGC text/link/image/PDF publishing adapter is enabled when LinkedIn credentials are configured; media uses the official register-upload flow and provider activation is covered by registry and dashboard connection flows
- Official Pinterest OAuth connection and image Pin publishing adapter is enabled when Pinterest credentials are configured, including board selection, title, destination link, and description controls
- Official Threads OAuth connection and text/link/image/video publishing adapter is enabled when Threads credentials are configured; media containers use public URLs and provider processing-status polling
- Official Google Business Profile OAuth connection and local-post publishing adapter is enabled when Google Business credentials are configured, including location discovery, CTA links, event/offer type selection, and public image URLs
- Official X OAuth 2.0 connection uses S256 PKCE with provider-specific verifier metadata persisted in the single-use server-side OAuth state, and supports text publishing with refresh tokens when configured
- Publishing jobs invoke provider token refresh when a connection is within two minutes of expiry, persist refreshed credentials, and mark the connection `needs_reconnect` when refresh fails.
- Bluesky PDS session integration supports explicit app-password connection, encrypted session persistence, refresh, validation, text posts, and public-image embeds; decentralized OAuth/DPoP remains intentionally separate until its discovery flow is added
- API exposes unauthenticated `/healthz` liveness and `/readyz` readiness probes, with PostgreSQL connectivity checks when durable storage is configured
- API emits structured JSON lifecycle/error logs and exposes Prometheus-compatible request counters, duration totals, and uptime at `/metrics`
- Publishing worker emits structured per-result provider status, retry timing, queue-lag, and cycle summary events for log aggregation and alerting.
- Docker Compose provides a health-gated staging topology for PostgreSQL, API, publishing worker, and web preview with persistent database/media volumes
- Media supports a durable filesystem-backed object boundary via `MEDIA_STORAGE_PATH`, preserving signed upload expiry, exact-size validation, workspace ownership, metadata, and bytes across API restarts
- Media uploads now support sequential resumable chunks up to 8 MB through `Content-Range`, with assembly persisted by local, filesystem, and PostgreSQL stores
- Media finalization performs MIME signature inspection and blocks the standard antivirus test signature before marking an asset uploaded
- Uploaded media returns a signed, expiring public content URL so provider adapters can fetch media without receiving workspace credentials; the URL is stored with PostgreSQL post assets and served through a token-checked content route.
- An optional `S3MediaStore` uses presigned direct PUT uploads, authenticated finalization, object-size/signature validation, and S3-backed reads/deletes when `MEDIA_S3_BUCKET` is configured with PostgreSQL.
- Media finalization extracts and persists PNG/JPEG/WebP dimensions and, when ffprobe is available, video dimensions/duration across the durable stores; the staging image now includes ffmpeg for this probe path, while full transcoding and thumbnail generation remain processor-dependent.
- Repeatable core-loop tests cover queue idempotency, isolated destination failure/reconnect marking, and the common provider adapter contract across all ten platforms via `npm test`
- Dashboard analytics now supports Facebook, Instagram, YouTube, and TikTok filters, 7/30/90-day or all-time windows, provider-specific sync, and a daily views trend.
- PostgreSQL analytics deployments atomically reserve a per-workspace/account sync slot in `analytics_sync_lock`, preserving the 30-minute limit across API instances; local mode retains the in-process fallback.
- PostgreSQL API-key requests use an atomic `api_key_rate_limit` one-second window for the 10 req/s limit; local development retains the in-memory fallback.
- PostgreSQL post creation uses atomic workspace/account event quotas for 100 posts per 5 minutes and 400 posts per hour across API instances; local development retains the in-memory fallback.
- MCP OAuth clients, authorization codes, and access tokens can now persist in PostgreSQL; API-key material is encrypted at rest, the in-memory state remains available for local development, and OAuth clients can revoke access tokens through the discovered revocation endpoint.
- Production operations now include a reproducible smoke check for API liveness/readiness/metrics, MCP OAuth discovery, and optional authenticated developer access, plus a deployment/backup/incident runbook.
- Composer validation now rejects provider-incompatible media before scheduling: video requirements, Pinterest image requirements, LinkedIn media types, Google Business image-only media, TikTok/Shorts duration limits, and media-required Instagram modes return provider-specific issues.
- Public growth surface includes platform landing pages, searchable `/help`, a no-account `/tools` caption utility, comparison routes under `/compare/`, sitemap, robots file, and `llms.txt` product guidance.
- Public growth surface now includes browser-local handle, TikTok username, YouTube title/tag, LinkedIn formatter, and X timeline keyword tools with sitemap entries.
- Public growth and operations routes now include `/blog`, `/growth-guide`, `/affiliate`, `/status`, and `/changelog` with sitemap coverage.
- Public developer and legal surface includes `/agents`, `/mcp`, `/about`, `/dpa`, `/tos`, `/privacy-policy`, and `llms-full.txt` with subprocessor and integration guidance.
- Authenticated workspace support widget submits bounded support requests through `/api/support`, forwards them via the transactional email adapter, and links to the searchable help center; `SUPPORT_EMAIL` configures the destination.
- AI caption generation is available through an authenticated `/api/ai/caption` route and workspace widget, uses an environment-gated Responses API adapter, and enforces configurable monthly workspace credits in migration `017_ai_credit_usage.sql`.
- AI caption generation is also available to scoped API-key and MCP clients through `POST /v1/ai/caption` and the `generate_caption` MCP tool.
- Dashboard Content Studio includes reusable templates, aspect-ratio presets, headline overlays, image/video local preview, color controls, browser-local PNG poster export for image sources, and a handoff into the publishing composer; server-side video transcoding remains deployment-dependent.

## Next core-loop work

1. Verify and deploy provider credentials, app-review approvals, and production callback URLs
2. Add operational MCP token revocation controls and validate multi-instance deployment
3. Add production media transcoding/normalization and object storage
4. Add provider-conformance and end-to-end tests against approved sandbox accounts
5. Add the remaining content-studio utilities
6. Complete operational deployment: managed PostgreSQL, worker service, secrets, monitoring, backups, and support tooling

The full requirements list is intentionally being implemented in milestones. Real provider credentials, app approvals, billing secrets, and production infrastructure are not assumed to exist locally.

## Deliberately deferred

- Real social credentials and provider app approvals, which cannot be completed in a local repository without the owner's developer accounts
- Bluesky decentralized OAuth/DPoP and provider-specific media flows that are explicitly marked as limited in their adapters
- MCP token revocation UI and production deployment infrastructure
- Platform limits that require current provider documentation verification
- Content-studio depth and any feature whose requirements file marks its internal behavior as unknown
