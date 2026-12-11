# MCP and CLI setup

Post Bridge exposes the same workspace-scoped API through a REST API, a command-line client, and an MCP Streamable HTTP server.

## Security first

- Create an API key from the authenticated dashboard/API-key route and grant only the scopes you need: `read`, `write`, and/or `analytics`.
- Store keys in environment variables or the client’s secret store. Never commit them, paste them into a URL, or put them in source control.
- Use a separate key per integration so it can be revoked independently.
- The REST API applies workspace isolation, idempotency handling, and a 10-request-per-second API-key limit.

## CLI

Build the CLI from the repository:

```powershell
npm --workspace apps/cli run build
$env:POSTBRIDGE_API_URL = "http://localhost:8787"
$env:POSTBRIDGE_API_KEY = "pb_live_replace_me"
node apps/cli/dist/index.js accounts list
```

For a hosted deployment, set `POSTBRIDGE_API_URL` to the API origin. Supported commands include:

```powershell
postbridge accounts list
postbridge posts list --status scheduled
postbridge posts create --caption "Hello Nepal" --account CONNECTION_ID --scheduled-at "2026-12-12T09:00:00+05:45"
postbridge posts bulk --file POSTS.json
postbridge analytics list --provider instagram
postbridge media upload-link --name photo.jpg --mime-type image/jpeg --size-bytes 240000
```

`POSTS.json` may be an array or `{ "posts": [...] }`, with one to 100 posts. The CLI uses the same `/v1` endpoints and authorization scopes as other clients.

## MCP server

Run the local server with:

```powershell
$env:POSTBRIDGE_API_URL = "http://localhost:8787"
$env:MCP_PUBLIC_ORIGIN = "http://localhost:8795"
npm --workspace apps/mcp run dev
```

The MCP endpoint is `http://localhost:8795/mcp`. OAuth discovery is available at:

```text
http://localhost:8795/.well-known/oauth-authorization-server
```

The hosted server should expose the same paths under your MCP origin, for example `https://mcp.example.com/mcp`. The OAuth flow uses public-client registration, authorization code, S256 PKCE, and scopes `read`, `write`, and `analytics`. The authorization form accepts the API key over HTTPS and does not accept keys in query parameters. OAuth clients can revoke bearer tokens through the discovered `revocation_endpoint` (`POST /oauth/revoke`).

## Claude, Cursor, and Windsurf

In each client’s MCP server configuration, add the server URL. Use the client’s OAuth login flow when prompted; do not add an API key to the URL.

```json
{
  "mcpServers": {
    "post-bridge": {
      "url": "https://mcp.example.com/mcp"
    }
  }
}
```

For local development, replace the URL with `http://localhost:8795/mcp`. Client configuration screens vary by version, but the required values are the MCP Streamable HTTP URL and OAuth authorization through the server’s discovery document.

The MCP tools include post creation, bulk scheduling, post updates/deletion, social-account and media listing, upload-link requests, analytics queries/sync, connection-link requests, daily analytics aggregation, and `generate_caption` when the workspace AI provider and credit budget are configured.

The CLI also supports `postbridge ai caption --prompt "A launch announcement" --platform linkedin` through the same workspace-scoped API route.

## REST API reference

The API origin exposes OpenAPI documentation at `/docs` and the versioned routes under `/v1`. A bearer request looks like:

```powershell
Invoke-RestMethod `
  -Uri "$env:POSTBRIDGE_API_URL/v1/models" `
  -Headers @{ Authorization = "Bearer $env:POSTBRIDGE_API_KEY" }
```

Use `Idempotency-Key` on retried write requests. Keep the key stable for one logical operation and generate a new one for a different operation.

## Troubleshooting

- `401`: check the API origin, key, workspace membership, and whether the key was revoked.
- `403`: the key is valid but lacks the required `read`, `write`, or `analytics` scope.
- OAuth redirect errors: confirm the MCP public origin and that the client registered the exact redirect URI.
- Local MCP persistence: set `DATABASE_URL` to persist registered clients, authorization codes, and tokens across restarts; without it, the server uses an in-memory development store.
