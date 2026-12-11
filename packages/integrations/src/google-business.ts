import type { Provider, SocialConnection } from '@post-bridge/domain'
import type { OAuthStart, ProviderCapabilities, ProviderPostInput, ProviderPublishResult, SocialProviderAdapter } from './provider.js'

type GoogleToken = { access_token: string; refresh_token?: string; expires_in?: number }
type GoogleAccount = { name: string }
type GoogleLocation = { name: string; title?: string }

function credentials(): { clientId: string; clientSecret: string; redirectUri: string } {
  const clientId = process.env.GOOGLE_BUSINESS_CLIENT_ID
  const clientSecret = process.env.GOOGLE_BUSINESS_CLIENT_SECRET
  const redirectUri = process.env.GOOGLE_BUSINESS_REDIRECT_URI
  if (!clientId || !clientSecret || !redirectUri) throw new Error('Missing Google Business Profile OAuth configuration')
  return { clientId, clientSecret, redirectUri }
}

export class GoogleBusinessProvider implements SocialProviderAdapter {
  readonly provider: Provider = 'google-business'
  readonly capabilities: ProviderCapabilities = { providers: ['google-business'], mediaKinds: ['image'], supportsScheduling: false, maxCaptionLength: 1500 }

  async startOAuth(input: { workspaceId: string; redirectUri?: string }): Promise<OAuthStart> {
    const config = credentials()
    const state = `${input.workspaceId}.${crypto.randomUUID()}`
    const params = new URLSearchParams({ client_id: config.clientId, redirect_uri: input.redirectUri ?? config.redirectUri, response_type: 'code', access_type: 'offline', prompt: 'consent', scope: 'https://www.googleapis.com/auth/business.manage', state })
    return { authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params}`, state }
  }

  async exchangeOAuthCode(input: { code: string; state: string }): Promise<SocialConnection> {
    const config = credentials()
    const params = new URLSearchParams({ code: input.code, client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri, grant_type: 'authorization_code' })
    const response = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params })
    if (!response.ok) throw new Error(`Google Business OAuth token exchange failed: ${await response.text()}`)
    const token = await response.json() as GoogleToken
    const locations = await this.locations(token.access_token)
    const location = locations[0]
    if (!location) throw new Error('No Google Business Profile locations are available for this account')
    return { id: crypto.randomUUID(), workspaceId: input.state.split('.')[0], provider: 'google-business', providerAccountId: location.name, displayName: location.title ?? location.name, status: 'active', expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : null, scopes: ['https://www.googleapis.com/auth/business.manage'], credentials: { accessToken: token.access_token, refreshToken: token.refresh_token } }
  }

  async refreshConnection(connection: SocialConnection): Promise<SocialConnection> {
    if (!connection.credentials?.refreshToken) return connection
    const config = credentials()
    const params = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, refresh_token: connection.credentials.refreshToken, grant_type: 'refresh_token' })
    const response = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params })
    if (!response.ok) throw new Error(`Google Business token refresh failed: ${await response.text()}`)
    const token = await response.json() as GoogleToken
    return { ...connection, expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : connection.expiresAt, credentials: { accessToken: token.access_token, refreshToken: connection.credentials.refreshToken } }
  }

  async validateConnection(connection: SocialConnection): Promise<{ active: boolean; message?: string }> {
    if (!connection.credentials?.accessToken) return { active: false, message: 'Google Business access token is missing' }
    try { await this.getLocation(connection.credentials.accessToken, connection.providerAccountId); return { active: true } } catch (error) { return { active: false, message: error instanceof Error ? error.message : 'Google Business validation failed' } }
  }

  async publish(connection: SocialConnection, input: ProviderPostInput): Promise<ProviderPublishResult> {
    if (!connection.credentials?.accessToken) throw new Error('Google Business access token is missing')
    const configuration = input.configuration ?? {}
    const body: Record<string, unknown> = { languageCode: 'en', summary: input.caption, topicType: configuration.postType === 'event' ? 'EVENT' : configuration.postType === 'offer' ? 'OFFER' : 'STANDARD' }
    if (configuration.destinationLink) body.callToAction = { actionType: 'LEARN_MORE', url: configuration.destinationLink }
    const asset = input.assets.find((item) => item.kind === 'image')
    if (asset?.storageKey.startsWith('http')) body.media = [{ mediaFormat: 'PHOTO', sourceUrl: asset.storageKey }]
    const response = await fetch(`https://mybusiness.googleapis.com/v4/${connection.providerAccountId}/localPosts`, { method: 'POST', headers: { authorization: `Bearer ${connection.credentials.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    if (!response.ok) throw new Error(`Google Business post failed: ${await response.text()}`)
    const result = await response.json() as { name?: string; searchUrl?: string }
    if (!result.name) throw new Error('Google Business publish succeeded without a post identifier')
    return { providerPostId: result.name, providerUrl: result.searchUrl }
  }

  private async locations(accessToken: string): Promise<GoogleLocation[]> {
    const accountsResponse = await fetch('https://mybusinessaccountmanagement.googleapis.com/v1/accounts', { headers: { authorization: `Bearer ${accessToken}` } })
    if (!accountsResponse.ok) throw new Error(`Google Business account lookup failed: ${await accountsResponse.text()}`)
    const accounts = (await accountsResponse.json() as { accounts?: GoogleAccount[] }).accounts ?? []
    const locations: GoogleLocation[] = []
    for (const account of accounts) {
      const response = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/${account.name}/locations?readMask=name,title`, { headers: { authorization: `Bearer ${accessToken}` } })
      if (response.ok) locations.push(...((await response.json() as { locations?: GoogleLocation[] }).locations ?? []))
    }
    return locations
  }

  private async getLocation(accessToken: string, locationName: string): Promise<GoogleLocation> {
    const response = await fetch(`https://mybusinessbusinessinformation.googleapis.com/v1/${locationName}?readMask=name,title`, { headers: { authorization: `Bearer ${accessToken}` } })
    if (!response.ok) throw new Error(`Google Business location lookup failed: ${await response.text()}`)
    return await response.json() as GoogleLocation
  }
}
