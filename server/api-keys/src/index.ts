import { createHash, randomBytes } from 'node:crypto'
import type { Pool } from 'pg'

export type ApiKeyScope = 'read' | 'write' | 'analytics'
export interface ApiKeyRecord { id: string; workspaceId: string; name: string; prefix: string; hash: string; scopes: ApiKeyScope[]; createdAt: string; lastUsedAt?: string; revokedAt?: string }
export interface ApiKeyStore { create(workspaceId: string, name: string, scopes?: ApiKeyScope[]): Promise<{ record: ApiKeyRecord; plaintextKey: string }>; list(workspaceId: string): Promise<ApiKeyRecord[]>; revoke(workspaceId: string, id: string): Promise<void>; verify(plaintextKey: string): Promise<ApiKeyRecord | null>; consumeRateLimit?(keyId: string, maxRequests: number): Promise<boolean> }

function hashKey(value: string): string { return createHash('sha256').update(value).digest('hex') }

export class ApiKeyService implements ApiKeyStore {
  private readonly records = new Map<string, ApiKeyRecord>()
  private readonly rateWindows = new Map<string, { startedAt: number; count: number }>()

  async create(workspaceId: string, name: string, scopes: ApiKeyScope[] = ['read', 'write', 'analytics']): Promise<{ record: ApiKeyRecord; plaintextKey: string }> {
    const plaintextKey = `pb_live_${randomBytes(24).toString('base64url')}`
    const record: ApiKeyRecord = { id: crypto.randomUUID(), workspaceId, name, prefix: plaintextKey.slice(0, 16), hash: hashKey(plaintextKey), scopes, createdAt: new Date().toISOString() }
    this.records.set(record.id, record)
    return { record, plaintextKey }
  }

  async list(workspaceId: string): Promise<ApiKeyRecord[]> { return [...this.records.values()].filter((record) => record.workspaceId === workspaceId && !record.revokedAt) }

  async revoke(workspaceId: string, id: string): Promise<void> { const record = this.records.get(id); if (!record || record.workspaceId !== workspaceId) throw new Error('API key not found'); record.revokedAt = new Date().toISOString() }

  async verify(plaintextKey: string): Promise<ApiKeyRecord | null> {
    const hash = hashKey(plaintextKey)
    const record = [...this.records.values()].find((item) => item.hash === hash && !item.revokedAt)
    if (record) record.lastUsedAt = new Date().toISOString()
    return record ?? null
  }

  async consumeRateLimit(keyId: string, maxRequests: number): Promise<boolean> { const now = Date.now(); const current = this.rateWindows.get(keyId); const window = !current || now - current.startedAt >= 1000 ? { startedAt: now, count: 1 } : { startedAt: current.startedAt, count: current.count + 1 }; this.rateWindows.set(keyId, window); return window.count <= maxRequests }
}

export class PostgresApiKeyStore implements ApiKeyStore {
  constructor(private readonly pool: Pool) {}
  async create(workspaceId: string, name: string, scopes: ApiKeyScope[] = ['read', 'write', 'analytics']): Promise<{ record: ApiKeyRecord; plaintextKey: string }> {
    const plaintextKey = `pb_live_${randomBytes(24).toString('base64url')}`
    const record: ApiKeyRecord = { id: crypto.randomUUID(), workspaceId, name, prefix: plaintextKey.slice(0, 16), hash: hashKey(plaintextKey), scopes, createdAt: new Date().toISOString() }
    await this.pool.query('insert into api_key (id, workspace_id, name, key_prefix, key_hash, scopes, created_at) values ($1, $2, $3, $4, $5, $6, $7)', [record.id, record.workspaceId, record.name, record.prefix, record.hash, record.scopes, record.createdAt])
    return { record, plaintextKey }
  }
  async list(workspaceId: string): Promise<ApiKeyRecord[]> {
    const result = await this.pool.query('select id, workspace_id, name, key_prefix, key_hash, scopes, created_at, last_used_at, revoked_at from api_key where workspace_id = $1 and revoked_at is null order by created_at desc', [workspaceId])
    return result.rows.map((row) => ({ id: row.id, workspaceId: row.workspace_id, name: row.name, prefix: row.key_prefix, hash: row.key_hash, scopes: row.scopes, createdAt: row.created_at, lastUsedAt: row.last_used_at ?? undefined, revokedAt: row.revoked_at ?? undefined }))
  }
  async revoke(workspaceId: string, id: string): Promise<void> { const result = await this.pool.query('update api_key set revoked_at = now() where id = $1 and workspace_id = $2 and revoked_at is null', [id, workspaceId]); if ((result.rowCount ?? 0) === 0) throw new Error('API key not found') }
  async verify(plaintextKey: string): Promise<ApiKeyRecord | null> {
    const result = await this.pool.query('select id, workspace_id, name, key_prefix, key_hash, scopes, created_at, last_used_at, revoked_at from api_key where key_hash = $1 and revoked_at is null', [hashKey(plaintextKey)])
    const row = result.rows[0]; if (!row) return null
    await this.pool.query('update api_key set last_used_at = now() where id = $1', [row.id])
    return { id: row.id, workspaceId: row.workspace_id, name: row.name, prefix: row.key_prefix, hash: row.key_hash, scopes: row.scopes, createdAt: row.created_at, lastUsedAt: new Date().toISOString(), revokedAt: undefined }
  }
  async consumeRateLimit(keyId: string, maxRequests: number): Promise<boolean> {
    const result = await this.pool.query(`insert into api_key_rate_limit (api_key_id, window_started_at, request_count) values ($1, now(), 1) on conflict (api_key_id) do update set window_started_at = case when api_key_rate_limit.window_started_at <= now() - interval '1 second' then now() else api_key_rate_limit.window_started_at end, request_count = case when api_key_rate_limit.window_started_at <= now() - interval '1 second' then 1 else api_key_rate_limit.request_count + 1 end returning request_count`, [keyId])
    return Number(result.rows[0]?.request_count ?? maxRequests + 1) <= maxRequests
  }
}
