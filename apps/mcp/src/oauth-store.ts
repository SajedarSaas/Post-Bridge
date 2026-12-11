import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { Pool } from 'pg'

export type OAuthClientRecord = { clientId: string; redirectUris: string[]; clientName?: string; createdAt: number }
export type AuthorizationCodeRecord = { code: string; clientId: string; redirectUri: string; codeChallenge: string; apiKey: string; scope: string; expiresAt: number; used: boolean }
export type AccessTokenRecord = { apiKey: string; scope: string; expiresAt: number }

function digest(value: string): string { return createHash('sha256').update(value).digest('hex') }
function encryptionKey(secret: string): Buffer { return createHash('sha256').update(secret).digest() }
function encrypt(value: string, secret: string): string { const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', encryptionKey(secret), iv); const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]); return `${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${ciphertext.toString('base64url')}` }
function decrypt(value: string, secret: string): string { const [ivText, tagText, dataText] = value.split('.'); const decipher = createDecipheriv('aes-256-gcm', encryptionKey(secret), Buffer.from(ivText, 'base64url')); decipher.setAuthTag(Buffer.from(tagText, 'base64url')); return Buffer.concat([decipher.update(Buffer.from(dataText, 'base64url')), decipher.final()]).toString('utf8') }

export class McpOAuthStore {
  private readonly clients = new Map<string, OAuthClientRecord>()
  private readonly codes = new Map<string, AuthorizationCodeRecord>()
  private readonly tokens = new Map<string, AccessTokenRecord>()
  private readonly pool?: Pool

  constructor(private readonly secret = process.env.AUTH_SECRET ?? 'local-mcp-secret', databaseUrl = process.env.DATABASE_URL) { if (databaseUrl) this.pool = new Pool({ connectionString: databaseUrl, max: 4, connectionTimeoutMillis: 5000 }) }

  async ready(): Promise<void> { if (this.pool) await this.pool.query(`create table if not exists mcp_oauth_client (client_id text primary key, client_name text, redirect_uris jsonb not null, created_at timestamptz not null default now()); create table if not exists mcp_oauth_code (code_hash text primary key, client_id text not null references mcp_oauth_client(client_id) on delete cascade, redirect_uri text not null, code_challenge text not null, api_key_ciphertext text not null, scope text not null, expires_at timestamptz not null, used_at timestamptz); create table if not exists mcp_oauth_token (token_hash text primary key, api_key_ciphertext text not null, scope text not null, expires_at timestamptz not null, revoked_at timestamptz)`) }

  async saveClient(client: OAuthClientRecord): Promise<void> { if (this.pool) await this.pool.query('insert into mcp_oauth_client (client_id, client_name, redirect_uris, created_at) values ($1, $2, $3::jsonb, $4)', [client.clientId, client.clientName ?? null, JSON.stringify(client.redirectUris), new Date(client.createdAt).toISOString()]); else this.clients.set(client.clientId, client) }
  async getClient(clientId: string): Promise<OAuthClientRecord | null> { if (this.pool) { const result = await this.pool.query('select client_id, client_name, redirect_uris, extract(epoch from created_at) * 1000 as created_at from mcp_oauth_client where client_id = $1', [clientId]); const row = result.rows[0]; return row ? { clientId: row.client_id, clientName: row.client_name ?? undefined, redirectUris: row.redirect_uris, createdAt: Number(row.created_at) } : null } return this.clients.get(clientId) ?? null }
  async saveCode(record: AuthorizationCodeRecord): Promise<void> { if (this.pool) await this.pool.query('insert into mcp_oauth_code (code_hash, client_id, redirect_uri, code_challenge, api_key_ciphertext, scope, expires_at) values ($1, $2, $3, $4, $5, $6, $7)', [digest(record.code), record.clientId, record.redirectUri, record.codeChallenge, encrypt(record.apiKey, this.secret), record.scope, new Date(record.expiresAt).toISOString()]); else this.codes.set(record.code, record) }
  async getCode(code: string): Promise<AuthorizationCodeRecord | null> { if (this.pool) { const result = await this.pool.query('select code_hash, client_id, redirect_uri, code_challenge, api_key_ciphertext, scope, extract(epoch from expires_at) * 1000 as expires_at, used_at from mcp_oauth_code where code_hash = $1', [digest(code)]); const row = result.rows[0]; return row ? { code, clientId: row.client_id, redirectUri: row.redirect_uri, codeChallenge: row.code_challenge, apiKey: decrypt(row.api_key_ciphertext, this.secret), scope: row.scope, expiresAt: Number(row.expires_at), used: Boolean(row.used_at) } : null } return this.codes.get(code) ?? null }
  async markCodeUsed(code: string): Promise<void> { if (this.pool) await this.pool.query('update mcp_oauth_code set used_at = now() where code_hash = $1 and used_at is null', [digest(code)]); else { const record = this.codes.get(code); if (record) record.used = true } }
  async saveToken(token: string, record: AccessTokenRecord): Promise<void> { if (this.pool) await this.pool.query('insert into mcp_oauth_token (token_hash, api_key_ciphertext, scope, expires_at) values ($1, $2, $3, $4)', [digest(token), encrypt(record.apiKey, this.secret), record.scope, new Date(record.expiresAt).toISOString()]); else this.tokens.set(token, record) }
  async getToken(token: string): Promise<AccessTokenRecord | null> { if (this.pool) { const result = await this.pool.query('select api_key_ciphertext, scope, extract(epoch from expires_at) * 1000 as expires_at, revoked_at from mcp_oauth_token where token_hash = $1', [digest(token)]); const row = result.rows[0]; return row && !row.revoked_at ? { apiKey: decrypt(row.api_key_ciphertext, this.secret), scope: row.scope, expiresAt: Number(row.expires_at) } : null } return this.tokens.get(token) ?? null }
  async revokeToken(token: string): Promise<void> { if (this.pool) await this.pool.query('update mcp_oauth_token set revoked_at = now() where token_hash = $1', [digest(token)]); else this.tokens.delete(token) }
}
