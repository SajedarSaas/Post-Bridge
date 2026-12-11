import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto'
import type { SocialConnection } from '@post-bridge/domain'
import type { Pool } from 'pg'
import { createTransactionalEmailSender, passwordResetEmail, type TransactionalEmailSender, teamInvitationEmail, verificationEmail } from './email.js'
export { createTransactionalEmailSender, supportRequestEmail, teamInvitationEmail } from './email.js'
export type { TransactionalEmailSender } from './email.js'

export type AuthProvider = 'google' | 'email-code' | 'password'

export interface AuthenticatedUser {
  id: string
  email: string
  displayName: string
}

export interface AuthSession {
  user: AuthenticatedUser
  workspaceIds: string[]
  expiresAt: string
}

export interface AuthService {
  beginGoogleSignIn(): Promise<{ authorizationUrl: string; state: string }>
  completeGoogleSignIn(code: string, state: string): Promise<AuthSession>
  sendEmailCode(email: string): Promise<{ expiresAt: string; debugCode?: string }>
  verifyEmailCode(email: string, code: string): Promise<AuthSession>
  registerPassword(email: string, password: string, displayName?: string): Promise<AuthSession>
  signInPassword(email: string, password: string): Promise<AuthSession>
  requestPasswordReset(email: string): Promise<{ expiresAt: string; debugCode?: string }>
  resetPassword(email: string, code: string, password: string): Promise<void>
  getSession(sessionToken: string): Promise<AuthSession | null>
  revokeSession(sessionToken: string): Promise<void>
}

function hashPassword(password: string): string { const salt = randomBytes(16).toString('hex'); return `${salt}.${scryptSync(password, salt, 64).toString('hex')}` }
function verifyPassword(password: string, encoded: string): boolean { const [salt, digest] = encoded.split('.'); if (!salt || !digest) return false; const actual = scryptSync(password, salt, 64).toString('hex'); return actual === digest }

export class TokenCipher {
  private readonly key: Buffer

  constructor(secret: string) { this.key = scryptSync(secret, 'post-bridge-token-salt', 32) }

  encrypt(value: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.')
  }

  decrypt(value: string): string {
    const [ivText, tagText, encryptedText] = value.split('.')
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivText, 'base64url'))
    decipher.setAuthTag(Buffer.from(tagText, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(encryptedText, 'base64url')), decipher.final()]).toString('utf8')
  }
}

export interface TenantContext {
  userId: string
  workspaceId: string
}

export function assertTenantAccess(context: TenantContext, resourceWorkspaceId: string): void {
  if (context.workspaceId !== resourceWorkspaceId) throw new Error('Workspace access denied')
}

export class LocalAuthService implements AuthService {
  protected readonly emailSender: TransactionalEmailSender
  private readonly sessions = new Map<string, AuthSession>()
  private readonly codes = new Map<string, { code: string; expiresAt: number; attempts: number }>()
  private readonly googleStates = new Map<string, number>()
  private readonly passwords = new Map<string, { hash: string; displayName: string }>()
  private readonly passwordResets = new Map<string, { code: string; expiresAt: number; attempts: number }>()

  constructor(emailSender: TransactionalEmailSender = createTransactionalEmailSender()) { this.emailSender = emailSender }

  async beginGoogleSignIn(): Promise<{ authorizationUrl: string; state: string }> {
    const clientId = process.env.GOOGLE_CLIENT_ID
    const redirectUri = process.env.GOOGLE_REDIRECT_URI
    if (!clientId || !redirectUri) throw new Error('Google OAuth is not configured')
    const state = randomBytes(32).toString('base64url')
    this.googleStates.set(state, Date.now() + 10 * 60 * 1000)
    const params = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email profile', state, access_type: 'offline', prompt: 'select_account' })
    return { authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params}`, state }
  }

  async completeGoogleSignIn(code: string, state: string): Promise<AuthSession> {
    const expiresAt = this.googleStates.get(state)
    this.googleStates.delete(state)
    if (!expiresAt || expiresAt <= Date.now()) throw new Error('Google OAuth state is invalid, expired, or already used')
    const clientId = process.env.GOOGLE_CLIENT_ID
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET
    const redirectUri = process.env.GOOGLE_REDIRECT_URI
    if (!clientId || !clientSecret || !redirectUri) throw new Error('Google OAuth is not configured')
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }) })
    if (!tokenResponse.ok) throw new Error(`Google token exchange failed: ${await tokenResponse.text()}`)
    const tokens = await tokenResponse.json() as { access_token?: string }
    if (!tokens.access_token) throw new Error('Google did not return an access token')
    const profileResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${tokens.access_token}` } })
    if (!profileResponse.ok) throw new Error('Could not load Google profile')
    const profile = await profileResponse.json() as { sub?: string; email?: string; email_verified?: boolean; name?: string }
    if (!profile.sub || !profile.email || profile.email_verified === false) throw new Error('Google account email could not be verified')
    return this.createSession({ id: `google-${profile.sub}`, email: profile.email.toLowerCase(), displayName: profile.name ?? profile.email.split('@')[0] })
  }

  async sendEmailCode(email: string): Promise<{ expiresAt: string; debugCode?: string }> {
    const normalizedEmail = email.trim().toLowerCase()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalizedEmail)) throw new Error('A valid email address is required')
    const code = String(Math.floor(100000 + Math.random() * 900000))
    const expiresAt = Date.now() + 10 * 60 * 1000
    this.codes.set(normalizedEmail, { code, expiresAt, attempts: 0 })
    const expires = new Date(expiresAt).toISOString()
    await this.emailSender.send({ to: normalizedEmail, ...verificationEmail(code, expires) })
    return { expiresAt: expires, ...(process.env.AUTH_DEBUG_CODES === '1' ? { debugCode: code } : {}) }
  }

  async verifyEmailCode(email: string, code: string): Promise<AuthSession> {
    const normalizedEmail = email.trim().toLowerCase()
    const challenge = this.codes.get(normalizedEmail)
    if (!challenge || Date.now() > challenge.expiresAt) { this.codes.delete(normalizedEmail); throw new Error('Email code expired or invalid') }
    challenge.attempts += 1
    if (challenge.attempts > 5) { this.codes.delete(normalizedEmail); throw new Error('Too many invalid email-code attempts') }
    if (challenge.code !== code.trim()) throw new Error('Email code expired or invalid')
    this.codes.delete(normalizedEmail)
    return this.createSession({ id: `user-${normalizedEmail}`, email: normalizedEmail, displayName: normalizedEmail.split('@')[0] })
  }

  async registerPassword(email: string, password: string, displayName?: string): Promise<AuthSession> {
    const normalizedEmail = email.trim().toLowerCase()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalizedEmail)) throw new Error('A valid email address is required')
    if (password.length < 8) throw new Error('Password must be at least 8 characters')
    if (this.passwords.has(normalizedEmail)) throw new Error('An account already exists for this email')
    const name = displayName?.trim() || normalizedEmail.split('@')[0]
    this.passwords.set(normalizedEmail, { hash: hashPassword(password), displayName: name })
    return this.createSession({ id: `user-${normalizedEmail}`, email: normalizedEmail, displayName: name })
  }

  async signInPassword(email: string, password: string): Promise<AuthSession> {
    const normalizedEmail = email.trim().toLowerCase()
    const record = this.passwords.get(normalizedEmail)
    if (!record || !verifyPassword(password, record.hash)) throw new Error('Email or password is incorrect')
    return this.createSession({ id: `user-${normalizedEmail}`, email: normalizedEmail, displayName: record.displayName })
  }

  async requestPasswordReset(email: string): Promise<{ expiresAt: string; debugCode?: string }> {
    const normalizedEmail = email.trim().toLowerCase()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalizedEmail)) throw new Error('A valid email address is required')
    const code = String(Math.floor(100000 + Math.random() * 900000)); const expiresAt = Date.now() + 10 * 60 * 1000
    const exists = this.passwords.has(normalizedEmail)
    if (exists) {
      this.passwordResets.set(normalizedEmail, { code, expiresAt, attempts: 0 })
      await this.emailSender.send({ to: normalizedEmail, ...passwordResetEmail(code, new Date(expiresAt).toISOString()) })
    }
    return { expiresAt: new Date(expiresAt).toISOString(), ...(exists && process.env.AUTH_DEBUG_CODES === '1' ? { debugCode: code } : {}) }
  }

  async resetPassword(email: string, code: string, password: string): Promise<void> {
    const normalizedEmail = email.trim().toLowerCase(); if (password.length < 8) throw new Error('Password must be at least 8 characters')
    const reset = this.passwordResets.get(normalizedEmail)
    if (!reset || reset.expiresAt <= Date.now()) { this.passwordResets.delete(normalizedEmail); throw new Error('Reset code expired or invalid') }
    reset.attempts += 1; if (reset.attempts > 5) { this.passwordResets.delete(normalizedEmail); throw new Error('Too many invalid reset attempts') }
    if (reset.code !== code.trim()) throw new Error('Reset code expired or invalid')
    const account = this.passwords.get(normalizedEmail); if (!account) throw new Error('Reset code expired or invalid')
    account.hash = hashPassword(password); this.passwordResets.delete(normalizedEmail)
  }

  async createDemoSession(email = 'aayush@studio.com'): Promise<{ token: string; session: AuthSession }> {
    const session = this.createSession({ id: 'demo-user', email, displayName: 'Aayush Shrestha' })
    return { token: await this.issueSession(session), session }
  }

  async issueSession(session: AuthSession): Promise<string> { const token = crypto.randomUUID(); this.sessions.set(token, session); return token }

  async getSession(sessionToken: string): Promise<AuthSession | null> {
    const session = this.sessions.get(sessionToken)
    if (!session || Date.parse(session.expiresAt) <= Date.now()) return null
    return session
  }

  async revokeSession(sessionToken: string): Promise<void> { this.sessions.delete(sessionToken) }

  protected createSession(user: AuthenticatedUser): AuthSession {
    const workspaceId = user.id === 'demo-user'
      ? 'demo-workspace'
      : `workspace-${createHash('sha256').update(user.id).digest('hex').slice(0, 24)}`
    return { user, workspaceIds: [workspaceId], expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24).toISOString() }
  }
}

/** PostgreSQL-backed auth for multi-instance deployments. */
export class PostgresAuthService extends LocalAuthService {
  constructor(private readonly pool: Pool, emailSender?: TransactionalEmailSender) { super(emailSender) }

  private async ensureUserWorkspace(user: AuthenticatedUser, provider: AuthProvider, passwordHash?: string): Promise<AuthSession> {
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      const userResult = await client.query<{ id: string }>(
        `insert into app_user (email, display_name, auth_provider, password_hash) values ($1, $2, $3, $4)
         on conflict (email) do update set display_name = excluded.display_name, auth_provider = excluded.auth_provider, password_hash = coalesce(excluded.password_hash, app_user.password_hash)
         returning id`,
        [user.email.toLowerCase(), user.displayName, provider, passwordHash ?? null],
      )
      const userId = userResult.rows[0].id
      let workspace = await client.query<{ id: string }>('select id from workspace where owner_id = $1 order by created_at limit 1', [userId])
      if (!workspace.rowCount) workspace = await client.query<{ id: string }>('insert into workspace (name, owner_id) values ($1, $2) returning id', [`${user.displayName}'s workspace`, userId])
      const workspaceId = workspace.rows[0].id
      await client.query('insert into workspace_member (workspace_id, user_id, role) values ($1, $2, \'owner\') on conflict do nothing', [workspaceId, userId])
      await client.query('insert into subscription (workspace_id, plan, status, account_cap) values ($1, \'free\', \'active\', 1) on conflict do nothing', [workspaceId])
      await client.query('commit')
      return { user: { ...user, id: userId }, workspaceIds: [workspaceId], expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24).toISOString() }
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally { client.release() }
  }

  private async consumeGoogleState(state: string): Promise<boolean> {
    const result = await this.pool.query(`update google_auth_state set used_at = now() where state_hash = $1 and used_at is null and expires_at > now() returning state_hash`, [createHash('sha256').update(state).digest('hex')])
    return Boolean(result.rowCount)
  }

  override async beginGoogleSignIn(): Promise<{ authorizationUrl: string; state: string }> {
    const clientId = process.env.GOOGLE_CLIENT_ID
    const redirectUri = process.env.GOOGLE_REDIRECT_URI
    if (!clientId || !redirectUri) throw new Error('Google OAuth is not configured')
    const state = randomBytes(32).toString('base64url')
    await this.pool.query(`insert into google_auth_state (state_hash, expires_at) values ($1, $2)`, [createHash('sha256').update(state).digest('hex'), new Date(Date.now() + 10 * 60 * 1000).toISOString()])
    const params = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email profile', state, access_type: 'offline', prompt: 'select_account' })
    return { authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params}`, state }
  }

  override async completeGoogleSignIn(code: string, state: string): Promise<AuthSession> {
    if (!await this.consumeGoogleState(state)) throw new Error('Google OAuth state is invalid, expired, or already used')
    const clientId = process.env.GOOGLE_CLIENT_ID
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET
    const redirectUri = process.env.GOOGLE_REDIRECT_URI
    if (!clientId || !clientSecret || !redirectUri) throw new Error('Google OAuth is not configured')
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }) })
    if (!tokenResponse.ok) throw new Error(`Google token exchange failed: ${await tokenResponse.text()}`)
    const tokens = await tokenResponse.json() as { access_token?: string }
    if (!tokens.access_token) throw new Error('Google did not return an access token')
    const profileResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${tokens.access_token}` } })
    if (!profileResponse.ok) throw new Error('Could not load Google profile')
    const profile = await profileResponse.json() as { sub?: string; email?: string; email_verified?: boolean; name?: string }
    if (!profile.sub || !profile.email || profile.email_verified === false) throw new Error('Google account email could not be verified')
    return this.ensureUserWorkspace({ id: `google-${profile.sub}`, email: profile.email.toLowerCase(), displayName: profile.name ?? profile.email.split('@')[0] }, 'google')
  }

  override async sendEmailCode(email: string): Promise<{ expiresAt: string; debugCode?: string }> {
    const normalizedEmail = email.trim().toLowerCase()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalizedEmail)) throw new Error('A valid email address is required')
    const code = String(Math.floor(100000 + Math.random() * 900000))
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
    await this.pool.query(`insert into email_code (email, code_hash, expires_at, attempts) values ($1, $2, $3, 0) on conflict (email) do update set code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`, [normalizedEmail, createHash('sha256').update(code).digest('hex'), expiresAt])
    await this.emailSender.send({ to: normalizedEmail, ...verificationEmail(code, expiresAt) })
    return { expiresAt, ...(process.env.AUTH_DEBUG_CODES === '1' ? { debugCode: code } : {}) }
  }

  override async verifyEmailCode(email: string, code: string): Promise<AuthSession> {
    const normalizedEmail = email.trim().toLowerCase()
    const result = await this.pool.query('select code_hash, expires_at, attempts from email_code where email = $1', [normalizedEmail])
    const challenge = result.rows[0]
    if (!challenge || Date.parse(challenge.expires_at) <= Date.now()) { await this.pool.query('delete from email_code where email = $1', [normalizedEmail]); throw new Error('Email code expired or invalid') }
    const attempts = Number(challenge.attempts) + 1
    if (attempts > 5) { await this.pool.query('delete from email_code where email = $1', [normalizedEmail]); throw new Error('Too many invalid email-code attempts') }
    await this.pool.query('update email_code set attempts = $2 where email = $1', [normalizedEmail, attempts])
    if (createHash('sha256').update(code.trim()).digest('hex') !== challenge.code_hash) throw new Error('Email code expired or invalid')
    await this.pool.query('delete from email_code where email = $1', [normalizedEmail])
    return this.ensureUserWorkspace({ id: `user-${normalizedEmail}`, email: normalizedEmail, displayName: normalizedEmail.split('@')[0] }, 'email-code')
  }

  override async registerPassword(email: string, password: string, displayName?: string): Promise<AuthSession> {
    const normalizedEmail = email.trim().toLowerCase()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalizedEmail)) throw new Error('A valid email address is required')
    if (password.length < 8) throw new Error('Password must be at least 8 characters')
    const existing = await this.pool.query('select password_hash from app_user where email = $1', [normalizedEmail])
    if (existing.rows[0]?.password_hash) throw new Error('An account already exists for this email')
    const name = displayName?.trim() || normalizedEmail.split('@')[0]
    return this.ensureUserWorkspace({ id: `user-${normalizedEmail}`, email: normalizedEmail, displayName: name }, 'password', hashPassword(password))
  }

  override async signInPassword(email: string, password: string): Promise<AuthSession> {
    const normalizedEmail = email.trim().toLowerCase()
    const result = await this.pool.query('select id, email, display_name, password_hash from app_user where email = $1 and deleted_at is null', [normalizedEmail])
    const row = result.rows[0]
    if (!row?.password_hash || !verifyPassword(password, row.password_hash)) throw new Error('Email or password is incorrect')
    return this.ensureUserWorkspace({ id: row.id, email: row.email, displayName: row.display_name }, 'password')
  }

  override async requestPasswordReset(email: string): Promise<{ expiresAt: string; debugCode?: string }> {
    const normalizedEmail = email.trim().toLowerCase(); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalizedEmail)) throw new Error('A valid email address is required')
    const code = String(Math.floor(100000 + Math.random() * 900000)); const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
    const existing = await this.pool.query('select 1 from app_user where email = $1 and deleted_at is null', [normalizedEmail])
    if (existing.rowCount) {
      await this.pool.query(`insert into password_reset (email, code_hash, expires_at, attempts) values ($1, $2, $3, 0) on conflict (email) do update set code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`, [normalizedEmail, createHash('sha256').update(code).digest('hex'), expiresAt])
      await this.emailSender.send({ to: normalizedEmail, ...passwordResetEmail(code, expiresAt) })
    }
    return { expiresAt, ...(existing.rowCount && process.env.AUTH_DEBUG_CODES === '1' ? { debugCode: code } : {}) }
  }

  override async resetPassword(email: string, code: string, password: string): Promise<void> {
    const normalizedEmail = email.trim().toLowerCase(); if (password.length < 8) throw new Error('Password must be at least 8 characters')
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      const result = await client.query('select code_hash, expires_at, attempts from password_reset where email = $1 for update', [normalizedEmail]); const reset = result.rows[0]
      if (!reset || Date.parse(reset.expires_at) <= Date.now()) throw new Error('Reset code expired or invalid')
      const attempts = Number(reset.attempts) + 1; if (attempts > 5) throw new Error('Too many invalid reset attempts')
      await client.query('update password_reset set attempts = $2 where email = $1', [normalizedEmail, attempts])
      if (createHash('sha256').update(code.trim()).digest('hex') !== reset.code_hash) throw new Error('Reset code expired or invalid')
      const user = await client.query('select id from app_user where email = $1 and deleted_at is null', [normalizedEmail]); if (!user.rows[0]) throw new Error('Reset code expired or invalid')
      await client.query('update app_user set password_hash = $2, auth_provider = \'password\' where id = $1', [user.rows[0].id, hashPassword(password)])
      await client.query('delete from password_reset where email = $1', [normalizedEmail])
      await client.query('delete from auth_session where user_id = $1', [user.rows[0].id])
      await client.query('commit')
    } catch (error) { await client.query('rollback'); throw error } finally { client.release() }
  }

  override async createDemoSession(email = 'aayush@studio.com'): Promise<{ token: string; session: AuthSession }> {
    const session = await this.ensureUserWorkspace({ id: 'demo-user', email, displayName: 'Aayush Shrestha' }, 'email-code')
    return { token: await this.issueSession(session), session }
  }

  override async issueSession(session: AuthSession): Promise<string> {
    const token = crypto.randomUUID()
    await this.pool.query('insert into auth_session (token_hash, user_id, workspace_id, expires_at) values ($1, $2, $3, $4)', [createHash('sha256').update(token).digest('hex'), session.user.id, session.workspaceIds[0], session.expiresAt])
    return token
  }

  override async getSession(sessionToken: string): Promise<AuthSession | null> {
    const result = await this.pool.query(`select s.expires_at, s.workspace_id, u.id, u.email, u.display_name from auth_session s join app_user u on u.id = s.user_id where s.token_hash = $1 and s.expires_at > now() and u.deleted_at is null`, [createHash('sha256').update(sessionToken).digest('hex')])
    const row = result.rows[0]
    return row ? { user: { id: row.id, email: row.email, displayName: row.display_name }, workspaceIds: [row.workspace_id], expiresAt: row.expires_at } : null
  }

  override async revokeSession(sessionToken: string): Promise<void> { await this.pool.query('delete from auth_session where token_hash = $1', [createHash('sha256').update(sessionToken).digest('hex')]) }
}
