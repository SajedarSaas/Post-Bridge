# Post Bridge Nepal

A Nepal-focused social media publishing and scheduling platform inspired by the workflow of [Post Bridge](https://www.post-bridge.com/).

## Product direction

Create one simple workspace where a creator, small business, or marketing operator can connect social accounts, compose content once, customize it per platform, and publish or schedule it across multiple channels.

The first localized advantages are:

- Nepal time zone and local scheduling defaults
- Nepali and English caption assistance
- Simple, affordable plans priced in Nepalese rupees
- A lightweight workflow for solo operators and small teams
- Platform integrations through official OAuth and publishing APIs
- Scoped developer API keys and versioned `/v1` REST endpoints for posts, accounts, models, and analytics

## Current status

This repository contains a working full-stack foundation: a React workspace, Node API, PostgreSQL repositories and migrations, authenticated sessions, signed media uploads, scheduling, retries, analytics, billing boundaries, teams, REST API, CLI, MCP server, provider adapters, and marketing/legal pages. The implementation status is tracked in [docs/REQUIREMENTS-TRACEABILITY.md](docs/REQUIREMENTS-TRACEABILITY.md).

## Proposed MVP

1. User authentication and workspace creation
2. Connect Facebook Pages, Instagram professional accounts, and YouTube channels
3. Compose image, video, text, and link posts
4. Preview and adapt content per platform
5. Publish immediately or schedule for Nepal Standard Time
6. Calendar and list views for scheduled and published posts
7. Basic posting history and failure states

TikTok, YouTube, richer analytics, teams, billing, CLI/MCP, and developer API surfaces are implemented as phased foundations. Real provider credentials, app approvals, production secrets, hosted MCP OAuth/PKCE, and deployment infrastructure still need environment-specific setup.

## Run locally

Install dependencies, then start the API and web app together:

```powershell
npm install
npm run dev
```

The web app runs at `http://localhost:5173` and the API at `http://localhost:8787` by default. For durable data, set `DATABASE_URL` and configure the required provider, Stripe, and transactional email variables from [`.env.example`](.env.example). Without PostgreSQL, the API uses the local in-memory development repositories; without Resend credentials, development email is printed to the server console.

### Reproducible staging stack

The included [`docker-compose.yml`](docker-compose.yml) starts PostgreSQL, the API, the publishing worker, and the web preview server with persistent database/media volumes. Set `POSTGRES_PASSWORD` and `AUTH_SECRET` in the shell, then run `docker compose up --build`. For production media, set `MEDIA_S3_BUCKET`, S3 credentials, `MEDIA_S3_REGION`, and `API_PUBLIC_ORIGIN`; uploads then use direct presigned object-storage PUTs and an authenticated finalization step. Provider, Stripe, Turnstile, and email credentials remain external environment variables.

Run verification with:

```powershell
npm run typecheck
npm run build
npm run smoke
```

`npm run smoke` checks a running API and MCP deployment. Set `SMOKE_API_ORIGIN`, `SMOKE_MCP_ORIGIN`, and optionally `SMOKE_API_KEY` for the authenticated developer-route check. See [`docs/OPERATIONS-RUNBOOK.md`](docs/OPERATIONS-RUNBOOK.md) for deployment, backup, and incident procedures.

## Developer API

Create a key from the authenticated `POST /api/keys` endpoint. The plaintext key is shown once. Use it as `Authorization: Bearer pb_live_...` against:

- `GET /v1/models`
- `GET|POST /v1/posts`
- `GET /v1/social-accounts`
- `GET /v1/analytics`

Keys support `read`, `write`, and `analytics` scopes and are limited to 10 requests per second.

## CLI and MCP

The CLI lives in [`apps/cli`](C:/Users/LENOVO/OneDrive/Desktop/Post%20Bridge/apps/cli) and wraps the same API. Build it with `npm --workspace apps/cli run build`, then set `POSTBRIDGE_API_KEY` and run `node apps/cli/dist/index.js accounts list` (or package it as `postbridge`).

Batch scheduling is available with `postbridge posts bulk --file POSTS.json`; the file may be a JSON array or an object containing a `posts` array, with up to 100 posts.

The MCP Streamable HTTP endpoint is implemented in [`apps/mcp`](C:/Users/LENOVO/OneDrive/Desktop/Post%20Bridge/apps/mcp). Run it with `npm --workspace apps/mcp run dev`; clients POST JSON-RPC messages to `/mcp`. It supports OAuth authorization-server discovery, dynamic client registration, S256 PKCE, and scoped opaque access tokens. Direct API-key bearer access remains available for local automation. It advertises 18 Post Bridge tools, including `create_posts_bulk` and `generate_caption`.

See [`docs/MCP-CLI-SETUP.md`](docs/MCP-CLI-SETUP.md) for CLI examples and Claude, Cursor, and Windsurf configuration guidance.

## Guiding principle

Build the smallest dependable publishing loop first: connect account → create post → schedule → publish → show result.
