import type { MediaKind, PlatformConfiguration, PostAsset, Provider, SocialConnection } from '@post-bridge/domain'

export interface OAuthStart {
  authorizationUrl: string
  state: string
  metadata?: Record<string, string>
}

export interface ProviderPostInput {
  caption: string
  assets: PostAsset[]
  scheduledFor?: string | null
  configuration?: PlatformConfiguration
}

export interface ProviderPublishResult {
  providerPostId: string
  providerUrl?: string
}

export interface ProviderCapabilities {
  providers: Provider[]
  mediaKinds: MediaKind[]
  maxCaptionLength?: number
  supportsScheduling: boolean
}

export interface SocialProviderAdapter {
  readonly provider: Provider
  readonly capabilities: ProviderCapabilities
  startOAuth(input: { workspaceId: string; redirectUri: string }): Promise<OAuthStart>
  exchangeOAuthCode(input: { code: string; state: string; metadata?: Record<string, string> }): Promise<SocialConnection>
  refreshConnection(connection: SocialConnection): Promise<SocialConnection>
  validateConnection(connection: SocialConnection): Promise<{ active: boolean; message?: string }>
  publish(connection: SocialConnection, input: ProviderPostInput): Promise<ProviderPublishResult>
}

export function requireProviderCredentials(provider: Provider): { clientId: string; clientSecret: string; redirectUri: string; graphVersion: string } {
  const clientId = process.env.META_CLIENT_ID
  const clientSecret = process.env.META_CLIENT_SECRET
  const redirectUri = process.env.META_REDIRECT_URI
  if (!clientId || !clientSecret || !redirectUri) throw new Error(`Missing Meta OAuth configuration for ${provider}`)
  return { clientId, clientSecret, redirectUri, graphVersion: process.env.META_GRAPH_VERSION ?? 'v27.0' }
}
