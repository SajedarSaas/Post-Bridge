import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { BlueskyProvider, MetaProvider, createProviderRegistry } from '@post-bridge/integrations'
import { AccountGroupService, PostService, RecurringScheduleService } from '@post-bridge/server-services'
import { PublishingQueue } from '@post-bridge/server-services'
import { InMemoryStore } from '../../db/src/in-memory.js'
import { PostgresStore } from '../../db/src/postgres.js'
import { PROVIDERS, type CreatePostInput, type Provider, type SocialConnection } from '@post-bridge/domain'
import { createTransactionalEmailSender, LocalAuthService, PostgresAuthService, supportRequestEmail, teamInvitationEmail } from '@post-bridge/auth'
import { FileMediaStore, LocalMediaStore, PostgresMediaStore, S3MediaStore, type MediaStore } from '@post-bridge/media'
import { accountLimitMessage, canConnectAccount, createStripeCheckout, createStripePortalSession, defaultSubscription, PLANS, subscriptionFromStripeEvent, verifyStripeWebhookSignature } from '@post-bridge/billing'
import { InMemoryTeamRepository, PostgresTeamRepository, TeamService } from '@post-bridge/teams'
import type { WorkspaceMember } from '@post-bridge/domain'
import { AnalyticsService, InMemoryAnalyticsRepository, PostgresAnalyticsRepository } from '@post-bridge/analytics'
import { ApiKeyService, PostgresApiKeyStore, type ApiKeyScope, type ApiKeyStore } from '@post-bridge/api-keys'
import { runMigrations } from '../../db/src/migrate.js'
import { ApiObservability } from './observability.js'
import { AiService } from '../../ai/src/index.js'

const port = Number(process.env.PORT ?? 8787)
const allowedOrigin = process.env.APP_ORIGIN ?? 'http://localhost:5173'
const publicApiOrigin = process.env.API_PUBLIC_ORIGIN ?? `http://localhost:${port}`
const maxJsonBodyBytes = Number(process.env.MAX_JSON_BODY_BYTES ?? 2 * 1024 * 1024)
const maxRawBodyBytes = Number(process.env.MAX_RAW_BODY_BYTES ?? 5 * 1024 * 1024)
const store = process.env.DATABASE_URL ? new PostgresStore(process.env.DATABASE_URL) : new InMemoryStore()
const providers = createProviderRegistry()
const bluesky = new BlueskyProvider()
const emailSender = createTransactionalEmailSender()
const auth = store instanceof PostgresStore ? new PostgresAuthService(store.pool, emailSender) : new LocalAuthService(emailSender)
// Keep media metadata in the same repository as posts. A PostgreSQL-backed
// post store must use the PostgreSQL media store so `post_asset` foreign keys
// and uploaded bytes remain consistent; filesystem storage is for the
// no-database/local or mounted-volume mode.
const s3Bucket = process.env.MEDIA_S3_BUCKET
const media: MediaStore = store instanceof PostgresStore && s3Bucket
  ? new S3MediaStore(store.pool, { bucket: s3Bucket, region: process.env.MEDIA_S3_REGION ?? 'us-east-1', endpoint: process.env.MEDIA_S3_ENDPOINT || undefined, accessKeyId: process.env.MEDIA_S3_ACCESS_KEY_ID ?? '', secretAccessKey: process.env.MEDIA_S3_SECRET_ACCESS_KEY ?? '', forcePathStyle: process.env.MEDIA_S3_FORCE_PATH_STYLE === '1', signingSecret: process.env.MEDIA_SIGNING_SECRET ?? process.env.AUTH_SECRET ?? 'local-media-signing-secret' })
  : store instanceof PostgresStore ? new PostgresMediaStore(store.pool) : process.env.MEDIA_STORAGE_PATH ? new FileMediaStore(process.env.MEDIA_STORAGE_PATH) : new LocalMediaStore()
const queue = new PublishingQueue(store)
const postService = new PostService(store, store, providers, queue)
const groupService = new AccountGroupService(store)
const recurringSchedules = new RecurringScheduleService(store)
const subscriptions = new Map<string, ReturnType<typeof defaultSubscription>>()
subscriptions.set('demo-workspace', { ...defaultSubscription('demo-workspace'), plan: 'marketer', accountCap: PLANS.marketer.accountCap })
const teamRepository = store instanceof PostgresStore ? new PostgresTeamRepository(store.pool) : new InMemoryTeamRepository([{ workspaceId: 'demo-workspace', userId: 'demo-user', email: 'aayush@studio.com', displayName: 'Aayush Shrestha', role: 'owner', status: 'active', joinedAt: new Date().toISOString() }])
const teams = new TeamService(teamRepository)
const analytics = new AnalyticsService(store instanceof PostgresStore ? new PostgresAnalyticsRepository(store.pool) : new InMemoryAnalyticsRepository())
const apiKeys: ApiKeyStore = store instanceof PostgresStore ? new PostgresApiKeyStore(store.pool) : new ApiKeyService()
const apiRateLimits = new Map<string, number[]>()
const postCreationRateLimits = new Map<string, number[]>()
const connectLinks = new Map<string, { workspaceId: string; expiresAt: string; externalReference?: string; provider?: Provider; usedAt?: string }>()
const connectLinkStates = new Map<string, string>()
const oauthStates = new Map<string, { workspaceId: string; provider: Provider; expiresAt: number; connectLinkToken?: string; metadata?: Record<string, string> }>()
const apiIdempotency = new Map<string, { fingerprint: string; postId: string }>()
type DeletionRequest = { id: string; userId: string; workspaceId: string; requestedAt: string; purgeAfter: string; status: 'pending' | 'cancelled' }
const deletionRequests = new Map<string, DeletionRequest>()
const supportRequestTimes = new Map<string, number[]>()
const observability = new ApiObservability()
const ai = new AiService(store instanceof PostgresStore ? store.pool : undefined)

type OAuthStateRecord = { workspaceId: string; provider: Provider; expiresAt: number; connectLinkToken?: string; connectLinkTokenHash?: string; metadata?: Record<string, string> }

function opaqueHash(value: string): string { return createHash('sha256').update(value).digest('hex') }

async function persistOAuthState(state: string, record: OAuthStateRecord): Promise<void> {
  if (store instanceof PostgresStore) {
    await store.pool.query(
      `insert into oauth_state (state_hash, workspace_id, provider, expires_at, connect_link_token_hash, metadata)
       values ($1, $2, $3, $4, $5, $6::jsonb)`,
      [opaqueHash(state), record.workspaceId, record.provider, new Date(record.expiresAt).toISOString(), record.connectLinkToken ? opaqueHash(record.connectLinkToken) : record.connectLinkTokenHash ?? null, record.metadata ? JSON.stringify(record.metadata) : null],
    )
    return
  }
  oauthStates.set(state, record)
}

async function consumeOAuthState(state: string, provider: Provider): Promise<OAuthStateRecord | null> {
  if (store instanceof PostgresStore) {
    const result = await store.pool.query(
      `update oauth_state set used_at = now()
       where state_hash = $1 and provider = $2 and used_at is null and expires_at > now()
       returning workspace_id, provider, extract(epoch from expires_at) * 1000 as expires_at, connect_link_token_hash, metadata`,
      [opaqueHash(state), provider],
    )
    const row = result.rows[0]
    return row ? { workspaceId: row.workspace_id, provider: row.provider, expiresAt: Number(row.expires_at), connectLinkTokenHash: row.connect_link_token_hash ?? undefined, metadata: row.metadata ?? undefined } : null
  }
  const record = oauthStates.get(state)
  oauthStates.delete(state)
  if (!record || record.provider !== provider || record.expiresAt <= Date.now()) return null
  return record
}

async function saveConnectLink(token: string, link: { workspaceId: string; expiresAt: string; externalReference?: string; provider?: Provider }): Promise<void> {
  if (store instanceof PostgresStore) {
    await store.pool.query(
      `insert into connect_link (workspace_id, token_hash, provider, external_reference, expires_at)
       values ($1, $2, $3, $4, $5)`,
      [link.workspaceId, opaqueHash(token), link.provider ?? null, link.externalReference ?? null, link.expiresAt],
    )
    return
  }
  connectLinks.set(token, link)
}

async function getConnectLink(tokenOrHash: string, hashed = false): Promise<{ tokenHash: string; workspaceId: string; expiresAt: string; externalReference?: string; provider?: Provider; usedAt?: string } | null> {
  const tokenHash = hashed ? tokenOrHash : opaqueHash(tokenOrHash)
  if (store instanceof PostgresStore) {
    const result = await store.pool.query('select token_hash, workspace_id, provider, external_reference, expires_at, used_at from connect_link where token_hash = $1', [tokenHash])
    const row = result.rows[0]
    return row ? { tokenHash: row.token_hash, workspaceId: row.workspace_id, provider: row.provider ?? undefined, externalReference: row.external_reference ?? undefined, expiresAt: row.expires_at, usedAt: row.used_at ?? undefined } : null
  }
  const link = connectLinks.get(tokenOrHash)
  return link ? { tokenHash, ...link } : null
}

async function markConnectLinkUsed(tokenOrHash: string, hashed = false): Promise<void> {
  const tokenHash = hashed ? tokenOrHash : opaqueHash(tokenOrHash)
  if (store instanceof PostgresStore) {
    await store.pool.query('update connect_link set used_at = now() where token_hash = $1 and used_at is null', [tokenHash])
    return
  }
  const link = connectLinks.get(tokenOrHash)
  if (link) connectLinks.set(tokenOrHash, { ...link, usedAt: new Date().toISOString() })
}

const demoDisplayNames: Record<Provider, string> = {
  x: 'Sajilo Studio X', instagram: 'Sajilo Studio Instagram', linkedin: 'Sajilo Studio Company', facebook: 'Sajilo Studio Page',
  tiktok: 'Sajilo Studio TikTok', youtube: 'Sajilo Studio Videos', bluesky: 'Sajilo Studio Bluesky', threads: 'Sajilo Studio Threads',
  pinterest: 'Sajilo Studio Boards', 'google-business': 'Sajilo Studio Business',
}
const demoConnections: SocialConnection[] = PROVIDERS.map((provider) => ({
  id: `connection-${provider}`, workspaceId: 'demo-workspace', provider, providerAccountId: `${provider}-demo`,
  displayName: demoDisplayNames[provider], username: '@sajilostudio', status: 'active', expiresAt: null, scopes: ['publish'],
}))
if (store instanceof InMemoryStore) demoConnections.forEach((connection) => store.addConnection(connection))

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'permissions-policy': 'camera=(), microphone=(), geolocation=()', 'access-control-allow-origin': allowedOrigin, 'access-control-allow-headers': 'content-type, authorization, idempotency-key', 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,PUT,OPTIONS', vary: 'Origin' })
  response.end(JSON.stringify(payload))
}
function redirect(response: ServerResponse, location: string): void { response.writeHead(302, { location, 'cache-control': 'no-store' }); response.end() }

async function readJson(request: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) { const buffer = Buffer.from(chunk); total += buffer.length; if (total > maxJsonBodyBytes) throw new ApiRequestError(413, 'JSON request body is too large'); chunks.push(buffer) }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}

async function readRaw(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) { const buffer = Buffer.from(chunk); total += buffer.length; if (total > maxRawBodyBytes) throw new ApiRequestError(413, 'Request body is too large'); chunks.push(buffer) }
  return Buffer.concat(chunks).toString('utf8')
}

async function readRawBytes(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []; let total = 0
  for await (const chunk of request) { const buffer = Buffer.from(chunk); total += buffer.length; if (total > maxBytes) throw new ApiRequestError(413, 'Upload chunk is too large'); chunks.push(buffer) }
  return Buffer.concat(chunks)
}

function parseContentRange(value: string | undefined): { offset: number; end: number; total: number } | null {
  const match = value?.match(/^bytes (\d+)-(\d+)\/(\d+)$/); if (!match) return null
  const offset = Number(match[1]); const end = Number(match[2]); const total = Number(match[3])
  return [offset, end, total].every(Number.isSafeInteger) && end >= offset && total > 0 ? { offset, end, total } : null
}

async function verifyTurnstile(request: IncomingMessage, token: unknown): Promise<void> {
  const secret = process.env.TURNSTILE_SECRET_KEY
  const required = process.env.TURNSTILE_REQUIRED === '1' || (process.env.NODE_ENV === 'production' && process.env.TURNSTILE_REQUIRED !== '0')
  if (!secret) { if (required) throw new ApiRequestError(503, 'Bot protection is not configured'); return }
  if (typeof token !== 'string' || token.length < 10) throw new ApiRequestError(400, 'Turnstile verification is required')
  const result = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret, response: token, remoteip: request.socket.remoteAddress }), signal: AbortSignal.timeout(8000) })
  if (!result.ok) throw new ApiRequestError(503, 'Bot protection service is unavailable')
  const validation = await result.json() as { success?: boolean }
  if (!validation.success) throw new ApiRequestError(400, 'Turnstile verification failed')
}

function bearerToken(request: IncomingMessage): string | null {
  const header = request.headers.authorization
  return header?.startsWith('Bearer ') ? header.slice(7) : null
}

async function requireSession(request: IncomingMessage) {
  const token = bearerToken(request)
  if (!token) throw new Error('Authentication required')
  const session = await auth.getSession(token)
  if (!session) throw new Error('Session expired or invalid')
  return session
}

function bearer(request: IncomingMessage): string | null { const value = request.headers.authorization; return value?.startsWith('Bearer ') ? value.slice(7) : null }
class ApiRequestError extends Error { constructor(public readonly status: number, message: string) { super(message) } }
async function subscriptionFor(workspaceId: string): Promise<ReturnType<typeof defaultSubscription>> {
  if (store instanceof PostgresStore) {
    const result = await store.pool.query('select workspace_id, plan, status, account_cap, stripe_customer_id, stripe_subscription_id, trial_ends_at, current_period_end from subscription where workspace_id = $1', [workspaceId])
    const row = result.rows[0]
    if (row) return { workspaceId: row.workspace_id, plan: row.plan, status: row.status, accountCap: row.account_cap === null ? null : Number(row.account_cap), stripeCustomerId: row.stripe_customer_id ?? undefined, stripeSubscriptionId: row.stripe_subscription_id ?? undefined, trialEndsAt: row.trial_ends_at ?? undefined, currentPeriodEnd: row.current_period_end ?? undefined }
  }
  return subscriptions.get(workspaceId) ?? defaultSubscription(workspaceId)
}

async function saveSubscription(subscription: ReturnType<typeof defaultSubscription>): Promise<void> {
  subscriptions.set(subscription.workspaceId, subscription)
  if (store instanceof PostgresStore) {
    await store.pool.query(
      `insert into subscription (workspace_id, plan, status, account_cap, stripe_customer_id, stripe_subscription_id, trial_ends_at, current_period_end)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (workspace_id) do update set plan = excluded.plan, status = excluded.status, account_cap = excluded.account_cap, stripe_customer_id = excluded.stripe_customer_id, stripe_subscription_id = excluded.stripe_subscription_id, trial_ends_at = excluded.trial_ends_at, current_period_end = excluded.current_period_end`,
      [subscription.workspaceId, subscription.plan, subscription.status, subscription.accountCap, subscription.stripeCustomerId ?? null, subscription.stripeSubscriptionId ?? null, subscription.trialEndsAt ?? null, subscription.currentPeriodEnd ?? null],
    )
  }
}
async function getDeletionRequest(userId: string): Promise<DeletionRequest | null> {
  if (store instanceof PostgresStore) {
    const result = await store.pool.query('select id, user_id, workspace_id, requested_at, purge_after, status from account_deletion_request where user_id = $1 and status = \'pending\' order by requested_at desc limit 1', [userId])
    const row = result.rows[0]
    return row ? { id: row.id, userId: row.user_id, workspaceId: row.workspace_id, requestedAt: row.requested_at, purgeAfter: row.purge_after, status: row.status } : null
  }
  return deletionRequests.get(userId) ?? null
}
async function createDeletionRequest(userId: string, workspaceId: string): Promise<DeletionRequest> {
  const existing = await getDeletionRequest(userId)
  if (existing) return existing
  const requestedAt = new Date().toISOString(); const purgeAfter = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(); const id = randomBytes(16).toString('hex')
  const request: DeletionRequest = { id, userId, workspaceId, requestedAt, purgeAfter, status: 'pending' }
  if (store instanceof PostgresStore) await store.pool.query('insert into account_deletion_request (id, user_id, workspace_id, requested_at, purge_after, status) values (gen_random_uuid(), $1, $2, $3, $4, \'pending\')', [userId, workspaceId, requestedAt, purgeAfter])
  else deletionRequests.set(userId, request)
  return (await getDeletionRequest(userId)) ?? request
}
async function cancelDeletionRequest(userId: string): Promise<boolean> {
  if (store instanceof PostgresStore) { const result = await store.pool.query('update account_deletion_request set status = \'cancelled\', cancelled_at = now() where user_id = $1 and status = \'pending\'', [userId]); return (result.rowCount ?? 0) > 0 }
  return deletionRequests.delete(userId)
}
async function purgeExpiredDeletionRequests(): Promise<void> {
  if (!(store instanceof PostgresStore)) return
  const due = await store.pool.query('select id, user_id, workspace_id from account_deletion_request where status = \'pending\' and purge_after <= now() order by purge_after asc limit 25')
  for (const request of due.rows) {
    try {
      // Remove posts first because the baseline schema protects media and
      // social-account references with restrict constraints.
      await store.pool.query('delete from post where workspace_id = $1', [request.workspace_id])
      for (const asset of await media.list(request.workspace_id)) await media.delete(request.workspace_id, asset.assetId)
      await store.pool.query('delete from workspace where id = $1', [request.workspace_id])
      await store.pool.query('delete from app_user where id = $1 and not exists (select 1 from workspace where owner_id = app_user.id)', [request.user_id])
      await store.pool.query('update account_deletion_request set status = \'purged\' where id = $1', [request.id])
      observability.log('account_data_purged', { requestId: request.id, workspaceId: request.workspace_id })
    } catch (error) {
      observability.log('account_purge_failed', { requestId: request.id, workspaceId: request.workspace_id, error: error instanceof Error ? error.message : String(error) })
    }
  }
}
async function enforceFreePostQuota(workspaceId: string, destinationCount: number): Promise<void> {
  const subscription = await subscriptionFor(workspaceId)
  if (subscription.plan === 'free') {
    const posts = await store.list(workspaceId, { limit: 101 })
    const usedDestinations = posts.reduce((total, post) => total + post.destinations.length, 0)
    if (usedDestinations + destinationCount > 5) throw new ApiRequestError(402, 'Free workspaces can publish up to 5 destinations total. Start a paid plan or trial to continue.')
  }
}
async function enforcePublishingEntitlement(workspaceId: string): Promise<void> {
  const subscription = await subscriptionFor(workspaceId)
  if (subscription.plan === 'free') throw new ApiRequestError(402, 'Publishing requires a paid plan or trial. Drafts remain available on the Free plan.')
  if (subscription.status === 'past_due' || subscription.status === 'cancelled') throw new ApiRequestError(402, 'Your subscription is not active. Update billing to publish.')
}
type ApiIdempotencyRecord = { fingerprint: string; postId: string }
function idempotencyFingerprint(body: unknown): string { return createHash('sha256').update(JSON.stringify(body)).digest('hex') }
async function findApiIdempotency(workspaceId: string, keyId: string, idempotencyKey: string): Promise<ApiIdempotencyRecord | null> {
  if (store instanceof PostgresStore) {
    const result = await store.pool.query<{ request_fingerprint: string; post_id: string }>('select request_fingerprint, post_id from api_idempotency_key where workspace_id = $1 and api_key_id = $2 and idempotency_key = $3', [workspaceId, keyId, idempotencyKey])
    const row = result.rows[0]
    return row ? { fingerprint: row.request_fingerprint, postId: row.post_id } : null
  }
  return apiIdempotency.get(`${workspaceId}:${keyId}:${idempotencyKey}`) ?? null
}
async function saveApiIdempotency(workspaceId: string, keyId: string, idempotencyKey: string, record: ApiIdempotencyRecord): Promise<boolean> {
  if (store instanceof PostgresStore) {
    const result = await store.pool.query('insert into api_idempotency_key (workspace_id, api_key_id, idempotency_key, request_fingerprint, post_id) values ($1, $2, $3, $4, $5) on conflict (workspace_id, api_key_id, idempotency_key) do nothing', [workspaceId, keyId, idempotencyKey, record.fingerprint, record.postId])
    return (result.rowCount ?? 0) > 0
  }
  const mapKey = `${workspaceId}:${keyId}:${idempotencyKey}`
  if (apiIdempotency.has(mapKey)) return false
  apiIdempotency.set(mapKey, record)
  return true
}
async function enforcePostCreationRateLimit(workspaceId: string, destinations: Array<{ connectionId: string }>): Promise<void> {
  const now = Date.now()
  const accountIds = [...new Set(destinations.map((destination) => destination.connectionId))]
  if (store instanceof PostgresStore) {
    const client = await store.pool.connect()
    try {
      await client.query('begin')
      for (const accountId of accountIds) {
        await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`${workspaceId}:${accountId}`])
        const result = await client.query<{ five_minute: string; hourly: string }>(`select count(*) filter (where created_at >= now() - interval '5 minutes')::text as five_minute, count(*)::text as hourly from post_creation_event where workspace_id = $1 and connection_id = $2 and created_at >= now() - interval '1 hour'`, [workspaceId, accountId])
        const row = result.rows[0]
        if (Number(row?.five_minute ?? 0) >= 100) throw new ApiRequestError(429, `Post creation limit reached for account ${accountId}: maximum 100 posts per 5 minutes`)
        if (Number(row?.hourly ?? 0) >= 400) throw new ApiRequestError(429, `Post creation limit reached for account ${accountId}: maximum 400 posts per hour`)
      }
      for (const accountId of accountIds) await client.query('insert into post_creation_event (workspace_id, connection_id) values ($1, $2)', [workspaceId, accountId])
      await client.query('commit')
      return
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally { client.release() }
  }
  for (const accountId of accountIds) {
    const key = `${workspaceId}:${accountId}`
    const recent = (postCreationRateLimits.get(key) ?? []).filter((timestamp) => now - timestamp < 60 * 60 * 1000)
    if (recent.filter((timestamp) => now - timestamp < 5 * 60 * 1000).length >= 100) throw new ApiRequestError(429, `Post creation limit reached for account ${accountId}: maximum 100 posts per 5 minutes`)
    if (recent.length >= 400) throw new ApiRequestError(429, `Post creation limit reached for account ${accountId}: maximum 400 posts per hour`)
  }
  for (const accountId of accountIds) { const key = `${workspaceId}:${accountId}`; postCreationRateLimits.set(key, [...(postCreationRateLimits.get(key) ?? []), now]) }
}
async function requireApiKey(request: IncomingMessage, scope: ApiKeyScope): Promise<{ workspaceId: string; keyId: string }> {
  const value = bearer(request)
  if (!value || !value.startsWith('pb_live_')) throw new ApiRequestError(401, 'API key required')
  const record = await apiKeys.verify(value)
  if (!record || !record.scopes.includes(scope)) throw new ApiRequestError(403, 'API key is invalid or lacks the required scope')
  if (apiKeys.consumeRateLimit) { if (!await apiKeys.consumeRateLimit(record.id, 10)) throw new ApiRequestError(429, 'Rate limit exceeded: maximum 10 API requests per second') } else { const now = Date.now(); const recent = (apiRateLimits.get(record.id) ?? []).filter((timestamp) => now - timestamp < 1000); if (recent.length >= 10) throw new ApiRequestError(429, 'Rate limit exceeded: maximum 10 API requests per second'); recent.push(now); apiRateLimits.set(record.id, recent) }
  return { workspaceId: record.workspaceId, keyId: record.id }
}

export async function handler(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method === 'OPTIONS') return sendJson(response, 204, {})
  const url = new URL(request.url ?? '/', `http://localhost:${port}`)

  if (request.method === 'GET' && url.pathname === '/metrics') {
    response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' })
    response.end(observability.prometheus())
    return
  }

  if (request.method === 'GET' && url.pathname === '/healthz') return sendJson(response, 200, { status: 'ok', service: 'post-bridge-api', version: process.env.npm_package_version ?? '0.1.0', time: new Date().toISOString() })
  if (request.method === 'GET' && url.pathname === '/readyz') {
    try {
      if (store instanceof PostgresStore) await store.pool.query('select 1')
      return sendJson(response, 200, { status: 'ready', database: store instanceof PostgresStore ? 'postgres' : 'in-memory', migrations: store instanceof PostgresStore ? 'applied-at-startup' : 'not-required', time: new Date().toISOString() })
    } catch (error) { return sendJson(response, 503, { status: 'not_ready', error: error instanceof Error ? error.message : 'Database unavailable' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/auth/demo') {
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_AUTH !== '1') return sendJson(response, 404, { error: 'Demo authentication is disabled' })
    const body = await readJson(request)
    const result = await auth.createDemoSession(body.email)
    return sendJson(response, 200, result)
  }

  if (request.method === 'GET' && url.pathname === '/api/auth/google/start') {
    try { return sendJson(response, 200, await auth.beginGoogleSignIn()) } catch (error) { return sendJson(response, 503, { error: error instanceof Error ? error.message : 'Google OAuth is unavailable' }) }
  }

  if (request.method === 'GET' && url.pathname === '/api/auth/google/callback') {
    try { const code = url.searchParams.get('code'); const state = url.searchParams.get('state'); if (!code || !state) return sendJson(response, 400, { error: 'Google OAuth code and state are required' }); const session = await auth.completeGoogleSignIn(code, state); const token = await auth.issueSession(session); return redirect(response, `${process.env.APP_ORIGIN ?? 'http://localhost:5173'}/app#auth_token=${encodeURIComponent(token)}`) } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Google sign-in failed' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/auth/email/request') {
    try { const body = await readJson(request); await verifyTurnstile(request, body.turnstileToken); return sendJson(response, 200, { message: 'If the address is eligible, a sign-in code has been sent.', ...(await auth.sendEmailCode(body.email)) }) } catch (error) { return sendJson(response, error instanceof ApiRequestError ? error.status : 400, { error: error instanceof Error ? error.message : 'Could not send email code' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/auth/email/verify') {
    try { const body = await readJson(request); await verifyTurnstile(request, body.turnstileToken); const session = await auth.verifyEmailCode(body.email, body.code); const token = await auth.issueSession(session); return sendJson(response, 200, { token, session }) } catch (error) { return sendJson(response, error instanceof ApiRequestError ? error.status : 401, { error: error instanceof Error ? error.message : 'Could not verify email code' }) }
  }

  if (request.method === 'POST' && (url.pathname === '/api/auth/password/register' || url.pathname === '/api/auth/password/login')) {
    try {
      const body = await readJson(request)
      await verifyTurnstile(request, body.turnstileToken)
      const session = url.pathname.endsWith('/register') ? await auth.registerPassword(body.email, body.password, body.displayName) : await auth.signInPassword(body.email, body.password)
      const token = await auth.issueSession(session)
      return sendJson(response, 200, { token, session })
    } catch (error) { return sendJson(response, error instanceof ApiRequestError ? error.status : 401, { error: error instanceof Error ? error.message : 'Password authentication failed' }) }
  }

  if (request.method === 'POST' && (url.pathname === '/api/auth/password/reset/request' || url.pathname === '/api/auth/password/reset/confirm')) {
    try {
      const body = await readJson(request)
      await verifyTurnstile(request, body.turnstileToken)
      if (url.pathname.endsWith('/request')) return sendJson(response, 200, { message: 'If the address has a password account, a reset code has been sent.', ...(await auth.requestPasswordReset(body.email)) })
      await auth.resetPassword(body.email, body.code, body.password)
      return sendJson(response, 200, { message: 'Password reset successfully. You can now sign in.' })
    } catch (error) { return sendJson(response, error instanceof ApiRequestError ? error.status : 400, { error: error instanceof Error ? error.message : 'Could not reset password' }) }
  }

  if (request.method === 'GET' && url.pathname === '/api/auth/session') {
    try { return sendJson(response, 200, { session: await requireSession(request) }) } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Unauthenticated' }) }
  }

  if (url.pathname === '/api/workspaces') {
    try {
      const session = await requireSession(request)
      if (request.method === 'GET') {
        if (store instanceof PostgresStore) {
          const result = await store.pool.query<{ id: string; name: string; timezone: string }>('select id, name, timezone from workspace where id = any($1::text[]) order by created_at asc', [session.workspaceIds])
          return sendJson(response, 200, { workspaces: result.rows })
        }
        return sendJson(response, 200, { workspaces: session.workspaceIds.map((id) => ({ id, name: id === 'demo-workspace' ? 'Sajilo Studio' : 'Personal Workspace', timezone: 'Asia/Kathmandu' })) })
      }
      if (request.method === 'POST') {
        const body = await readJson(request) as { name?: unknown; timezone?: unknown }
        const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : 'New Workspace'
        const timezone = typeof body.timezone === 'string' && body.timezone.trim() ? body.timezone.trim() : 'Asia/Kathmandu'
        const workspaceId = `ws-${randomBytes(8).toString('hex')}`
        if (store instanceof PostgresStore) {
          await store.pool.query('insert into workspace (id, owner_id, name, timezone) values ($1, $2, $3, $4)', [workspaceId, session.user.id, name, timezone])
          await store.pool.query('insert into workspace_member (workspace_id, user_id, email, display_name, role, status, joined_at) values ($1, $2, $3, $4, \'owner\', \'active\', now()) on conflict do nothing', [workspaceId, session.user.id, session.user.email, session.user.displayName])
        }
        if (!session.workspaceIds.includes(workspaceId)) session.workspaceIds.push(workspaceId)
        return sendJson(response, 201, { workspace: { id: workspaceId, name, timezone } })
      }
      return sendJson(response, 405, { error: 'Method not allowed' })
    } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Could not manage workspaces' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/auth/logout') {
    const token = bearerToken(request)
    if (token) await auth.revokeSession(token)
    return sendJson(response, 204, {})
  }

  if (url.pathname === '/api/account/deletion-request') {
    try {
      const session = await requireSession(request)
      if (request.method === 'GET') return sendJson(response, 200, { request: await getDeletionRequest(session.user.id) })
      if (request.method === 'POST') return sendJson(response, 202, { request: await createDeletionRequest(session.user.id, session.workspaceIds[0]), message: 'Deletion scheduled. Your workspace data will be purged within 30 days unless cancelled.' })
      if (request.method === 'DELETE') return sendJson(response, 200, { cancelled: await cancelDeletionRequest(session.user.id) })
      return sendJson(response, 405, { error: 'Method not allowed' })
    } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Could not manage deletion request' }) }
  }

  if (request.method === 'GET' && url.pathname === '/api/billing') {
    try { const session = await requireSession(request); const subscription = await subscriptionFor(session.workspaceIds[0]); return sendJson(response, 200, { subscription, plans: PLANS, accountLimit: accountLimitMessage(subscription) }) } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Unauthenticated' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/billing/checkout') {
    try { const session = await requireSession(request); const body = await readJson(request); return sendJson(response, 200, await createStripeCheckout({ workspaceId: session.workspaceIds[0], plan: body.plan, interval: body.interval })) } catch (error) { return sendJson(response, 503, { error: error instanceof Error ? error.message : 'Billing is unavailable' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/billing/portal') {
    try { const session = await requireSession(request); const subscription = await subscriptionFor(session.workspaceIds[0]); if (!subscription.stripeCustomerId) return sendJson(response, 409, { error: 'No Stripe customer is attached to this workspace yet' }); return sendJson(response, 200, await createStripePortalSession(subscription.stripeCustomerId)) } catch (error) { return sendJson(response, 503, { error: error instanceof Error ? error.message : 'Billing portal is unavailable' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/billing/webhook') {
    try {
      const payload = await readRaw(request)
      const secret = process.env.STRIPE_WEBHOOK_SECRET
      if (!secret) return sendJson(response, 503, { error: 'Stripe webhook secret is not configured' })
      verifyStripeWebhookSignature(payload, String(request.headers['stripe-signature'] ?? ''), secret)
      const event = JSON.parse(payload)
      if (['checkout.session.completed', 'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.payment_failed'].includes(event.type)) {
        const subscription = subscriptionFromStripeEvent(event)
        if (subscription) await saveSubscription(subscription)
      }
      return sendJson(response, 200, { received: true })
    } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Invalid Stripe webhook' }) }
  }

  if (request.method === 'GET' && url.pathname === '/api/team') {
    try { const session = await requireSession(request); return sendJson(response, 200, { members: await teams.list(session.workspaceIds[0]) }) } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Unauthenticated' }) }
  }

  if (request.method === 'GET' && url.pathname === '/api/analytics') {
    try { const session = await requireSession(request); const provider = url.searchParams.get('provider') as Provider | null; return sendJson(response, 200, { records: await analytics.list(session.workspaceIds[0], { provider: provider ?? undefined, accountId: url.searchParams.get('accountId') ?? undefined, from: url.searchParams.get('from') ?? undefined, to: url.searchParams.get('to') ?? undefined }) }) } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Unauthenticated' }) }
  }

  if (request.method === 'GET' && url.pathname === '/api/groups') {
    try { const session = await requireSession(request); return sendJson(response, 200, { groups: await groupService.list(session.workspaceIds[0]) }) } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Unauthenticated' }) }
  }

  if (url.pathname === '/api/recurring-schedules') {
    try {
      const session = await requireSession(request)
      const workspaceId = session.workspaceIds[0]
      if (request.method === 'GET') return sendJson(response, 200, { schedules: await recurringSchedules.list(workspaceId) })
      if (request.method === 'POST') {
        const body = await readJson(request)
        const schedule = await recurringSchedules.create({
          workspaceId,
          authorId: session.user.id,
          template: { caption: body.caption ?? '', assets: body.assets, assetIds: body.assetIds, destinations: body.destinations ?? [] },
          frequency: body.frequency,
          interval: Number(body.interval ?? 1),
          nextRunAt: body.nextRunAt,
          active: body.active !== false,
        })
        return sendJson(response, 201, { schedule })
      }
      return sendJson(response, 405, { error: 'Method not allowed' })
    } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not manage recurring schedules' }) }
  }

  const recurringScheduleMatch = url.pathname.match(/^\/api\/recurring-schedules\/([^/]+)$/)
  if (recurringScheduleMatch) {
    try {
      const session = await requireSession(request)
      const workspaceId = session.workspaceIds[0]
      if (request.method === 'GET') {
        const schedule = await recurringSchedules.get(recurringScheduleMatch[1], workspaceId)
        return schedule ? sendJson(response, 200, { schedule }) : sendJson(response, 404, { error: 'Recurring schedule not found' })
      }
      if (request.method === 'PATCH') {
        const body = await readJson(request)
        const schedule = await recurringSchedules.update(recurringScheduleMatch[1], workspaceId, { template: body.template, frequency: body.frequency, interval: body.interval === undefined ? undefined : Number(body.interval), nextRunAt: body.nextRunAt, active: body.active })
        return schedule ? sendJson(response, 200, { schedule }) : sendJson(response, 404, { error: 'Recurring schedule not found' })
      }
      if (request.method === 'DELETE') return await recurringSchedules.remove(recurringScheduleMatch[1], workspaceId) ? sendJson(response, 204, {}) : sendJson(response, 404, { error: 'Recurring schedule not found' })
      return sendJson(response, 405, { error: 'Method not allowed' })
    } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not manage recurring schedule' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/groups') {
    try { const session = await requireSession(request); const body = await readJson(request); return sendJson(response, 201, { group: await groupService.create(session.workspaceIds[0], body.name, body.connectionIds ?? []) }) } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not create account group' }) }
  }

  const groupMatch = url.pathname.match(/^\/api\/groups\/([^/]+)$/)
  if (request.method === 'DELETE' && groupMatch) {
    try { const session = await requireSession(request); const deleted = await groupService.remove(session.workspaceIds[0], groupMatch[1]); return deleted ? sendJson(response, 204, {}) : sendJson(response, 404, { error: 'Account group not found' }) } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not delete account group' }) }
  }

  if (request.method === 'GET' && url.pathname === '/api/keys') {
    try { const session = await requireSession(request); return sendJson(response, 200, { keys: await apiKeys.list(session.workspaceIds[0]) }) } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Unauthenticated' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/keys') {
    try { const session = await requireSession(request); const body = await readJson(request); const created = await apiKeys.create(session.workspaceIds[0], body.name ?? 'Unnamed key', body.scopes); return sendJson(response, 201, { key: created.record, plaintextKey: created.plaintextKey }) } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not create API key' }) }
  }

  const keyMatch = url.pathname.match(/^\/api\/keys\/([^/]+)$/)
  if (request.method === 'DELETE' && keyMatch) {
    try { const session = await requireSession(request); await apiKeys.revoke(session.workspaceIds[0], keyMatch[1]); return sendJson(response, 204, {}) } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not revoke API key' }) }
  }

  if (url.pathname.startsWith('/v1/')) {
    try {
      const access = await requireApiKey(request, url.pathname === '/v1/analytics' || url.pathname === '/v1/analytics/sync' ? 'analytics' : ['POST', 'PATCH', 'DELETE'].includes(request.method ?? '') ? 'write' : 'read')
      if (request.method === 'GET' && url.pathname === '/v1/models') return sendJson(response, 200, { data: [{ id: 'post-bridge-v1', object: 'model', capabilities: ['posts', 'media', 'analytics'] }] })
      if (request.method === 'POST' && url.pathname === '/v1/ai/caption') { const body = await readJson(request) as { prompt?: unknown; language?: unknown; tone?: unknown; platform?: unknown }; return sendJson(response, 200, await ai.generateCaption({ workspaceId: access.workspaceId, prompt: typeof body.prompt === 'string' ? body.prompt : '', language: typeof body.language === 'string' ? body.language : undefined, tone: typeof body.tone === 'string' ? body.tone : undefined, platform: typeof body.platform === 'string' ? body.platform : undefined })) }
      if (request.method === 'GET' && url.pathname === '/v1/social-accounts') return sendJson(response, 200, { data: await store.listConnections(access.workspaceId) })
      if (request.method === 'GET' && url.pathname === '/v1/account-groups') return sendJson(response, 200, { data: await groupService.list(access.workspaceId) })
      if (request.method === 'POST' && url.pathname === '/v1/account-groups') { const body = await readJson(request); return sendJson(response, 201, { data: await groupService.create(access.workspaceId, body.name, body.connectionIds ?? []) }) }
      if (request.method === 'GET' && url.pathname === '/v1/analytics') return sendJson(response, 200, { data: await analytics.list(access.workspaceId, { provider: (url.searchParams.get('provider') as Provider | null) ?? undefined, accountId: url.searchParams.get('accountId') ?? undefined, from: url.searchParams.get('from') ?? undefined, to: url.searchParams.get('to') ?? undefined }) })
      if (request.method === 'POST' && url.pathname === '/v1/analytics/sync') { const body = await readJson(request); const connections = (await store.listConnections(access.workspaceId)).filter((connection) => connection.provider === body.provider); const accountIds = body.accountId ? connections.filter((connection) => connection.id === body.accountId).map((connection) => connection.id) : connections.map((connection) => connection.id); if (body.accountId && accountIds.length === 0) throw new ApiRequestError(404, 'Analytics account not found in this workspace'); return sendJson(response, 200, { data: await analytics.sync(access.workspaceId, body.provider, accountIds) }) }
      if (request.method === 'POST' && url.pathname === '/v1/posts/bulk') {
        const body = await readJson(request) as { posts?: Array<Partial<CreatePostInput>> }
        if (!Array.isArray(body.posts) || body.posts.length === 0 || body.posts.length > 100) throw new ApiRequestError(400, 'posts must contain between 1 and 100 items')
        const data: CreatePostInput[] = []
        const errors: Array<{ index: number; error: string }> = []
        for (const [index, input] of body.posts.entries()) {
          try {
            if (!Array.isArray(input.destinations)) throw new Error('destinations are required')
            await enforceFreePostQuota(access.workspaceId, input.destinations.length)
            if (!input.isDraft) await enforcePublishingEntitlement(access.workspaceId)
            await enforcePostCreationRateLimit(access.workspaceId, input.destinations)
            const post = await postService.create({ ...input, workspaceId: access.workspaceId, authorId: access.keyId, source: 'api', caption: input.caption ?? '', destinations: input.destinations } as CreatePostInput)
            if (!post.isDraft && !post.scheduledFor) for (const destination of post.destinations) await postService.publishDestination(post.id, destination.id)
            const result = await store.getById(post.id)
            if (result) data.push(result)
          } catch (error) { errors.push({ index, error: error instanceof Error ? error.message : 'Could not create post' }) }
        }
        return sendJson(response, errors.length ? 207 : 201, { data, errors, summary: { requested: body.posts.length, created: data.length, failed: errors.length } })
      }
      if (request.method === 'POST' && url.pathname === '/v1/media/upload-url') { const body = await readJson(request); const signedUpload = await media.createSignedUpload({ workspaceId: access.workspaceId, fileName: body.fileName, mimeType: body.mimeType, byteSize: Number(body.byteSize) }, publicApiOrigin); return sendJson(response, 200, signedUpload) }
      if (request.method === 'GET' && url.pathname === '/v1/media') return sendJson(response, 200, { data: await media.list(access.workspaceId) })
      const mediaMatch = url.pathname.match(/^\/v1\/media\/([^/]+)$/)
      if (request.method === 'POST' && mediaMatch && media.finalizeExternalUpload) { await media.finalizeExternalUpload(mediaMatch[1], access.workspaceId); return sendJson(response, 200, { assetId: mediaMatch[1], status: 'uploaded' }) }
      if (request.method === 'DELETE' && mediaMatch) return await media.delete(access.workspaceId, mediaMatch[1]) ? sendJson(response, 204, {}) : sendJson(response, 404, { error: 'Media asset not found' })
      if (request.method === 'PUT' && mediaMatch) { const body = await readJson(request); if (typeof body.base64 !== 'string') return sendJson(response, 400, { error: 'base64 is required' }); await media.completeUpload(mediaMatch[1], Buffer.from(body.base64, 'base64'), typeof body.uploadToken === 'string' ? body.uploadToken : undefined, access.workspaceId); return sendJson(response, 200, { assetId: mediaMatch[1], status: 'uploaded' }) }
      if (request.method === 'POST' && url.pathname === '/v1/social-accounts/connect-link') { const body = await readJson(request); const token = randomBytes(24).toString('base64url'); const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(); await saveConnectLink(token, { workspaceId: access.workspaceId, expiresAt, externalReference: body.externalReference, provider: body.provider }); return sendJson(response, 201, { token, url: `${url.origin}/connect/${token}`, expiresAt, externalReference: body.externalReference }) }
      const developerPostMatch = url.pathname.match(/^\/v1\/posts\/([^/]+)$/)
      if (developerPostMatch && request.method === 'GET') { const post = await store.getById(developerPostMatch[1]); if (!post || post.workspaceId !== access.workspaceId) return sendJson(response, 404, { error: 'Post not found' }); return sendJson(response, 200, { data: post }) }
      if (developerPostMatch && request.method === 'PATCH') { const body = await readJson(request); const post = await postService.updatePost(developerPostMatch[1], access.workspaceId, { caption: body.caption, scheduledFor: body.scheduledFor, isDraft: body.isDraft }); if (!post) return sendJson(response, 404, { error: 'Post not found' }); return sendJson(response, 200, { data: post }) }
      if (developerPostMatch && request.method === 'DELETE') { const deleted = await postService.deletePost(developerPostMatch[1], access.workspaceId); return deleted ? sendJson(response, 204, {}) : sendJson(response, 404, { error: 'Post not found' }) }
      if (request.method === 'GET' && url.pathname === '/v1/posts') {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 100)
        const offset = Math.max(Number(url.searchParams.get('offset') ?? 0) || 0, 0)
        const data = await store.list(access.workspaceId, { status: (url.searchParams.get('status') as import('@post-bridge/domain').Post['status'] | null) ?? undefined, limit, offset })
        return sendJson(response, 200, { data, pagination: { limit, offset, nextOffset: data.length === limit ? offset + limit : null } })
      }
      if (request.method === 'POST' && url.pathname === '/v1/posts') {
        const body = await readJson(request) as CreatePostInput
        const idempotencyKey = request.headers['idempotency-key']
        if (Array.isArray(idempotencyKey) || (idempotencyKey && (idempotencyKey.length < 8 || idempotencyKey.length > 255))) throw new ApiRequestError(400, 'Idempotency-Key must be a single value between 8 and 255 characters')
        const fingerprint = idempotencyFingerprint(body)
        if (idempotencyKey) {
          const existing = await findApiIdempotency(access.workspaceId, access.keyId, idempotencyKey)
          if (existing) {
            if (existing.fingerprint !== fingerprint) throw new ApiRequestError(409, 'Idempotency-Key was already used with a different request body')
            const existingPost = await store.getById(existing.postId)
            if (existingPost) return sendJson(response, 200, { data: existingPost, idempotentReplay: true })
          }
        }
        await enforceFreePostQuota(access.workspaceId, (body.destinations ?? []).length)
        if (!body.isDraft) await enforcePublishingEntitlement(access.workspaceId)
        await enforcePostCreationRateLimit(access.workspaceId, body.destinations ?? [])
        const post = await postService.create({ ...body, workspaceId: access.workspaceId, authorId: access.keyId, source: 'api' })
        if (idempotencyKey) {
          const claimed = await saveApiIdempotency(access.workspaceId, access.keyId, idempotencyKey, { fingerprint, postId: post.id })
          if (!claimed) {
            const existing = await findApiIdempotency(access.workspaceId, access.keyId, idempotencyKey)
            await postService.deletePost(post.id, access.workspaceId)
            if (existing) {
              const existingPost = await store.getById(existing.postId)
              if (existingPost) return sendJson(response, 200, { data: existingPost, idempotentReplay: true })
            }
            throw new ApiRequestError(409, 'Could not claim Idempotency-Key; please retry')
          }
        }
        if (!post.isDraft && !post.scheduledFor) for (const destination of post.destinations) await postService.publishDestination(post.id, destination.id)
        return sendJson(response, 201, { data: await store.getById(post.id) })
      }
      return sendJson(response, 404, { error: 'Developer route not found' })
    } catch (error) { return sendJson(response, error instanceof ApiRequestError ? error.status : 500, { error: error instanceof Error ? error.message : 'Developer API request failed' }) }
  }

  const connectStart = url.pathname.match(/^\/api\/connect-links\/([^/]+)\/start$/)
  if (request.method === 'POST' && connectStart) {
    try {
      const linkToken = connectStart[1]
      const link = await getConnectLink(linkToken)
      if (!link || Date.parse(link.expiresAt) <= Date.now()) return sendJson(response, 410, { error: 'Connect link is expired or invalid' })
      if (link.usedAt) return sendJson(response, 409, { error: 'Connect link has already been used' })
      const body = await readJson(request)
      const provider = (body.provider ?? link.provider) as Extract<Provider, 'facebook' | 'instagram'>
      if (provider !== 'facebook' && provider !== 'instagram') return sendJson(response, 400, { error: 'Connect links currently support Facebook and Instagram' })
      const oauthProvider = providers.get(provider)
      if (!oauthProvider) return sendJson(response, 503, { error: `${provider} OAuth is not configured` })
      const oauth = await oauthProvider.startOAuth({ workspaceId: link.workspaceId, redirectUri: process.env.META_REDIRECT_URI ?? `${publicApiOrigin}/api/oauth/${provider}/callback` })
      connectLinkStates.set(oauth.state, linkToken)
      await persistOAuthState(oauth.state, { workspaceId: link.workspaceId, provider, expiresAt: Date.now() + 10 * 60 * 1000, connectLinkToken: store instanceof PostgresStore ? undefined : linkToken, connectLinkTokenHash: link.tokenHash, metadata: oauth.metadata })
      return sendJson(response, 200, { ...oauth, linkToken, provider })
    } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not start external connection' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/analytics/sync') {
    try { const session = await requireSession(request); const body = await readJson(request); const connections = (await store.listConnections(session.workspaceIds[0])).filter((connection) => connection.provider === body.provider); return sendJson(response, 200, { records: await analytics.sync(session.workspaceIds[0], body.provider, connections.map((connection) => connection.id)) }) } catch (error) { return sendJson(response, 429, { error: error instanceof Error ? error.message : 'Analytics sync failed' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/support') {
    try {
      const session = await requireSession(request)
      const body = await readJson(request) as { subject?: unknown; message?: unknown }
      const subject = typeof body.subject === 'string' ? body.subject.trim().slice(0, 120) : ''
      const message = typeof body.message === 'string' ? body.message.trim().slice(0, 4000) : ''
      if (subject.length < 3 || message.length < 10) return sendJson(response, 400, { error: 'Add a subject and a message of at least 10 characters' })
      const now = Date.now(); const recent = (supportRequestTimes.get(session.user.id) ?? []).filter((timestamp) => now - timestamp < 60 * 60 * 1000)
      if (recent.length >= 5) return sendJson(response, 429, { error: 'Support request limit reached; please try again later' })
      recent.push(now); supportRequestTimes.set(session.user.id, recent)
      await emailSender.send({ to: process.env.SUPPORT_EMAIL?.trim() || 'support@sajilo.studio', ...supportRequestEmail({ email: session.user.email, workspaceId: session.workspaceIds[0], subject, message }) })
      return sendJson(response, 202, { accepted: true, message: 'Support request sent. We will reply by email.' })
    } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not send support request' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/ai/caption') {
    try {
      const session = await requireSession(request)
      const body = await readJson(request) as { prompt?: unknown; language?: unknown; tone?: unknown; platform?: unknown }
      const result = await ai.generateCaption({ workspaceId: session.workspaceIds[0], prompt: typeof body.prompt === 'string' ? body.prompt : '', language: typeof body.language === 'string' ? body.language : undefined, tone: typeof body.tone === 'string' ? body.tone : undefined, platform: typeof body.platform === 'string' ? body.platform : undefined })
      return sendJson(response, 200, result)
    } catch (error) { return sendJson(response, error instanceof ApiRequestError ? error.status : 400, { error: error instanceof Error ? error.message : 'Could not generate caption' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/team/invite') {
    try {
      const session = await requireSession(request); const body = await readJson(request); const result = await teams.invite(await subscriptionFor(session.workspaceIds[0]), body)
      const inviteUrl = `${process.env.APP_ORIGIN ?? 'http://localhost:5173'}/team/accept?token=${encodeURIComponent(result.inviteToken)}`
      await emailSender.send({ to: result.member.email, ...teamInvitationEmail(inviteUrl, session.user.displayName) })
      return sendJson(response, 201, { member: result.member, inviteToken: result.inviteToken, inviteUrl })
    } catch (error) { return sendJson(response, 403, { error: error instanceof Error ? error.message : 'Could not invite member' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/team/invitations/accept') {
    try { const session = await requireSession(request); const body = await readJson(request); const member = await teams.accept(body.token, session.user); return sendJson(response, 200, { member }) } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not accept invitation' }) }
  }

  const teamMemberMatch = url.pathname.match(/^\/api\/team\/members\/([^/]+)$/)
  if (request.method === 'DELETE' && teamMemberMatch) {
    try { const session = await requireSession(request); await teams.remove(await subscriptionFor(session.workspaceIds[0]), teamMemberMatch[1]); return sendJson(response, 204, {}) } catch (error) { return sendJson(response, 403, { error: error instanceof Error ? error.message : 'Could not remove member' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/connections/bluesky') {
    try {
      const session = await requireSession(request)
      if (!providers.has('bluesky')) return sendJson(response, 503, { error: 'Bluesky is disabled; set BLUESKY_ENABLED=1 before accepting connections' })
      const body = await readJson(request)
      if (typeof body.identifier !== 'string' || typeof body.appPassword !== 'string') return sendJson(response, 400, { error: 'identifier and appPassword are required' })
      const workspaceId = session.workspaceIds[0]
      const subscription = await subscriptionFor(workspaceId)
      const existingConnections = await store.listConnections(workspaceId)
      if (!canConnectAccount(subscription, existingConnections.length)) return sendJson(response, 409, { error: accountLimitMessage(subscription) })
      const connection = await bluesky.authenticate(workspaceId, body.identifier, body.appPassword, typeof body.serviceUrl === 'string' ? body.serviceUrl : undefined)
      await store.saveConnection(connection)
      return sendJson(response, 201, { connection: { ...connection, credentials: undefined } })
    } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not connect Bluesky account' }) }
  }

  const oauthStart = url.pathname.match(/^\/api\/oauth\/(facebook|instagram|youtube|tiktok|linkedin|pinterest|threads|google-business|x)\/start$/)
  if (request.method === 'GET' && oauthStart) {
    try {
      const session = await requireSession(request)
      const providerName = oauthStart[1] as Provider
      const provider = providers.get(providerName)
      if (!provider) return sendJson(response, 503, { error: `${providerName} OAuth is not configured` })
      const oauth = await provider.startOAuth({ workspaceId: session.workspaceIds[0], redirectUri: providerName === 'youtube' ? process.env.YOUTUBE_REDIRECT_URI! : providerName === 'tiktok' ? process.env.TIKTOK_REDIRECT_URI! : providerName === 'linkedin' ? process.env.LINKEDIN_REDIRECT_URI! : providerName === 'pinterest' ? process.env.PINTEREST_REDIRECT_URI! : providerName === 'threads' ? process.env.THREADS_REDIRECT_URI! : providerName === 'google-business' ? process.env.GOOGLE_BUSINESS_REDIRECT_URI! : providerName === 'x' ? process.env.X_REDIRECT_URI! : process.env.META_REDIRECT_URI! })
      await persistOAuthState(oauth.state, { workspaceId: session.workspaceIds[0], provider: providerName, expiresAt: Date.now() + 10 * 60 * 1000, metadata: oauth.metadata })
      return sendJson(response, 200, oauth)
    } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not start OAuth' }) }
  }

  const oauthCallback = url.pathname.match(/^\/api\/oauth\/(facebook|instagram|youtube|tiktok|linkedin|pinterest|threads|google-business|x)\/callback$/)
  if (request.method === 'GET' && oauthCallback) {
    try {
      const code = url.searchParams.get('code')
      const state = url.searchParams.get('state')
      if (!code || !state) return sendJson(response, 400, { error: 'OAuth code and state are required' })
      const providerName = oauthCallback[1] as Provider
      const oauthState = await consumeOAuthState(state, providerName)
      if (!oauthState) {
        return sendJson(response, 400, { error: 'OAuth state is invalid, expired, or already used' })
      }
      const provider = providers.get(providerName)
      if (!provider) return sendJson(response, 503, { error: `${providerName} OAuth is not configured` })
      const connection = await provider.exchangeOAuthCode({ code, state, metadata: oauthState.metadata })
      // The validated server-side OAuth state is authoritative for tenancy;
      // never trust a workspace identifier returned or encoded by a provider adapter.
      connection.workspaceId = oauthState.workspaceId
      const connectLinkToken = oauthState.connectLinkToken ?? connectLinkStates.get(state)
      const connectLink = oauthState.connectLinkTokenHash ? await getConnectLink(oauthState.connectLinkTokenHash, true) : connectLinkToken ? await getConnectLink(connectLinkToken) : null
      const hasConnectLink = Boolean(connectLinkToken || oauthState.connectLinkTokenHash)
      if (hasConnectLink && (!connectLink || connectLink.usedAt || Date.parse(connectLink.expiresAt) <= Date.now())) return sendJson(response, 410, { error: 'Connect link is expired or already used' })
      const subscription = await subscriptionFor(connection.workspaceId)
      const existingConnections = await store.listConnections(connection.workspaceId)
      if (!canConnectAccount(subscription, existingConnections.length)) return sendJson(response, 409, { error: accountLimitMessage(subscription) })
      if (connectLink) connection.externalReference = connectLink.externalReference
      await store.saveConnection(connection)
      if (connectLink && (connectLinkToken || oauthState.connectLinkTokenHash)) { await markConnectLinkUsed(oauthState.connectLinkTokenHash ?? connectLinkToken!, Boolean(oauthState.connectLinkTokenHash)); connectLinkStates.delete(state) }
      if (request.headers.accept?.includes('text/html')) return redirect(response, `${allowedOrigin}/app?connected=${encodeURIComponent(providerName)}`)
      return sendJson(response, 200, { connection: { ...connection, credentials: undefined } })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'OAuth callback failed'
      if (request.headers.accept?.includes('text/html')) return redirect(response, `${allowedOrigin}/app?oauth_error=${encodeURIComponent(message)}`)
      return sendJson(response, 400, { error: message })
    }
  }

  if (request.method === 'GET' && url.pathname === '/api/demo') {
    try { await requireSession(request) } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Unauthenticated' }) }
    const session = await requireSession(request)
    return sendJson(response, 200, { workspace: { id: session.workspaceIds[0], name: 'Sajilo Studio', timezone: 'Asia/Kathmandu' }, connections: await store.listConnections(session.workspaceIds[0]) })
  }

  if (request.method === 'GET' && url.pathname === '/api/connections') {
    try { const session = await requireSession(request); return sendJson(response, 200, { connections: await store.listConnections(session.workspaceIds[0]) }) } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Unauthenticated' }) }
  }

  const connectionMatch = url.pathname.match(/^\/api\/connections\/([^/]+)$/)
  if (request.method === 'DELETE' && connectionMatch) {
    try { const session = await requireSession(request); const deleted = await store.deleteConnection(connectionMatch[1], session.workspaceIds[0]); return deleted ? sendJson(response, 204, {}) : sendJson(response, 404, { error: 'Connection not found' }) } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not disconnect account' }) }
  }

  if (request.method === 'GET' && url.pathname === '/api/posts') {
    try {
      const session = await requireSession(request)
      const status = url.searchParams.get('status') as import('@post-bridge/domain').Post['status'] | null
      const posts = await store.list(session.workspaceIds[0], { status: status ?? undefined, from: url.searchParams.get('from') ?? undefined, to: url.searchParams.get('to') ?? undefined })
      return sendJson(response, 200, { posts })
    } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Unauthenticated' }) }
  }

  const postMatch = url.pathname.match(/^\/api\/posts\/([^/]+)$/)
  if (postMatch && request.method === 'GET') {
    try { const session = await requireSession(request); const post = await store.getById(postMatch[1]); if (!post || post.workspaceId !== session.workspaceIds[0]) return sendJson(response, 404, { error: 'Post not found' }); return sendJson(response, 200, { post }) } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Unauthenticated' }) }
  }

  if (postMatch && request.method === 'PATCH') {
    try { const session = await requireSession(request); const body = await readJson(request); const post = await postService.updatePost(postMatch[1], session.workspaceIds[0], { caption: body.caption, scheduledFor: body.scheduledFor, isDraft: body.isDraft }); if (!post) return sendJson(response, 404, { error: 'Post not found' }); return sendJson(response, 200, { post }) } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not update post' }) }
  }

  if (postMatch && request.method === 'DELETE') {
    try { const session = await requireSession(request); const deleted = await postService.deletePost(postMatch[1], session.workspaceIds[0]); return deleted ? sendJson(response, 204, {}) : sendJson(response, 404, { error: 'Post not found' }) } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not delete post' }) }
  }

  const cancelMatch = url.pathname.match(/^\/api\/posts\/([^/]+)\/cancel$/)
  if (cancelMatch && request.method === 'POST') {
    try { const session = await requireSession(request); const post = await postService.cancelPost(cancelMatch[1], session.workspaceIds[0]); if (!post) return sendJson(response, 404, { error: 'Post not found' }); return sendJson(response, 200, { post }) } catch (error) { return sendJson(response, error instanceof Error && error.message.includes('Published') ? 409 : 400, { error: error instanceof Error ? error.message : 'Could not cancel post' }) }
  }

  const retryMatch = url.pathname.match(/^\/api\/posts\/([^/]+)\/destinations\/([^/]+)\/retry$/)
  if (retryMatch && request.method === 'POST') {
    try { const session = await requireSession(request); const post = await store.getById(retryMatch[1]); if (!post || post.workspaceId !== session.workspaceIds[0]) return sendJson(response, 404, { error: 'Post not found' }); await enforcePublishingEntitlement(session.workspaceIds[0]); const destination = post.destinations.find((item) => item.id === retryMatch[2]); if (!destination) return sendJson(response, 404, { error: 'Destination not found' }); if (destination.status !== 'failed') return sendJson(response, 409, { error: 'Only failed destinations can be retried' }); await store.updateDestination(destination.id, { status: 'pending', errorCode: undefined, errorMessage: undefined }); await postService.publishDestination(post.id, destination.id); return sendJson(response, 200, { post: await store.getById(post.id) }) } catch (error) { return sendJson(response, error instanceof ApiRequestError ? error.status : 400, { error: error instanceof Error ? error.message : 'Could not retry destination' }) }
  }

  if (request.method === 'POST' && url.pathname === '/api/posts') {
    try {
      const session = await requireSession(request)
      const body = await readJson(request) as CreatePostInput
      await enforceFreePostQuota(session.workspaceIds[0], (body.destinations ?? []).length)
      if (!body.isDraft) await enforcePublishingEntitlement(session.workspaceIds[0])
      await enforcePostCreationRateLimit(session.workspaceIds[0], body.destinations ?? [])
      const post = await postService.create({ ...body, workspaceId: session.workspaceIds[0], authorId: session.user.id, source: 'dashboard' })
      if (!post.isDraft && !post.scheduledFor) {
        for (const destination of post.destinations) await postService.publishDestination(post.id, destination.id)
      }
      return sendJson(response, 201, { post: await store.getById(post.id) })
    } catch (error) {
      return sendJson(response, error instanceof ApiRequestError ? error.status : 400, { error: error instanceof Error ? error.message : 'Could not create post' })
    }
  }

  if (request.method === 'POST' && url.pathname === '/api/posts/bulk') {
    try {
      const session = await requireSession(request)
      const body = await readJson(request) as { posts?: Array<Partial<CreatePostInput>> }
      if (!Array.isArray(body.posts) || body.posts.length === 0 || body.posts.length > 100) throw new ApiRequestError(400, 'posts must contain between 1 and 100 items')
      const data: import('@post-bridge/domain').Post[] = []; const errors: Array<{ index: number; error: string }> = []
      for (const [index, input] of body.posts.entries()) {
        try {
          if (!Array.isArray(input.destinations)) throw new Error('destinations are required')
          await enforceFreePostQuota(session.workspaceIds[0], input.destinations.length)
          if (!input.isDraft) await enforcePublishingEntitlement(session.workspaceIds[0])
          await enforcePostCreationRateLimit(session.workspaceIds[0], input.destinations)
          const post = await postService.create({ ...input, workspaceId: session.workspaceIds[0], authorId: session.user.id, source: 'dashboard', caption: input.caption ?? '', destinations: input.destinations } as CreatePostInput)
          if (!post.isDraft && !post.scheduledFor) for (const destination of post.destinations) await postService.publishDestination(post.id, destination.id)
          const result = await store.getById(post.id); if (result) data.push(result)
        } catch (error) { errors.push({ index, error: error instanceof Error ? error.message : 'Could not create post' }) }
      }
      return sendJson(response, errors.length ? 207 : 201, { data, errors, summary: { requested: body.posts.length, created: data.length, failed: errors.length } })
    } catch (error) { return sendJson(response, error instanceof ApiRequestError ? error.status : 400, { error: error instanceof Error ? error.message : 'Could not import posts' }) }
  }

  const publishMatch = url.pathname.match(/^\/api\/posts\/([^/]+)\/publish$/)
  if (request.method === 'POST' && publishMatch) {
    let session
    try { session = await requireSession(request) } catch (error) { return sendJson(response, 401, { error: error instanceof Error ? error.message : 'Unauthenticated' }) }
    const post = await store.getById(publishMatch[1])
    if (!post) return sendJson(response, 404, { error: 'Post not found' })
    try { if (post.workspaceId !== session.workspaceIds[0]) return sendJson(response, 404, { error: 'Post not found' }); await enforcePublishingEntitlement(session.workspaceIds[0]) } catch (error) { return sendJson(response, error instanceof ApiRequestError ? error.status : 400, { error: error instanceof Error ? error.message : 'Could not publish post' }) }
    for (const destination of post.destinations) await postService.publishDestination(post.id, destination.id)
    return sendJson(response, 200, { post: await store.getById(post.id) })
  }

  if (request.method === 'POST' && url.pathname === '/api/media/upload-url') {
    try {
      const session = await requireSession(request)
      const body = await readJson(request)
      const signedUpload = await media.createSignedUpload({ workspaceId: session.workspaceIds[0], fileName: body.fileName, mimeType: body.mimeType, byteSize: Number(body.byteSize) }, publicApiOrigin)
      return sendJson(response, 200, signedUpload)
    } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not create upload' }) }
  }

  const completeMediaMatch = url.pathname.match(/^\/api\/media\/([^/]+)\/complete$/)
  if (request.method === 'POST' && completeMediaMatch) {
    try {
      const session = await requireSession(request)
      if (!media.finalizeExternalUpload) return sendJson(response, 409, { error: 'This storage mode uses the proxy upload flow' })
      await media.finalizeExternalUpload(completeMediaMatch[1], session.workspaceIds[0])
      return sendJson(response, 200, { assetId: completeMediaMatch[1], status: 'uploaded' })
    } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not finalize media upload' }) }
  }

  const publicMediaMatch = url.pathname.match(/^\/api\/media\/([^/]+)\/content$/)
  if (request.method === 'GET' && publicMediaMatch) {
    const token = url.searchParams.get('token')
    if (!token) return sendJson(response, 401, { error: 'Media token is required' })
    try {
      const asset = await media.getPublic(publicMediaMatch[1], token)
      if (!asset) return sendJson(response, 404, { error: 'Media not found or the public URL has expired' })
      response.writeHead(200, { 'content-type': asset.mimeType, 'content-length': asset.bytes.length, 'cache-control': 'public, max-age=3600' })
      response.end(asset.bytes)
      return
    } catch (error) { return sendJson(response, 404, { error: error instanceof Error ? error.message : 'Media not found' }) }
  }

  const uploadMatch = url.pathname.match(/^\/api\/media\/([^/]+)\/upload$/)
  if (request.method === 'PUT' && uploadMatch) {
    try {
      const uploadToken = url.searchParams.get('token') ?? undefined
      const session = uploadToken ? null : await requireSession(request)
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      await media.completeUpload(uploadMatch[1], Buffer.concat(chunks), uploadToken, session?.workspaceIds[0])
      return sendJson(response, 200, { assetId: uploadMatch[1], status: 'uploaded' })
    } catch (error) { return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Could not upload media' }) }
  }

  const chunkMatch = url.pathname.match(/^\/api\/media\/([^/]+)\/chunks$/)
  if (request.method === 'PUT' && chunkMatch) {
    try {
      if (!media.appendUploadChunk) throw new ApiRequestError(501, 'Chunked uploads require durable media storage')
      const uploadToken = url.searchParams.get('token') ?? undefined; const session = uploadToken ? null : await requireSession(request)
      const range = parseContentRange(request.headers['content-range']); if (!range || range.end - range.offset + 1 > 8 * 1024 * 1024) throw new ApiRequestError(400, 'Content-Range must describe a sequential chunk up to 8 MB')
      const chunk = await readRawBytes(request, 8 * 1024 * 1024); if (chunk.length !== range.end - range.offset + 1) throw new ApiRequestError(400, 'Content-Range does not match the uploaded chunk')
      const result = await media.appendUploadChunk(chunkMatch[1], chunk, range.offset, range.total, uploadToken, session?.workspaceIds[0])
      return sendJson(response, 200, { assetId: chunkMatch[1], ...result })
    } catch (error) { return sendJson(response, error instanceof ApiRequestError ? error.status : 400, { error: error instanceof Error ? error.message : 'Could not upload media chunk' }) }
  }

const webDistDir = resolve(process.cwd(), 'apps/web/dist')
const webIndexHtml = join(webDistDir, 'index.html')
const staticMimeTypes: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.json': 'application/json; charset=utf-8' }

async function tryServeWebAsset(pathname: string, response: ServerResponse): Promise<boolean> {
  if (!existsSync(webIndexHtml)) return false
  const requested = pathname === '/' ? '/index.html' : pathname
  const candidate = resolve(webDistDir, `.${requested}`)
  const filePath = candidate.startsWith(webDistDir) && existsSync(candidate) && extname(candidate) ? candidate : webIndexHtml
  const body = await readFile(filePath)
  response.writeHead(200, { 'content-type': staticMimeTypes[extname(filePath)] ?? 'application/octet-stream', 'cache-control': filePath === webIndexHtml ? 'no-store' : 'public, max-age=3600' })
  response.end(body)
  return true
}

  if (request.method === 'GET' && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/v1/') && await tryServeWebAsset(url.pathname, response)) return

  return sendJson(response, 404, { error: 'Route not found' })
}

let initPromise: Promise<void> | null = null
export function ensureInitialized(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      if (store instanceof PostgresStore) await runMigrations(store.pool)
    })()
  }
  return initPromise
}

async function start(): Promise<void> {
  await ensureInitialized()
  await purgeExpiredDeletionRequests()
  const purgeTimer = setInterval(() => { void purgeExpiredDeletionRequests() }, 60 * 60 * 1000)
  purgeTimer.unref()
  if ((!(store instanceof PostgresStore) || process.env.ENABLE_EMBEDDED_WORKER === '1') && process.env.DISABLE_LOCAL_WORKER !== '1') {
    const runLocalWorker = async () => {
      await store.recoverStale(new Date().toISOString(), 5 * 60_000)
      await recurringSchedules.materializeDue(new Date().toISOString(), 25, (input) => postService.create(input))
      const jobs = await store.claimDue(new Date().toISOString(), 25)
      for (const job of jobs) {
        try {
          const destination = await postService.publishDestination(job.postId, job.destinationId)
          if (destination.status === 'failed') throw new Error(destination.errorMessage ?? 'Provider publish failed')
          await store.complete(job.id)
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown publishing error'
          const retryAt = job.attemptCount < 3 ? new Date(Date.now() + (2 ** Math.max(0, job.attemptCount - 1)) * 60_000).toISOString() : undefined
          await store.fail(job.id, message, retryAt)
        }
      }
    }
    const localWorkerTimer = setInterval(() => { void runLocalWorker().catch((error) => observability.log('local_worker_error', { error: error instanceof Error ? error.message : String(error) })) }, 5000)
    localWorkerTimer.unref()
  }
  createServer((request, response) => {
    const startedAt = Date.now()
    response.once('finish', () => { const path = new URL(request.url ?? '/', `http://localhost:${port}`).pathname; observability.recordRequest(request.method ?? 'UNKNOWN', path, response.statusCode, Date.now() - startedAt) })
    handler(request, response).catch((error) => { observability.log('request_error', { method: request.method, path: request.url, error: error instanceof Error ? error.message : String(error) }); void sendJson(response, 500, { error: String(error) }) })
  }).listen(port, () => {
    observability.log('server_started', { port, database: store instanceof PostgresStore ? 'postgres' : 'in-memory' })
  })
}

if (!process.env.VERCEL) {
  start().catch((error) => { observability.log('server_start_error', { error: error instanceof Error ? error.message : String(error) }); process.exitCode = 1 })
}
