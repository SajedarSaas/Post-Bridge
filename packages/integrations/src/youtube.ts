import type { Provider, SocialConnection } from '@post-bridge/domain'
import { requireProviderCredentials } from './provider.js'
import type { OAuthStart, ProviderCapabilities, ProviderPostInput, ProviderPublishResult, SocialProviderAdapter } from './provider.js'

type GoogleTokenResponse = { access_token: string; refresh_token?: string; expires_in?: number }
type YouTubeChannelResponse = { items?: Array<{ id: string; snippet?: { title?: string; customUrl?: string } }> }

function youtubeCredentials(): { clientId: string; clientSecret: string; redirectUri: string } {
  const clientId = process.env.YOUTUBE_CLIENT_ID
  const clientSecret = process.env.YOUTUBE_CLIENT_SECRET
  const redirectUri = process.env.YOUTUBE_REDIRECT_URI
  if (!clientId || !clientSecret || !redirectUri) throw new Error('Missing YouTube OAuth configuration')
  return { clientId, clientSecret, redirectUri }
}

export class YouTubeProvider implements SocialProviderAdapter {
  readonly provider: Provider = 'youtube'
  readonly capabilities: ProviderCapabilities = { providers: ['youtube'], mediaKinds: ['video'], supportsScheduling: false }

  async startOAuth(input: { workspaceId: string; redirectUri?: string }): Promise<OAuthStart> {
    const config = youtubeCredentials()
    const state = `${input.workspaceId}.${crypto.randomUUID()}`
    const params = new URLSearchParams({ client_id: config.clientId, redirect_uri: input.redirectUri ?? config.redirectUri, response_type: 'code', access_type: 'offline', prompt: 'consent', scope: 'https://www.googleapis.com/auth/youtube.upload', state })
    return { authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params}`, state }
  }

  async exchangeOAuthCode(input: { code: string; state: string }): Promise<SocialConnection> {
    const config = youtubeCredentials()
    const params = new URLSearchParams({ code: input.code, client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri, grant_type: 'authorization_code' })
    const response = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params })
    if (!response.ok) throw new Error(`YouTube OAuth token exchange failed: ${await response.text()}`)
    const token = await response.json() as GoogleTokenResponse
    const channel = await this.getChannel(token.access_token)
    return { id: crypto.randomUUID(), workspaceId: input.state.split('.')[0], provider: 'youtube', providerAccountId: channel.id, displayName: channel.title ?? channel.id, username: channel.customUrl, status: 'active', expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : null, scopes: ['https://www.googleapis.com/auth/youtube.upload'], credentials: { accessToken: token.access_token, refreshToken: token.refresh_token } }
  }

  async refreshConnection(connection: SocialConnection): Promise<SocialConnection> {
    if (!connection.credentials?.refreshToken) return connection
    const config = youtubeCredentials()
    const params = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, refresh_token: connection.credentials.refreshToken, grant_type: 'refresh_token' })
    const response = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params })
    if (!response.ok) throw new Error(`YouTube token refresh failed: ${await response.text()}`)
    const token = await response.json() as GoogleTokenResponse
    return { ...connection, expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : connection.expiresAt, credentials: { accessToken: token.access_token, refreshToken: connection.credentials.refreshToken } }
  }

  async validateConnection(connection: SocialConnection): Promise<{ active: boolean; message?: string }> {
    if (!connection.credentials?.accessToken) return { active: false, message: 'YouTube access token is missing' }
    const response = await fetch(`https://www.googleapis.com/youtube/v3/channels?part=id&mine=true`, { headers: { authorization: `Bearer ${connection.credentials.accessToken}` } })
    return response.ok ? { active: true } : { active: false, message: await response.text() }
  }

  async publish(connection: SocialConnection, input: ProviderPostInput): Promise<ProviderPublishResult> {
    if (!connection.credentials?.accessToken) throw new Error('YouTube access token is missing')
    const asset = input.assets.find((item) => item.kind === 'video')
    if (!asset?.storageKey.startsWith('http')) throw new Error('YouTube publishing requires a publicly readable video URL')
    const mediaResponse = await fetch(asset.storageKey)
    if (!mediaResponse.ok) throw new Error(`Could not fetch video for YouTube upload: ${mediaResponse.status}`)
    const media = new Uint8Array(await mediaResponse.arrayBuffer())
    const configuration = input.configuration ?? {}
    const metadata = { snippet: { title: configuration.title ?? (input.caption.slice(0, 100) || 'Untitled video'), description: configuration.description ?? input.caption, tags: configuration.tags, categoryId: configuration.category ?? '22' }, status: { privacyStatus: configuration.privacy ?? 'private', selfDeclaredMadeForKids: configuration.madeForKids ?? false } }
    const boundary = `post_bridge_${crypto.randomUUID()}`
    const multipart = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${asset.mimeType || 'video/*'}\r\n\r\n`), Buffer.from(media), Buffer.from(`\r\n--${boundary}--\r\n`)] )
    const url = 'https://www.googleapis.com/upload/youtube/v3/videos?part=snippet,status&uploadType=multipart'
    const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${connection.credentials.accessToken}`, 'content-type': `multipart/related; boundary=${boundary}` }, body: multipart })
    if (!response.ok) throw new Error(`YouTube upload failed: ${await response.text()}`)
    const result = await response.json() as { id: string }
    return { providerPostId: result.id, providerUrl: `https://www.youtube.com/watch?v=${result.id}` }
  }

  private async getChannel(accessToken: string): Promise<{ id: string; title?: string; customUrl?: string }> {
    const response = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { authorization: `Bearer ${accessToken}` } })
    if (!response.ok) throw new Error(`YouTube channel lookup failed: ${await response.text()}`)
    const channel = (await response.json() as YouTubeChannelResponse).items?.[0]
    if (!channel) throw new Error('No YouTube channel is available for this Google account')
    return { id: channel.id, title: channel.snippet?.title, customUrl: channel.snippet?.customUrl }
  }
}
