import type { Provider, SocialConnection } from '@post-bridge/domain'
import type { OAuthStart, ProviderCapabilities, ProviderPostInput, ProviderPublishResult, SocialProviderAdapter } from './provider.js'

type ThreadsToken = { access_token: string; expires_in?: number }
type ThreadsProfile = { id: string; username?: string }

function credentials(): { clientId: string; clientSecret: string; redirectUri: string } {
  const clientId = process.env.THREADS_CLIENT_ID
  const clientSecret = process.env.THREADS_CLIENT_SECRET
  const redirectUri = process.env.THREADS_REDIRECT_URI
  if (!clientId || !clientSecret || !redirectUri) throw new Error('Missing Threads OAuth configuration')
  return { clientId, clientSecret, redirectUri }
}

export class ThreadsProvider implements SocialProviderAdapter {
  readonly provider: Provider = 'threads'
  readonly capabilities: ProviderCapabilities = { providers: ['threads'], mediaKinds: ['image', 'video'], supportsScheduling: false, maxCaptionLength: 500 }

  async startOAuth(input: { workspaceId: string; redirectUri?: string }): Promise<OAuthStart> {
    const config = credentials()
    const state = `${input.workspaceId}.${crypto.randomUUID()}`
    const params = new URLSearchParams({ client_id: config.clientId, redirect_uri: input.redirectUri ?? config.redirectUri, scope: 'threads_basic,threads_content_publish', response_type: 'code', state })
    return { authorizationUrl: `https://threads.net/oauth/authorize?${params}`, state }
  }

  async exchangeOAuthCode(input: { code: string; state: string }): Promise<SocialConnection> {
    const config = credentials()
    const params = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, code: input.code, grant_type: 'authorization_code', redirect_uri: config.redirectUri })
    const response = await fetch('https://graph.threads.net/oauth/access_token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params })
    if (!response.ok) throw new Error(`Threads OAuth token exchange failed: ${await response.text()}`)
    const shortLived = await response.json() as ThreadsToken
    const longLivedParams = new URLSearchParams({ grant_type: 'th_exchange_token', client_secret: config.clientSecret, access_token: shortLived.access_token })
    const longLivedResponse = await fetch(`https://graph.threads.net/access_token?${longLivedParams}`)
    const token = longLivedResponse.ok ? await longLivedResponse.json() as ThreadsToken : shortLived
    const profile = await this.profile(token.access_token)
    return { id: crypto.randomUUID(), workspaceId: input.state.split('.')[0], provider: 'threads', providerAccountId: profile.id, displayName: profile.username ?? profile.id, username: profile.username, status: 'active', expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : null, scopes: ['threads_basic', 'threads_content_publish'], credentials: { accessToken: token.access_token } }
  }

  async refreshConnection(connection: SocialConnection): Promise<SocialConnection> {
    if (!connection.credentials?.accessToken) return connection
    const params = new URLSearchParams({ grant_type: 'th_refresh_token', access_token: connection.credentials.accessToken })
    const response = await fetch(`https://graph.threads.net/refresh_access_token?${params}`, { headers: { authorization: `Bearer ${connection.credentials.accessToken}` } })
    if (!response.ok) throw new Error(`Threads token refresh failed: ${await response.text()}`)
    const token = await response.json() as ThreadsToken
    return { ...connection, expiresAt: token.expires_in ? new Date(Date.now() + token.expires_in * 1000).toISOString() : connection.expiresAt, credentials: { accessToken: token.access_token } }
  }

  async validateConnection(connection: SocialConnection): Promise<{ active: boolean; message?: string }> {
    if (!connection.credentials?.accessToken) return { active: false, message: 'Threads access token is missing' }
    try { await this.profile(connection.credentials.accessToken); return { active: true } } catch (error) { return { active: false, message: error instanceof Error ? error.message : 'Threads validation failed' } }
  }

  async publish(connection: SocialConnection, input: ProviderPostInput): Promise<ProviderPublishResult> {
    if (!connection.credentials?.accessToken) throw new Error('Threads access token is missing')
    if (input.assets.length > 1) throw new Error('Threads supports one image or video asset per post')
    const config = input.configuration ?? {}
    const asset = input.assets[0]
    if (asset && !['image', 'video'].includes(asset.kind) || asset && !asset.storageKey.startsWith('http')) throw new Error('Threads media requires a public image or video URL')
    const mediaType = asset ? asset.kind === 'video' ? 'VIDEO' : 'IMAGE' : 'TEXT'
    const createParams = new URLSearchParams({ media_type: mediaType, text: input.caption, access_token: connection.credentials.accessToken })
    if (config.destinationLink) createParams.set('link_attachment', config.destinationLink)
    if (asset) createParams.set(asset.kind === 'video' ? 'video_url' : 'image_url', asset.storageKey)
    const containerResponse = await fetch(`https://graph.threads.net/${connection.providerAccountId}/threads`, { method: 'POST', body: createParams })
    if (!containerResponse.ok) throw new Error(`Threads container creation failed: ${await containerResponse.text()}`)
    const container = await containerResponse.json() as { id: string }
    if (asset) await this.waitForContainer(connection.credentials.accessToken, container.id)
    const publishParams = new URLSearchParams({ creation_id: container.id, access_token: connection.credentials.accessToken })
    const publishResponse = await fetch(`https://graph.threads.net/${connection.providerAccountId}/threads_publish`, { method: 'POST', body: publishParams })
    if (!publishResponse.ok) throw new Error(`Threads publish failed: ${await publishResponse.text()}`)
    const result = await publishResponse.json() as { id: string }
    return { providerPostId: result.id, providerUrl: `https://www.threads.net/@${connection.username ?? connection.providerAccountId}/post/${result.id}` }
  }

  private async waitForContainer(accessToken: string, containerId: string): Promise<void> {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const params = new URLSearchParams({ fields: 'status,error_message', access_token: accessToken })
      const response = await fetch(`https://graph.threads.net/${containerId}?${params}`)
      if (!response.ok) throw new Error(`Threads media status check failed: ${await response.text()}`)
      const status = await response.json() as { status?: string; error_message?: string }
      if (status.status === 'FINISHED' || status.status === 'PUBLISHED') return
      if (status.status === 'ERROR' || status.status === 'EXPIRED') throw new Error(`Threads media processing failed: ${status.error_message ?? status.status}`)
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    throw new Error('Threads media processing did not finish within the provider window')
  }

  private async profile(accessToken: string): Promise<ThreadsProfile> {
    const params = new URLSearchParams({ fields: 'id,username', access_token: accessToken })
    const response = await fetch(`https://graph.threads.net/me?${params}`)
    if (!response.ok) throw new Error(`Threads profile lookup failed: ${await response.text()}`)
    return await response.json() as ThreadsProfile
  }
}
