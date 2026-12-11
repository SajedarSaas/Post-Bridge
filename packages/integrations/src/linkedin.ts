import type { Provider, SocialConnection } from '@post-bridge/domain'
import type { OAuthStart, ProviderCapabilities, ProviderPostInput, ProviderPublishResult, SocialProviderAdapter } from './provider.js'

type LinkedInTokenResponse = { access_token: string; expires_in?: number; refresh_token?: string }
type LinkedInProfile = { sub: string; name?: string; email?: string }

function credentials(): { clientId: string; clientSecret: string; redirectUri: string } {
  const clientId = process.env.LINKEDIN_CLIENT_ID
  const clientSecret = process.env.LINKEDIN_CLIENT_SECRET
  const redirectUri = process.env.LINKEDIN_REDIRECT_URI
  if (!clientId || !clientSecret || !redirectUri) throw new Error('Missing LinkedIn OAuth configuration')
  return { clientId, clientSecret, redirectUri }
}

export class LinkedInProvider implements SocialProviderAdapter {
  readonly provider: Provider = 'linkedin'
  readonly capabilities: ProviderCapabilities = { providers: ['linkedin'], mediaKinds: ['image'], supportsScheduling: false, maxCaptionLength: 3000 }

  async startOAuth(input: { workspaceId: string; redirectUri?: string }): Promise<OAuthStart> {
    const config = credentials()
    const state = `${input.workspaceId}.${crypto.randomUUID()}`
    const params = new URLSearchParams({ response_type: 'code', client_id: config.clientId, redirect_uri: input.redirectUri ?? config.redirectUri, state, scope: 'openid profile email w_member_social' })
    return { authorizationUrl: `https://www.linkedin.com/oauth/v2/authorization?${params}`, state }
  }

  async exchangeOAuthCode(input: { code: string; state: string }): Promise<SocialConnection> {
    const config = credentials()
    const params = new URLSearchParams({ grant_type: 'authorization_code', code: input.code, client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri })
    const response = await fetch('https://www.linkedin.com/oauth/v2/accessToken', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params })
    if (!response.ok) throw new Error(`LinkedIn OAuth token exchange failed: ${await response.text()}`)
    const token = await response.json() as LinkedInTokenResponse
    const profile = await this.profile(token.access_token)
    return { id: crypto.randomUUID(), workspaceId: input.state.split('.')[0], provider: 'linkedin', providerAccountId: profile.sub, displayName: profile.name ?? profile.sub, username: profile.email, status: 'active', expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : null, scopes: ['openid', 'profile', 'email', 'w_member_social'], credentials: { accessToken: token.access_token, refreshToken: token.refresh_token } }
  }

  async refreshConnection(connection: SocialConnection): Promise<SocialConnection> {
    if (!connection.credentials?.refreshToken) return connection
    const config = credentials()
    const params = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: connection.credentials.refreshToken, client_id: config.clientId, client_secret: config.clientSecret })
    const response = await fetch('https://www.linkedin.com/oauth/v2/accessToken', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params })
    if (!response.ok) throw new Error(`LinkedIn token refresh failed: ${await response.text()}`)
    const token = await response.json() as LinkedInTokenResponse
    return { ...connection, expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : connection.expiresAt, credentials: { accessToken: token.access_token, refreshToken: token.refresh_token ?? connection.credentials.refreshToken } }
  }

  async validateConnection(connection: SocialConnection): Promise<{ active: boolean; message?: string }> {
    if (!connection.credentials?.accessToken) return { active: false, message: 'LinkedIn access token is missing' }
    try { await this.profile(connection.credentials.accessToken); return { active: true } } catch (error) { return { active: false, message: error instanceof Error ? error.message : 'LinkedIn validation failed' } }
  }

  async publish(connection: SocialConnection, input: ProviderPostInput): Promise<ProviderPublishResult> {
    if (!connection.credentials?.accessToken) throw new Error('LinkedIn access token is missing')
    const link = input.configuration?.destinationLink
    const asset = input.assets[0]
    if (input.assets.length > 1) throw new Error('LinkedIn supports one image or PDF document per post')
    if (asset && asset.mimeType !== 'application/pdf' && asset.kind !== 'image') throw new Error('LinkedIn supports image or PDF media only')
    const uploaded = asset ? await this.uploadAsset(connection, asset.storageKey, asset.mimeType) : undefined
    const shareContent = uploaded
      ? { shareCommentary: { text: input.caption }, shareMediaCategory: asset?.mimeType === 'application/pdf' ? 'DOCUMENT' : 'IMAGE', media: [{ status: 'READY', media: uploaded, title: { text: input.configuration?.title ?? input.caption.slice(0, 200) }, description: { text: input.caption } }] }
      : link ? { shareCommentary: { text: input.caption }, shareMediaCategory: 'ARTICLE', media: [{ status: 'READY', originalUrl: link, title: { text: input.caption.slice(0, 200) } }] } : { shareCommentary: { text: input.caption }, shareMediaCategory: 'NONE' }
    const response = await fetch('https://api.linkedin.com/v2/ugcPosts', { method: 'POST', headers: { authorization: `Bearer ${connection.credentials.accessToken}`, 'content-type': 'application/json', 'x-restli-protocol-version': '2.0.0' }, body: JSON.stringify({ author: `urn:li:person:${connection.providerAccountId}`, lifecycleState: 'PUBLISHED', specificContent: { 'com.linkedin.ugc.ShareContent': shareContent }, visibility: { 'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC' } }) })
    if (!response.ok) throw new Error(`LinkedIn publish failed: ${await response.text()}`)
    const providerPostId = response.headers.get('x-restli-id') ?? (await response.json().catch(() => ({})) as { id?: string }).id
    if (!providerPostId) throw new Error('LinkedIn publish succeeded without a post identifier')
    return { providerPostId, providerUrl: `https://www.linkedin.com/feed/update/${encodeURIComponent(providerPostId)}` }
  }

  private async uploadAsset(connection: SocialConnection, storageKey: string, mimeType: string): Promise<string> {
    if (!storageKey.startsWith('http://') && !storageKey.startsWith('https://')) throw new Error('LinkedIn media requires a public media URL')
    const recipe = mimeType === 'application/pdf' ? 'urn:li:digitalmediaRecipe:feedshare-document' : 'urn:li:digitalmediaRecipe:feedshare-image'
    const token = connection.credentials?.accessToken
    const register = await fetch('https://api.linkedin.com/v2/assets?action=registerUpload', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ registerUploadRequest: { recipes: [recipe], owner: `urn:li:person:${connection.providerAccountId}`, serviceRelationships: [{ relationshipType: 'OWNER', identifier: 'urn:li:userGeneratedContent' }] } }) })
    if (!register.ok) throw new Error(`LinkedIn media registration failed: ${await register.text()}`)
    const details = await register.json() as { value?: { asset?: string; uploadMechanism?: { 'com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest'?: { uploadUrl?: string } } } }
    const asset = details.value?.asset
    const uploadUrl = details.value?.uploadMechanism?.['com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest']?.uploadUrl
    if (!asset || !uploadUrl) throw new Error('LinkedIn media registration returned no upload target')
    const source = await fetch(storageKey)
    if (!source.ok) throw new Error(`LinkedIn could not fetch media source: ${source.status}`)
    const bytes = await source.arrayBuffer()
    const upload = await fetch(uploadUrl, { method: 'PUT', headers: { 'content-type': mimeType }, body: bytes })
    if (!upload.ok) throw new Error(`LinkedIn media upload failed: ${await upload.text()}`)
    return asset
  }

  private async profile(accessToken: string): Promise<LinkedInProfile> {
    const response = await fetch('https://api.linkedin.com/v2/userinfo', { headers: { authorization: `Bearer ${accessToken}` } })
    if (!response.ok) throw new Error(`LinkedIn profile lookup failed: ${await response.text()}`)
    return await response.json() as LinkedInProfile
  }
}
