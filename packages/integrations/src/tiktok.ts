import type { Provider, SocialConnection } from '@post-bridge/domain'
import type { OAuthStart, ProviderCapabilities, ProviderPostInput, ProviderPublishResult, SocialProviderAdapter } from './provider.js'

type TikTokTokenResponse = { access_token: string; refresh_token?: string; expires_in?: number; refresh_expires_in?: number }
type TikTokUserResponse = { data?: { user?: { open_id?: string; display_name?: string; username?: string } } }

function tiktokCredentials(): { clientKey: string; clientSecret: string; redirectUri: string } {
  const clientKey = process.env.TIKTOK_CLIENT_KEY
  const clientSecret = process.env.TIKTOK_CLIENT_SECRET
  const redirectUri = process.env.TIKTOK_REDIRECT_URI
  if (!clientKey || !clientSecret || !redirectUri) throw new Error('Missing TikTok OAuth configuration')
  return { clientKey, clientSecret, redirectUri }
}

export class TikTokProvider implements SocialProviderAdapter {
  readonly provider: Provider = 'tiktok'
  readonly capabilities: ProviderCapabilities = { providers: ['tiktok'], mediaKinds: ['video'], supportsScheduling: false }

  async startOAuth(input: { workspaceId: string; redirectUri?: string }): Promise<OAuthStart> {
    const config = tiktokCredentials()
    const state = `${input.workspaceId}.${crypto.randomUUID()}`
    const params = new URLSearchParams({ client_key: config.clientKey, response_type: 'code', scope: 'user.info.basic,video.publish', redirect_uri: input.redirectUri ?? config.redirectUri, state })
    return { authorizationUrl: `https://www.tiktok.com/v2/auth/authorize/?${params}`, state }
  }

  async exchangeOAuthCode(input: { code: string; state: string }): Promise<SocialConnection> {
    const config = tiktokCredentials()
    const params = new URLSearchParams({ client_key: config.clientKey, client_secret: config.clientSecret, code: input.code, grant_type: 'authorization_code', redirect_uri: config.redirectUri })
    const response = await fetch('https://open.tiktokapis.com/v2/oauth/token/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params })
    if (!response.ok) throw new Error(`TikTok OAuth token exchange failed: ${await response.text()}`)
    const token = await response.json() as TikTokTokenResponse
    const user = await this.getUser(token.access_token)
    const accountId = user.open_id
    if (!accountId) throw new Error('TikTok did not return an account identifier')
    return { id: crypto.randomUUID(), workspaceId: input.state.split('.')[0], provider: 'tiktok', providerAccountId: accountId, displayName: user.display_name ?? accountId, username: user.username, status: 'active', expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : null, scopes: ['user.info.basic', 'video.publish'], credentials: { accessToken: token.access_token, refreshToken: token.refresh_token } }
  }

  async refreshConnection(connection: SocialConnection): Promise<SocialConnection> {
    if (!connection.credentials?.refreshToken) return connection
    const config = tiktokCredentials()
    const params = new URLSearchParams({ client_key: config.clientKey, client_secret: config.clientSecret, grant_type: 'refresh_token', refresh_token: connection.credentials.refreshToken })
    const response = await fetch('https://open.tiktokapis.com/v2/oauth/token/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params })
    if (!response.ok) throw new Error(`TikTok token refresh failed: ${await response.text()}`)
    const token = await response.json() as TikTokTokenResponse
    return { ...connection, expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : connection.expiresAt, credentials: { accessToken: token.access_token, refreshToken: token.refresh_token ?? connection.credentials.refreshToken } }
  }

  async validateConnection(connection: SocialConnection): Promise<{ active: boolean; message?: string }> {
    if (!connection.credentials?.accessToken) return { active: false, message: 'TikTok access token is missing' }
    const response = await fetch('https://open.tiktokapis.com/v2/user/info/?fields=open_id', { headers: { authorization: `Bearer ${connection.credentials.accessToken}` } })
    return response.ok ? { active: true } : { active: false, message: await response.text() }
  }

  async publish(connection: SocialConnection, input: ProviderPostInput): Promise<ProviderPublishResult> {
    if (!connection.credentials?.accessToken) throw new Error('TikTok access token is missing')
    const asset = input.assets.find((item) => item.kind === 'video')
    if (!asset?.storageKey.startsWith('http')) throw new Error('TikTok direct posting requires a publicly readable video URL')
    const configuration = input.configuration ?? {}
    const body = { post_info: { title: input.caption, privacy_level: configuration.privacy === 'private' ? 'SELF_ONLY' : 'PUBLIC_TO_EVERYONE', disable_comment: configuration.allowComments === false, disable_duet: configuration.allowDuet === false, disable_stitch: configuration.allowStitch === false, brand_content_toggle: configuration.brandedContent === true, brand_organic_toggle: configuration.aiGeneratedContent === true }, source_info: { source: 'PULL_FROM_URL', video_url: asset.storageKey } }
    const response = await fetch('https://open.tiktokapis.com/v2/post/publish/video/init/', { method: 'POST', headers: { authorization: `Bearer ${connection.credentials.accessToken}`, 'content-type': 'application/json; charset=UTF-8' }, body: JSON.stringify(body) })
    if (!response.ok) throw new Error(`TikTok publish failed: ${await response.text()}`)
    const result = await response.json() as { data?: { publish_id?: string }; error?: { message?: string } }
    if (!result.data?.publish_id) throw new Error(result.error?.message ?? 'TikTok did not return a publish id')
    return { providerPostId: result.data.publish_id, providerUrl: undefined }
  }

  private async getUser(accessToken: string): Promise<{ open_id?: string; display_name?: string; username?: string }> {
    const response = await fetch('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,username', { headers: { authorization: `Bearer ${accessToken}` } })
    if (!response.ok) throw new Error(`TikTok account lookup failed: ${await response.text()}`)
    return (await response.json() as TikTokUserResponse).data?.user ?? {}
  }
}
