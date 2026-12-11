import { createHash, randomBytes } from 'node:crypto'
import type { Provider, SocialConnection } from '@post-bridge/domain'
import type { OAuthStart, ProviderCapabilities, ProviderPostInput, ProviderPublishResult, SocialProviderAdapter } from './provider.js'

type XToken = { access_token: string; refresh_token?: string; expires_in?: number }
type XUser = { id: string; name?: string; username?: string }

function credentials(): { clientId: string; clientSecret?: string; redirectUri: string } {
  const clientId = process.env.X_CLIENT_ID
  const clientSecret = process.env.X_CLIENT_SECRET
  const redirectUri = process.env.X_REDIRECT_URI
  if (!clientId || !redirectUri) throw new Error('Missing X OAuth configuration')
  return { clientId, clientSecret, redirectUri }
}

function verifier(): string { return randomBytes(32).toString('base64url') }
function challenge(value: string): string { return createHash('sha256').update(value).digest('base64url') }

export class XProvider implements SocialProviderAdapter {
  readonly provider: Provider = 'x'
  readonly capabilities: ProviderCapabilities = { providers: ['x'], mediaKinds: [], supportsScheduling: false, maxCaptionLength: 280 }

  async startOAuth(input: { workspaceId: string; redirectUri?: string }): Promise<OAuthStart> {
    const config = credentials()
    const codeVerifier = verifier()
    const state = `${input.workspaceId}.${crypto.randomUUID()}`
    const params = new URLSearchParams({ response_type: 'code', client_id: config.clientId, redirect_uri: input.redirectUri ?? config.redirectUri, scope: 'tweet.read tweet.write users.read offline.access', state, code_challenge: challenge(codeVerifier), code_challenge_method: 'S256' })
    return { authorizationUrl: `https://twitter.com/i/oauth2/authorize?${params}`, state, metadata: { codeVerifier } }
  }

  async exchangeOAuthCode(input: { code: string; state: string; metadata?: Record<string, string> }): Promise<SocialConnection> {
    const config = credentials()
    const codeVerifier = input.metadata?.codeVerifier
    if (!codeVerifier) throw new Error('X OAuth PKCE verifier is missing or expired')
    const params = new URLSearchParams({ code: input.code, grant_type: 'authorization_code', client_id: config.clientId, redirect_uri: config.redirectUri, code_verifier: codeVerifier })
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' }
    if (config.clientSecret) headers.authorization = `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`
    const response = await fetch('https://api.x.com/2/oauth2/token', { method: 'POST', headers, body: params })
    if (!response.ok) throw new Error(`X OAuth token exchange failed: ${await response.text()}`)
    const token = await response.json() as XToken
    const user = await this.user(token.access_token)
    return { id: crypto.randomUUID(), workspaceId: input.state.split('.')[0], provider: 'x', providerAccountId: user.id, displayName: user.name ?? user.username ?? user.id, username: user.username, status: 'active', expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : null, scopes: ['tweet.read', 'tweet.write', 'users.read', 'offline.access'], credentials: { accessToken: token.access_token, refreshToken: token.refresh_token } }
  }

  async refreshConnection(connection: SocialConnection): Promise<SocialConnection> {
    if (!connection.credentials?.refreshToken) return connection
    const config = credentials()
    const params = new URLSearchParams({ refresh_token: connection.credentials.refreshToken, grant_type: 'refresh_token', client_id: config.clientId })
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' }
    if (config.clientSecret) headers.authorization = `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`
    const response = await fetch('https://api.x.com/2/oauth2/token', { method: 'POST', headers, body: params })
    if (!response.ok) throw new Error(`X token refresh failed: ${await response.text()}`)
    const token = await response.json() as XToken
    return { ...connection, expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : connection.expiresAt, credentials: { accessToken: token.access_token, refreshToken: token.refresh_token ?? connection.credentials.refreshToken } }
  }

  async validateConnection(connection: SocialConnection): Promise<{ active: boolean; message?: string }> {
    if (!connection.credentials?.accessToken) return { active: false, message: 'X access token is missing' }
    try { await this.user(connection.credentials.accessToken); return { active: true } } catch (error) { return { active: false, message: error instanceof Error ? error.message : 'X validation failed' } }
  }

  async publish(connection: SocialConnection, input: ProviderPostInput): Promise<ProviderPublishResult> {
    if (!connection.credentials?.accessToken) throw new Error('X access token is missing')
    if (input.assets.length > 0) throw new Error('X adapter currently supports text and link posts only; media upload is not enabled')
    const response = await fetch('https://api.x.com/2/tweets', { method: 'POST', headers: { authorization: `Bearer ${connection.credentials.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ text: input.caption }) })
    if (!response.ok) throw new Error(`X post failed: ${await response.text()}`)
    const result = await response.json() as { data?: { id: string } }
    const id = result.data?.id
    if (!id) throw new Error('X publish succeeded without a post identifier')
    let lastId = id
    const replies = [...(input.configuration?.firstComment ? [input.configuration.firstComment] : []), ...(input.configuration?.threadCaptions ?? [])].map((text) => text.trim()).filter(Boolean)
    for (const replyText of replies) {
      const replyResponse = await fetch('https://api.x.com/2/tweets', { method: 'POST', headers: { authorization: `Bearer ${connection.credentials.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ text: replyText, reply: { in_reply_to_tweet_id: lastId } }) })
      if (!replyResponse.ok) break
      const replyResult = await replyResponse.json() as { data?: { id: string } }
      if (replyResult.data?.id) lastId = replyResult.data.id
    }
    return { providerPostId: id, providerUrl: `https://x.com/${connection.username ?? connection.providerAccountId}/status/${id}` }
  }

  private async user(accessToken: string): Promise<XUser> {
    const response = await fetch('https://api.x.com/2/users/me', { headers: { authorization: `Bearer ${accessToken}` } })
    if (!response.ok) throw new Error(`X account lookup failed: ${await response.text()}`)
    const result = await response.json() as { data?: XUser }
    if (!result.data) throw new Error('X account lookup returned no user')
    return result.data
  }
}
