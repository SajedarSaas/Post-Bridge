import type { PlatformConfiguration, PostAsset, Provider, SocialConnection } from '@post-bridge/domain'
import { requireProviderCredentials } from './provider.js'
import type { OAuthStart, ProviderCapabilities, ProviderPostInput, ProviderPublishResult, SocialProviderAdapter } from './provider.js'

type MetaTokenResponse = { access_token: string; token_type?: string; expires_in?: number }
type MetaAccount = { id: string; name?: string; access_token?: string; instagram_business_account?: { id: string } }

export class MetaProvider implements SocialProviderAdapter {
  readonly capabilities: ProviderCapabilities

  constructor(readonly provider: Extract<Provider, 'facebook' | 'instagram'>) {
    this.capabilities = { providers: [provider], mediaKinds: ['image', 'video'], supportsScheduling: false }
  }

  async startOAuth(input: { workspaceId: string; redirectUri?: string }): Promise<OAuthStart> {
    const config = requireProviderCredentials(this.provider)
    const state = `${input.workspaceId}.${crypto.randomUUID()}`
    const scopes = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'instagram_basic', 'instagram_content_publish']
    const params = new URLSearchParams({ client_id: config.clientId, redirect_uri: input.redirectUri ?? config.redirectUri, state, scope: scopes.join(',') })
    return { authorizationUrl: `https://www.facebook.com/${config.graphVersion}/dialog/oauth?${params}`, state }
  }

  async exchangeOAuthCode(input: { code: string; state: string }): Promise<SocialConnection> {
    const config = requireProviderCredentials(this.provider)
    const tokenParams = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri, code: input.code })
    const tokenResponse = await fetch(`https://graph.facebook.com/${config.graphVersion}/oauth/access_token?${tokenParams}`)
    if (!tokenResponse.ok) throw new Error(`Meta OAuth token exchange failed: ${await tokenResponse.text()}`)
    const token = await tokenResponse.json() as MetaTokenResponse
    const accountsResponse = await fetch(`https://graph.facebook.com/${config.graphVersion}/me/accounts?fields=id,name,access_token,instagram_business_account&access_token=${encodeURIComponent(token.access_token)}`)
    if (!accountsResponse.ok) throw new Error(`Meta account lookup failed: ${await accountsResponse.text()}`)
    const accounts = (await accountsResponse.json() as { data: MetaAccount[] }).data ?? []
    const account = this.provider === 'instagram' ? accounts.find((item) => item.instagram_business_account) : accounts[0]
    if (!account) throw new Error(this.provider === 'instagram' ? 'No Instagram Professional account connected to a Facebook Page' : 'No Facebook Page available for this user')
    const providerAccountId = this.provider === 'instagram' ? account.instagram_business_account!.id : account.id
    return {
      id: crypto.randomUUID(), workspaceId: input.state.split('.')[0], provider: this.provider,
      providerAccountId, displayName: account.name ?? providerAccountId, status: 'active', expiresAt: null,
      scopes: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'instagram_basic', 'instagram_content_publish'],
      credentials: { accessToken: account.access_token ?? token.access_token },
    }
  }

  async refreshConnection(connection: SocialConnection): Promise<SocialConnection> { return connection }

  async validateConnection(connection: SocialConnection): Promise<{ active: boolean; message?: string }> {
    if (!connection.credentials?.accessToken) return { active: false, message: 'Meta access token is missing' }
    const config = requireProviderCredentials(this.provider)
    const response = await fetch(`https://graph.facebook.com/${config.graphVersion}/${connection.providerAccountId}?fields=id&access_token=${encodeURIComponent(connection.credentials.accessToken)}`)
    return response.ok ? { active: true } : { active: false, message: await response.text() }
  }

  async publish(connection: SocialConnection, input: ProviderPostInput): Promise<ProviderPublishResult> {
    if (!connection.credentials?.accessToken) throw new Error('Meta access token is missing')
    const config = requireProviderCredentials(this.provider)
    if (this.provider === 'facebook') return this.publishFacebook(config.graphVersion, connection, input)
    return this.publishInstagram(config.graphVersion, connection, input)
  }

  private async publishFacebook(version: string, connection: SocialConnection, input: ProviderPostInput): Promise<ProviderPublishResult> {
    const asset = input.assets[0]
    const endpoint = asset?.kind === 'image' ? `${connection.providerAccountId}/photos` : `${connection.providerAccountId}/feed`
    const body = new URLSearchParams({ message: input.caption, access_token: connection.credentials!.accessToken })
    if (asset?.storageKey.startsWith('http')) body.set(asset.kind === 'image' ? 'url' : 'link', asset.storageKey)
    const response = await fetch(`https://graph.facebook.com/${version}/${endpoint}`, { method: 'POST', body })
    if (!response.ok) throw new Error(`Facebook publish failed: ${await response.text()}`)
    const result = await response.json() as { id: string; post_id?: string }
    return { providerPostId: result.post_id ?? result.id, providerUrl: `https://www.facebook.com/${result.post_id ?? result.id}` }
  }

  private async publishInstagram(version: string, connection: SocialConnection, input: ProviderPostInput): Promise<ProviderPublishResult> {
    const asset = input.assets[0]
    if (!asset?.storageKey.startsWith('http')) throw new Error('Instagram publishing requires a public media URL')
    const createParams = new URLSearchParams({ access_token: connection.credentials!.accessToken, caption: input.caption })
    createParams.set(asset.kind === 'video' ? 'media_type' : 'image_url', asset.kind === 'video' ? 'REELS' : asset.storageKey)
    if (asset.kind === 'video') createParams.set('video_url', asset.storageKey)
    const containerResponse = await fetch(`https://graph.facebook.com/${version}/${connection.providerAccountId}/media`, { method: 'POST', body: createParams })
    if (!containerResponse.ok) throw new Error(`Instagram media container failed: ${await containerResponse.text()}`)
    const container = await containerResponse.json() as { id: string }
    const publishParams = new URLSearchParams({ creation_id: container.id, access_token: connection.credentials!.accessToken })
    const publishResponse = await fetch(`https://graph.facebook.com/${version}/${connection.providerAccountId}/media_publish`, { method: 'POST', body: publishParams })
    if (!publishResponse.ok) throw new Error(`Instagram publish failed: ${await publishResponse.text()}`)
    const result = await publishResponse.json() as { id: string }
    return { providerPostId: result.id, providerUrl: `https://www.instagram.com/p/${result.id}` }
  }
}
