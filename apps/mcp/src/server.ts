import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { McpOAuthStore, type AccessTokenRecord, type AuthorizationCodeRecord, type OAuthClientRecord } from './oauth-store.js'

const port = Number(process.env.MCP_PORT ?? 8795)
const apiUrl = (process.env.POSTBRIDGE_API_URL ?? 'http://localhost:8787').replace(/\/$/, '')
const publicOrigin = (process.env.MCP_PUBLIC_ORIGIN ?? `http://localhost:${port}`).replace(/\/$/, '')
const authorizationCodeTtlMs = 5 * 60_000
const accessTokenTtlMs = 60 * 60_000

type OAuthClient = OAuthClientRecord
type AuthorizationCode = AuthorizationCodeRecord
type AccessToken = AccessTokenRecord
const oauthStore = new McpOAuthStore()
const oauthStoreReady = oauthStore.ready()

type Tool = { name: string; description: string; inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] } }
const stringProperty = { type: 'string' }
const toolDefinitions: Tool[] = [
  { name: 'create_post', description: 'Create, schedule, or save a cross-platform post.', inputSchema: { type: 'object', properties: { caption: stringProperty, destinations: { type: 'array', items: { type: 'object' } }, scheduledFor: { type: 'string', format: 'date-time' }, isDraft: { type: 'boolean' }, assetIds: { type: 'array', items: stringProperty } }, required: ['destinations'] } },
  { name: 'create_posts_bulk', description: 'Create and schedule up to 100 posts with per-item results.', inputSchema: { type: 'object', properties: { posts: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object' } } }, required: ['posts'] } },
  { name: 'update_post', description: 'Update a draft or scheduled post.', inputSchema: { type: 'object', properties: { postId: stringProperty, caption: stringProperty, scheduledFor: { type: 'string', format: 'date-time' }, isDraft: { type: 'boolean' } }, required: ['postId'] } },
  { name: 'delete_post', description: 'Delete a draft or scheduled post.', inputSchema: { type: 'object', properties: { postId: stringProperty }, required: ['postId'] } },
  { name: 'list_posts', description: 'List workspace posts with status and pagination filters.', inputSchema: { type: 'object', properties: { status: stringProperty, limit: { type: 'integer', minimum: 1, maximum: 100 }, offset: { type: 'integer', minimum: 0 } } } },
  { name: 'get_post', description: 'Get one post and its per-account results.', inputSchema: { type: 'object', properties: { postId: stringProperty }, required: ['postId'] } },
  { name: 'list_social_accounts', description: 'List connected social accounts.', inputSchema: { type: 'object', properties: {} } },
  { name: 'request_connect_link', description: 'Request a link for an external user to connect a social account.', inputSchema: { type: 'object', properties: { provider: stringProperty, externalReference: stringProperty } } },
  { name: 'upload_media', description: 'Upload base64 media using a previously issued upload link.', inputSchema: { type: 'object', properties: { assetId: stringProperty, base64: stringProperty, uploadToken: stringProperty }, required: ['assetId', 'base64'] } },
  { name: 'request_upload_link', description: 'Request a signed media upload link.', inputSchema: { type: 'object', properties: { fileName: stringProperty, mimeType: stringProperty, byteSize: { type: 'integer', minimum: 1, maximum: 524288000 } }, required: ['fileName', 'mimeType', 'byteSize'] } },
  { name: 'list_media', description: 'List workspace media assets.', inputSchema: { type: 'object', properties: {} } },
  { name: 'delete_media', description: 'Delete a media asset.', inputSchema: { type: 'object', properties: { assetId: stringProperty }, required: ['assetId'] } },
  { name: 'list_post_results', description: 'List per-platform results for a post.', inputSchema: { type: 'object', properties: { postId: stringProperty }, required: ['postId'] } },
  { name: 'list_analytics', description: 'List analytics records with provider, account, and timeframe filters.', inputSchema: { type: 'object', properties: { provider: stringProperty, accountId: stringProperty, from: stringProperty, to: stringProperty } } },
  { name: 'get_analytics_daily', description: 'Aggregate analytics by day and provider for a period.', inputSchema: { type: 'object', properties: { provider: stringProperty, from: stringProperty, to: stringProperty }, } },
  { name: 'sync_analytics', description: 'Synchronize analytics from a supported platform or account.', inputSchema: { type: 'object', properties: { provider: stringProperty, accountId: stringProperty }, required: ['provider'] } },
  { name: 'generate_caption', description: 'Generate a caption draft using the workspace AI provider and monthly credit budget.', inputSchema: { type: 'object', properties: { prompt: stringProperty, language: stringProperty, tone: stringProperty, platform: stringProperty }, required: ['prompt'] } },
  { name: 'list_models', description: 'List available Post Bridge capabilities.', inputSchema: { type: 'object', properties: {} } },
]
const tools = toolDefinitions

async function body(request: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}

async function formBody(request: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
}

function send(response: ServerResponse, payload: unknown, status = 200, headers: Record<string, string> = {}): void { response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization', 'access-control-allow-methods': 'GET,POST,OPTIONS', ...headers }); response.end(JSON.stringify(payload)) }
function redirect(response: ServerResponse, location: string): void { response.writeHead(302, { location, 'cache-control': 'no-store' }); response.end() }
function html(response: ServerResponse, value: string, status = 200): void { response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); response.end(value) }
function escapeHtml(value: string): string { return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character] ?? character)) }
function pkceChallenge(verifier: string): string { return createHash('sha256').update(verifier).digest('base64url') }
async function oauthToken(request: IncomingMessage): Promise<AccessToken | null> {
  const header = request.headers.authorization
  if (!header?.startsWith('Bearer ')) return null
  const token = header.slice(7)
  const record = await oauthStore.getToken(token)
  if (!record || record.expiresAt <= Date.now()) { if (record) await oauthStore.revokeToken(token); return null }
  return record
}

async function callApi(request: IncomingMessage, path: string, init: RequestInit = {}): Promise<unknown> {
  const token = request.headers.authorization
  const oauth = await oauthToken(request)
  const apiCredential = oauth ? `Bearer ${oauth.apiKey}` : token
  if (!apiCredential) throw new Error('Authorization bearer token required')
  const headers = new Headers(init.headers); headers.set('authorization', apiCredential); headers.set('accept', 'application/json'); if (init.body) headers.set('content-type', 'application/json')
  const result = await fetch(`${apiUrl}${path}`, { ...init, headers }); const responseBody = await result.json().catch(() => ({})); if (!result.ok) throw new Error(`${result.status}: ${responseBody.error ?? 'API request failed'}`); return responseBody
}

function query(params: Record<string, unknown>): string { const search = new URLSearchParams(); for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') search.set(key, String(value)); const encoded = search.toString(); return encoded ? `?${encoded}` : '' }

async function invoke(request: IncomingMessage, name: string, args: Record<string, any>): Promise<unknown> {
  if (name === 'list_models') return callApi(request, '/v1/models')
  if (name === 'list_social_accounts') return callApi(request, '/v1/social-accounts')
  if (name === 'request_connect_link') return callApi(request, '/v1/social-accounts/connect-link', { method: 'POST', body: JSON.stringify(args) })
  if (name === 'list_posts') return callApi(request, `/v1/posts${query({ status: args.status, limit: args.limit, offset: args.offset })}`)
  if (name === 'get_post') return callApi(request, `/v1/posts/${encodeURIComponent(args.postId)}`)
  if (name === 'list_post_results') { const post = await callApi(request, `/v1/posts/${encodeURIComponent(args.postId)}`) as { data?: { destinations?: unknown[] } }; return { data: post.data?.destinations ?? [] } }
  if (name === 'create_post') return callApi(request, '/v1/posts', { method: 'POST', body: JSON.stringify(args) })
  if (name === 'create_posts_bulk') return callApi(request, '/v1/posts/bulk', { method: 'POST', body: JSON.stringify(args) })
  if (name === 'update_post') { const { postId, ...update } = args; return callApi(request, `/v1/posts/${encodeURIComponent(postId)}`, { method: 'PATCH', body: JSON.stringify(update) }) }
  if (name === 'delete_post') return callApi(request, `/v1/posts/${encodeURIComponent(args.postId)}`, { method: 'DELETE' })
  if (name === 'list_analytics') return callApi(request, `/v1/analytics${query({ provider: args.provider, accountId: args.accountId, from: args.from, to: args.to })}`)
  if (name === 'get_analytics_daily') {
    const response = await callApi(request, `/v1/analytics${query({ provider: args.provider, from: args.from, to: args.to })}`) as { data?: Array<{ provider: string; recordedAt: string; views: number; likes: number; comments: number; shares: number }> }
    const daily = new Map<string, { date: string; provider: string; views: number; likes: number; comments: number; shares: number }>()
    for (const record of response.data ?? []) { const date = record.recordedAt.slice(0, 10); const key = `${date}:${record.provider}`; const current = daily.get(key) ?? { date, provider: record.provider, views: 0, likes: 0, comments: 0, shares: 0 }; current.views += record.views; current.likes += record.likes; current.comments += record.comments; current.shares += record.shares; daily.set(key, current) }
    return { data: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date) || a.provider.localeCompare(b.provider)) }
  }
  if (name === 'sync_analytics') return callApi(request, '/v1/analytics/sync', { method: 'POST', body: JSON.stringify({ provider: args.provider, accountId: args.accountId }) })
  if (name === 'generate_caption') return callApi(request, '/v1/ai/caption', { method: 'POST', body: JSON.stringify({ prompt: args.prompt, language: args.language, tone: args.tone, platform: args.platform }) })
  if (name === 'request_upload_link') return callApi(request, '/v1/media/upload-url', { method: 'POST', body: JSON.stringify(args) })
  if (name === 'list_media') return callApi(request, '/v1/media')
  if (name === 'delete_media') return callApi(request, `/v1/media/${encodeURIComponent(args.assetId)}`, { method: 'DELETE' })
  if (name === 'upload_media') return callApi(request, `/v1/media/${encodeURIComponent(args.assetId)}`, { method: 'PUT', body: JSON.stringify({ base64: args.base64, uploadToken: args.uploadToken }) })
  throw new Error(`MCP tool ${name} is declared but its backing endpoint is not enabled yet`)
}

async function validateApiKey(apiKey: string): Promise<boolean> {
  if (!/^pb_live_[A-Za-z0-9_-]{20,}$/.test(apiKey)) return false
  const response = await fetch(`${apiUrl}/v1/models`, { headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' } })
  return response.ok
}

function allowedScope(scope: string): boolean { return scope.split(/\s+/).filter(Boolean).every((item) => ['read', 'write', 'analytics'].includes(item)) }
function authorizationForm(params: { clientId: string; redirectUri: string; codeChallenge: string; scope: string; state?: string }): string {
  const hidden = Object.entries(params).map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value ?? '')}">`).join('')
  return `<!doctype html><html><head><meta charset="utf-8"><title>Connect Post Bridge MCP</title></head><body><main><h1>Connect Post Bridge MCP</h1><p>Paste a Post Bridge API key to authorize this MCP client. The key is submitted only to this authorization service and is never placed in the URL.</p><form method="post" action="/oauth/authorize">${hidden}<label>API key <input name="api_key" type="password" autocomplete="off" required></label><button type="submit">Authorize</button></form></main></body></html>`
}

createServer(async (request, response) => {
  await oauthStoreReady
  const pathname = new URL(request.url ?? '/', publicOrigin).pathname
  if (request.method === 'OPTIONS') return send(response, {}, 204)
  if (request.method === 'GET' && pathname === '/.well-known/oauth-authorization-server') return send(response, { issuer: publicOrigin, authorization_endpoint: `${publicOrigin}/oauth/authorize`, token_endpoint: `${publicOrigin}/oauth/token`, revocation_endpoint: `${publicOrigin}/oauth/revoke`, registration_endpoint: `${publicOrigin}/oauth/register`, response_types_supported: ['code'], grant_types_supported: ['authorization_code'], code_challenge_methods_supported: ['S256'], scopes_supported: ['read', 'write', 'analytics'], token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'] })
  if (request.method === 'POST' && pathname === '/oauth/register') {
    try {
      const input = await body(request)
      if (!Array.isArray(input.redirect_uris) || input.redirect_uris.length === 0 || input.redirect_uris.some((uri: unknown) => typeof uri !== 'string' || !/^https?:\/\//.test(uri))) return send(response, { error: 'invalid_client_metadata', error_description: 'redirect_uris must contain absolute http(s) URLs' }, 400)
      const clientId = `mcp_client_${randomBytes(18).toString('base64url')}`
      const client = { clientId, redirectUris: input.redirect_uris, clientName: typeof input.client_name === 'string' ? input.client_name : undefined, createdAt: Date.now() }
      await oauthStore.saveClient(client)
      return send(response, { client_id: clientId, client_name: client.clientName, redirect_uris: client.redirectUris, token_endpoint_auth_method: 'none' }, 201)
    } catch { return send(response, { error: 'invalid_client_metadata' }, 400) }
  }
  if (pathname === '/oauth/authorize') {
    if (request.method === 'GET') {
      const params = new URL(request.url ?? '/', publicOrigin).searchParams
      const client = await oauthStore.getClient(params.get('client_id') ?? '')
      const redirectUri = params.get('redirect_uri') ?? ''
      const scope = params.get('scope') ?? 'read'
      if (params.get('response_type') !== 'code' || !client || !client.redirectUris.includes(redirectUri) || params.get('code_challenge_method') !== 'S256' || !params.get('code_challenge') || !allowedScope(scope)) return html(response, '<h1>Invalid OAuth authorization request</h1>', 400)
      return html(response, authorizationForm({ clientId: client.clientId, redirectUri, codeChallenge: params.get('code_challenge')!, scope, state: params.get('state') ?? undefined }))
    }
    if (request.method === 'POST') {
      const params = await formBody(request)
      const client = await oauthStore.getClient(params.get('client_id') ?? '')
      const redirectUri = params.get('redirect_uri') ?? ''
      const scope = params.get('scope') ?? 'read'
      const codeChallenge = params.get('code_challenge') ?? ''
      if (!client || !client.redirectUris.includes(redirectUri) || !codeChallenge || !allowedScope(scope)) return send(response, { error: 'invalid_request' }, 400)
      if (!(await validateApiKey(params.get('api_key') ?? ''))) return html(response, '<h1>Authorization failed</h1><p>The API key was rejected.</p>', 401)
      const code = randomBytes(32).toString('base64url')
      await oauthStore.saveCode({ code, clientId: client.clientId, redirectUri, codeChallenge, apiKey: params.get('api_key')!, scope, expiresAt: Date.now() + authorizationCodeTtlMs, used: false })
      const target = new URL(redirectUri); target.searchParams.set('code', code); if (params.get('state')) target.searchParams.set('state', params.get('state')!)
      return redirect(response, target.toString())
    }
    return send(response, { error: 'method_not_allowed' }, 405)
  }
  if (request.method === 'POST' && pathname === '/oauth/token') {
    const params = await formBody(request)
    const code = await oauthStore.getCode(params.get('code') ?? '')
    const client = await oauthStore.getClient(params.get('client_id') ?? '')
    if (params.get('grant_type') !== 'authorization_code' || !code || code.used || code.expiresAt <= Date.now() || !client || code.clientId !== client.clientId || code.redirectUri !== params.get('redirect_uri') || pkceChallenge(params.get('code_verifier') ?? '') !== code.codeChallenge) return send(response, { error: 'invalid_grant' }, 400)
    await oauthStore.markCodeUsed(code.code)
    const accessToken = `mcp_at_${randomBytes(32).toString('base64url')}`
    await oauthStore.saveToken(accessToken, { apiKey: code.apiKey, scope: code.scope, expiresAt: Date.now() + accessTokenTtlMs })
    return send(response, { access_token: accessToken, token_type: 'Bearer', expires_in: Math.floor(accessTokenTtlMs / 1000), scope: code.scope })
  }
  if (request.method === 'POST' && pathname === '/oauth/revoke') {
    const params = await formBody(request)
    const token = params.get('token') ?? ''
    if (!token || token.length > 512) return send(response, { error: 'invalid_request' }, 400)
    await oauthStore.revokeToken(token)
    return send(response, {}, 200)
  }
  if (request.method !== 'POST' || pathname !== '/mcp') return send(response, { error: 'POST /mcp is required' }, 404)
  try {
    const message = await body(request)
    if (message.method === 'initialize') return send(response, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'post-bridge-mcp', version: '0.1.0' } } })
    if (message.method === 'notifications/initialized') return send(response, {})
    if (message.method === 'tools/list') return send(response, { jsonrpc: '2.0', id: message.id, result: { tools } })
    if (message.method === 'tools/call') { const result = await invoke(request, message.params?.name, message.params?.arguments ?? {}); return send(response, { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } }) }
    return send(response, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }, 404)
  } catch (error) { return send(response, { jsonrpc: '2.0', id: null, error: { code: -32000, message: error instanceof Error ? error.message : 'MCP request failed' } }, 401) }
}).listen(port, () => console.log(`Post Bridge MCP server running at http://localhost:${port}/mcp`))
