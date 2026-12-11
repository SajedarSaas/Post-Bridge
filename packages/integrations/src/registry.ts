import { PROVIDERS, type Provider } from '@post-bridge/domain'
import { FakeProvider } from './fake-provider.js'
import { MetaProvider } from './meta.js'
import { TikTokProvider } from './tiktok.js'
import { YouTubeProvider } from './youtube.js'
import { LinkedInProvider } from './linkedin.js'
import { PinterestProvider } from './pinterest.js'
import { ThreadsProvider } from './threads.js'
import { GoogleBusinessProvider } from './google-business.js'
import { XProvider } from './x.js'
import { BlueskyProvider } from './bluesky.js'
import type { SocialProviderAdapter } from './provider.js'

export function createProviderRegistry(options: { allowFakes?: boolean } = {}): Map<Provider, SocialProviderAdapter> {
  const allowFakes = options.allowFakes ?? (process.env.NODE_ENV !== 'production' || process.env.ALLOW_FAKE_PROVIDERS === '1')
  const registry = new Map<Provider, SocialProviderAdapter>()
  if (allowFakes) for (const provider of PROVIDERS) registry.set(provider, new FakeProvider(provider))
  if (process.env.META_CLIENT_ID && process.env.META_CLIENT_SECRET && process.env.META_REDIRECT_URI) {
    registry.set('facebook', new MetaProvider('facebook'))
    registry.set('instagram', new MetaProvider('instagram'))
  }
  if (process.env.YOUTUBE_CLIENT_ID && process.env.YOUTUBE_CLIENT_SECRET && process.env.YOUTUBE_REDIRECT_URI) registry.set('youtube', new YouTubeProvider())
  if (process.env.TIKTOK_CLIENT_KEY && process.env.TIKTOK_CLIENT_SECRET && process.env.TIKTOK_REDIRECT_URI) registry.set('tiktok', new TikTokProvider())
  if (process.env.LINKEDIN_CLIENT_ID && process.env.LINKEDIN_CLIENT_SECRET && process.env.LINKEDIN_REDIRECT_URI) registry.set('linkedin', new LinkedInProvider())
  if (process.env.PINTEREST_CLIENT_ID && process.env.PINTEREST_CLIENT_SECRET && process.env.PINTEREST_REDIRECT_URI) registry.set('pinterest', new PinterestProvider())
  if (process.env.THREADS_CLIENT_ID && process.env.THREADS_CLIENT_SECRET && process.env.THREADS_REDIRECT_URI) registry.set('threads', new ThreadsProvider())
  if (process.env.GOOGLE_BUSINESS_CLIENT_ID && process.env.GOOGLE_BUSINESS_CLIENT_SECRET && process.env.GOOGLE_BUSINESS_REDIRECT_URI) registry.set('google-business', new GoogleBusinessProvider())
  if (process.env.X_CLIENT_ID && process.env.X_REDIRECT_URI) registry.set('x', new XProvider())
  if (process.env.BLUESKY_ENABLED === '1') registry.set('bluesky', new BlueskyProvider())
  return registry
}
