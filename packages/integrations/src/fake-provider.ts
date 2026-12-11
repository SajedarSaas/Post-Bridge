import type { Provider, SocialConnection } from '@post-bridge/domain'
import type { OAuthStart, ProviderCapabilities, ProviderPostInput, ProviderPublishResult, SocialProviderAdapter } from './provider.js'

export class FakeProvider implements SocialProviderAdapter {
  readonly capabilities: ProviderCapabilities

  constructor(readonly provider: Provider) {
    this.capabilities = {
      providers: [provider],
      mediaKinds: ['image', 'video'],
      supportsScheduling: false,
    }
  }

  async startOAuth(_input: { workspaceId: string; redirectUri: string }): Promise<OAuthStart> {
    return { authorizationUrl: `https://example.test/oauth/${this.provider}`, state: crypto.randomUUID() }
  }

  async exchangeOAuthCode(_input: { code: string; state: string; metadata?: Record<string, string> }): Promise<SocialConnection> {
    return {
      id: crypto.randomUUID(), workspaceId: 'demo-workspace', provider: this.provider,
      providerAccountId: crypto.randomUUID(), displayName: `Demo ${this.provider}`,
      status: 'active', expiresAt: null, scopes: ['publish'],
    }
  }

  async refreshConnection(connection: SocialConnection): Promise<SocialConnection> { return connection }

  async validateConnection(_connection: SocialConnection): Promise<{ active: boolean; message?: string }> { return { active: true } }

  async publish(_connection: SocialConnection, _input: ProviderPostInput): Promise<ProviderPublishResult> {
    return { providerPostId: `demo-${crypto.randomUUID()}`, providerUrl: 'https://example.test/published' }
  }
}
