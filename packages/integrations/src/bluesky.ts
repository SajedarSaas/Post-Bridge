import type { Provider, SocialConnection } from '@post-bridge/domain'
import type { OAuthStart, ProviderCapabilities, ProviderPostInput, ProviderPublishResult, SocialProviderAdapter } from './provider.js'

type Session = { accessJwt: string; refreshJwt: string; did: string; handle: string }
type RecordResponse = { uri: string; cid: string }

function serviceUrl(value?: string): string { return (value || 'https://bsky.social').replace(/\/$/, '') }

export class BlueskyProvider implements SocialProviderAdapter {
  readonly provider: Provider = 'bluesky'
  readonly capabilities: ProviderCapabilities = { providers: ['bluesky'], mediaKinds: ['image'], supportsScheduling: false, maxCaptionLength: 300 }

  async startOAuth(): Promise<OAuthStart> { throw new Error('Bluesky connections use the PDS app-password flow; OAuth server discovery is not enabled yet') }

  async authenticate(workspaceId: string, identifier: string, appPassword: string, pdsUrl = 'https://bsky.social'): Promise<SocialConnection> {
    const service = serviceUrl(pdsUrl)
    const response = await fetch(`${service}/xrpc/com.atproto.server.createSession`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier, password: appPassword }) })
    if (!response.ok) throw new Error(`Bluesky authentication failed: ${await response.text()}`)
    const session = await response.json() as Session
    return { id: crypto.randomUUID(), workspaceId, provider: 'bluesky', providerAccountId: session.did, displayName: session.handle, username: session.handle, serviceUrl: service, status: 'active', expiresAt: null, scopes: ['atproto.write'], credentials: { accessToken: session.accessJwt, refreshToken: session.refreshJwt } }
  }

  async exchangeOAuthCode(): Promise<SocialConnection> { throw new Error('Bluesky OAuth exchange is not enabled; use app-password authentication') }

  async refreshConnection(connection: SocialConnection): Promise<SocialConnection> {
    if (!connection.credentials?.refreshToken) return connection
    const response = await fetch(`${serviceUrl(connection.serviceUrl)}/xrpc/com.atproto.server.refreshSession`, { method: 'POST', headers: { authorization: `Bearer ${connection.credentials.refreshToken}` } })
    if (!response.ok) throw new Error(`Bluesky session refresh failed: ${await response.text()}`)
    const session = await response.json() as Session
    return { ...connection, credentials: { accessToken: session.accessJwt, refreshToken: session.refreshJwt } }
  }

  async validateConnection(connection: SocialConnection): Promise<{ active: boolean; message?: string }> {
    if (!connection.credentials?.accessToken) return { active: false, message: 'Bluesky access token is missing' }
    const response = await fetch(`${serviceUrl(connection.serviceUrl)}/xrpc/com.atproto.server.getSession`, { headers: { authorization: `Bearer ${connection.credentials.accessToken}` } })
    return response.ok ? { active: true } : { active: false, message: await response.text() }
  }

  async publish(connection: SocialConnection, input: ProviderPostInput): Promise<ProviderPublishResult> {
    if (!connection.credentials?.accessToken) throw new Error('Bluesky access token is missing')
    const record: Record<string, unknown> = { '$type': 'app.bsky.feed.post', text: input.caption, createdAt: new Date().toISOString() }
    const asset = input.assets.find((item) => item.kind === 'image')
    if (asset) {
      if (!asset.storageKey.startsWith('http')) throw new Error('Bluesky image posts require a publicly readable image URL')
      const mediaResponse = await fetch(asset.storageKey)
      if (!mediaResponse.ok) throw new Error(`Could not fetch Bluesky image: ${mediaResponse.status}`)
      const blobResponse = await fetch(`${serviceUrl(connection.serviceUrl)}/xrpc/com.atproto.repo.uploadBlob`, { method: 'POST', headers: { authorization: `Bearer ${connection.credentials.accessToken}`, 'content-type': asset.mimeType }, body: new Uint8Array(await mediaResponse.arrayBuffer()) })
      if (!blobResponse.ok) throw new Error(`Bluesky image upload failed: ${await blobResponse.text()}`)
      const blob = await blobResponse.json() as { blob: unknown }
      record.embed = { '$type': 'app.bsky.embed.images', images: [{ alt: input.caption.slice(0, 300), image: blob.blob }] }
    }
    const response = await fetch(`${serviceUrl(connection.serviceUrl)}/xrpc/com.atproto.repo.createRecord`, { method: 'POST', headers: { authorization: `Bearer ${connection.credentials.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ repo: connection.providerAccountId, collection: 'app.bsky.feed.post', record }) })
    if (!response.ok) throw new Error(`Bluesky publish failed: ${await response.text()}`)
    const result = await response.json() as RecordResponse
    return { providerPostId: result.uri, providerUrl: `https://bsky.app/profile/${connection.username ?? connection.providerAccountId}/post/${result.uri.split('/').pop()}` }
  }
}
