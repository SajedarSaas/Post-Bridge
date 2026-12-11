import type { Provider, SocialConnection } from '@post-bridge/domain'
import type { OAuthStart, ProviderCapabilities, ProviderPostInput, ProviderPublishResult, SocialProviderAdapter } from './provider.js'

type PinterestTokenResponse = { access_token: string; refresh_token?: string; expires_in?: number }
type PinterestUser = { username?: string; account_type?: string }

function credentials(): { clientId: string; clientSecret: string; redirectUri: string } {
  const clientId = process.env.PINTEREST_CLIENT_ID
  const clientSecret = process.env.PINTEREST_CLIENT_SECRET
  const redirectUri = process.env.PINTEREST_REDIRECT_URI
  if (!clientId || !clientSecret || !redirectUri) throw new Error('Missing Pinterest OAuth configuration')
  return { clientId, clientSecret, redirectUri }
}

export class PinterestProvider implements SocialProviderAdapter {
  readonly provider: Provider = 'pinterest'
  readonly capabilities: ProviderCapabilities = { providers: ['pinterest'], mediaKinds: ['image', 'video'], supportsScheduling: false, maxCaptionLength: 500 }

  async startOAuth(input: { workspaceId: string; redirectUri?: string }): Promise<OAuthStart> {
    const config = credentials()
    const state = `${input.workspaceId}.${crypto.randomUUID()}`
    const params = new URLSearchParams({ response_type: 'code', client_id: config.clientId, redirect_uri: input.redirectUri ?? config.redirectUri, state, scope: 'user_accounts:read,boards:read,pins:read,pins:write' })
    return { authorizationUrl: `https://www.pinterest.com/oauth/?${params}`, state }
  }

  async exchangeOAuthCode(input: { code: string; state: string }): Promise<SocialConnection> {
    const config = credentials()
    const params = new URLSearchParams({ grant_type: 'authorization_code', code: input.code, redirect_uri: config.redirectUri })
    const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')
    const response = await fetch('https://api.pinterest.com/v5/oauth/token', { method: 'POST', headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' }, body: params })
    if (!response.ok) throw new Error(`Pinterest OAuth token exchange failed: ${await response.text()}`)
    const token = await response.json() as PinterestTokenResponse
    const user = await this.user(token.access_token)
    const providerAccountId = user.username ?? crypto.randomUUID()
    return { id: crypto.randomUUID(), workspaceId: input.state.split('.')[0], provider: 'pinterest', providerAccountId, displayName: user.username ?? providerAccountId, username: user.username, status: 'active', expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : null, scopes: ['user_accounts:read', 'boards:read', 'pins:read', 'pins:write'], credentials: { accessToken: token.access_token, refreshToken: token.refresh_token } }
  }

  async refreshConnection(connection: SocialConnection): Promise<SocialConnection> {
    if (!connection.credentials?.refreshToken) return connection
    const config = credentials()
    const params = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: connection.credentials.refreshToken })
    const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')
    const response = await fetch('https://api.pinterest.com/v5/oauth/token', { method: 'POST', headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' }, body: params })
    if (!response.ok) throw new Error(`Pinterest token refresh failed: ${await response.text()}`)
    const token = await response.json() as PinterestTokenResponse
    return { ...connection, expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : connection.expiresAt, credentials: { accessToken: token.access_token, refreshToken: token.refresh_token ?? connection.credentials.refreshToken } }
  }

  async validateConnection(connection: SocialConnection): Promise<{ active: boolean; message?: string }> {
    if (!connection.credentials?.accessToken) return { active: false, message: 'Pinterest access token is missing' }
    try { await this.user(connection.credentials.accessToken); return { active: true } } catch (error) { return { active: false, message: error instanceof Error ? error.message : 'Pinterest validation failed' } }
  }

  async publish(connection: SocialConnection, input: ProviderPostInput): Promise<ProviderPublishResult> {
    if (!connection.credentials?.accessToken) throw new Error('Pinterest access token is missing')
    const configuration = input.configuration ?? {}
    const boardId = configuration.boardId
    if (!boardId) throw new Error('Pinterest publishing requires configuration.boardId')
    const asset = input.assets.find((item) => item.kind === 'image')
    if (!asset?.storageKey.startsWith('http')) throw new Error('Pinterest image Pins require a publicly readable image URL')
    const response = await fetch('https://api.pinterest.com/v5/pins', { method: 'POST', headers: { authorization: `Bearer ${connection.credentials.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ board_id: boardId, title: configuration.title ?? input.caption.slice(0, 100), description: input.caption, link: configuration.destinationLink, media_source: { source_type: 'image_url', url: asset.storageKey } }) })
    if (!response.ok) throw new Error(`Pinterest Pin publish failed: ${await response.text()}`)
    const result = await response.json() as { id?: string }
    if (!result.id) throw new Error('Pinterest publish succeeded without a Pin identifier')
    return { providerPostId: result.id, providerUrl: `https://www.pinterest.com/pin/${result.id}/` }
  }

  private async user(accessToken: string): Promise<PinterestUser> {
    const response = await fetch('https://api.pinterest.com/v5/user_account', { headers: { authorization: `Bearer ${accessToken}` } })
    if (!response.ok) throw new Error(`Pinterest account lookup failed: ${await response.text()}`)
    return await response.json() as PinterestUser
  }
}
