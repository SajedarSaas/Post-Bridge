import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { PROVIDERS, validatePostForDestinations, type Provider, type SocialConnection } from '@post-bridge/domain'
import type { ProviderPostInput, ProviderPublishResult, SocialProviderAdapter } from '../packages/integrations/src/provider.js'
import { FakeProvider } from '../packages/integrations/src/fake-provider.js'
import { PostService } from '../server/services/src/post-service.js'
import { InMemoryStore } from '../server/db/src/in-memory.js'
import { FileMediaStore, inspectImageDimensions } from '../server/media/src/index.js'
import { AnalyticsService, InMemoryAnalyticsRepository } from '../packages/analytics/src/index.js'
import { ApiKeyService } from '../server/api-keys/src/index.js'

function connection(id: string, provider: Provider): SocialConnection {
  return { id, workspaceId: 'workspace-test', provider, providerAccountId: `account-${id}`, displayName: `Test ${provider}`, status: 'active', expiresAt: null, scopes: ['publish'] }
}

class FailingProvider extends FakeProvider {
  constructor(private readonly failure: string) { super('instagram') }
  override async publish(_connection: SocialConnection, _input: ProviderPostInput): Promise<ProviderPublishResult> { throw new Error(this.failure) }
}

class RefreshingProvider extends FakeProvider {
  refreshed = false
  constructor() { super('facebook') }
  override async refreshConnection(connection: SocialConnection): Promise<SocialConnection> { this.refreshed = true; return { ...connection, expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() } }
}

test('publishing queue is idempotent for the same post destination', async () => {
  const store = new InMemoryStore()
  const input = { postId: 'post-1', destinationId: 'destination-1', runAt: new Date().toISOString(), idempotencyKey: 'post-1:destination-1' }
  const first = await store.enqueue(input)
  const second = await store.enqueue(input)
  assert.equal(second.id, first.id)
})

test('destination failure is isolated and authentication errors request reconnection', async () => {
  const store = new InMemoryStore()
  const facebook = connection('facebook-1', 'facebook')
  const instagram = connection('instagram-1', 'instagram')
  await store.saveConnection(facebook); await store.saveConnection(instagram)
  const providers = new Map<string, SocialProviderAdapter>([['facebook', new FakeProvider('facebook')], ['instagram', new FailingProvider('401 access token expired')]])
  const service = new PostService(store, store, providers)
  const post = await service.create({ workspaceId: 'workspace-test', authorId: 'user-1', caption: 'Hello from the core-loop test', assets: [{ id: 'asset-1', storageKey: 'workspace-test/asset-1/photo.png', kind: 'image', mimeType: 'image/png', byteSize: 4 }], destinations: [{ connectionId: facebook.id, provider: 'facebook' }, { connectionId: instagram.id, provider: 'instagram' }], source: 'api' })
  const published = await service.publishDestination(post.id, post.destinations[0].id)
  const failed = await service.publishDestination(post.id, post.destinations[1].id)
  assert.equal(published.status, 'published')
  assert.equal(failed.status, 'failed')
  assert.equal((await store.getConnectionById(instagram.id))?.status, 'needs_reconnect')
})

test('fake provider satisfies the adapter contract for a supported platform', async () => {
  const provider = new FakeProvider('youtube')
  const started = await provider.startOAuth({ workspaceId: 'workspace-test', redirectUri: 'http://localhost/callback' })
  assert.match(started.authorizationUrl, /youtube/)
  assert.equal((await provider.validateConnection(connection('youtube-1', 'youtube'))).active, true)
  assert.ok((await provider.publish(connection('youtube-1', 'youtube'), { caption: 'test', assets: [] })).providerPostId)
})

test('all supported providers satisfy the common adapter contract', async () => {
  for (const providerName of PROVIDERS) {
    const provider = new FakeProvider(providerName)
    const started = await provider.startOAuth({ workspaceId: 'workspace-test', redirectUri: 'http://localhost/callback' })
    assert.match(started.authorizationUrl, new RegExp(providerName))
    const account = connection(`${providerName}-1`, providerName)
    assert.equal((await provider.validateConnection(account)).active, true)
    const result = await provider.publish(account, { caption: `contract test for ${providerName}`, assets: [] })
    assert.ok(result.providerPostId)
  }
})

test('uploaded media is readable through an expiring signed public URL', async () => {
  const root = await mkdtemp(`${tmpdir()}\\post-bridge-media-`)
  try {
    const media = new FileMediaStore(root, 'test-media-secret')
    const upload = await media.createSignedUpload({ workspaceId: 'workspace-test', fileName: 'photo.png', mimeType: 'image/png', byteSize: 12 }, 'https://app.example.test')
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    const token = new URL(upload.objectKey).searchParams.get('token')
    assert.ok(token)
    await media.completeUpload(upload.assetId, bytes, new URL(upload.uploadUrl).searchParams.get('token') ?? undefined)
    assert.deepEqual((await media.getPublic(upload.assetId, token!))?.bytes, bytes)
    assert.equal(await media.getPublic(upload.assetId, 'invalid'), null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('media inspection extracts dimensions from supported image headers', () => {
  const png = Buffer.alloc(24); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png); png.writeUInt32BE(1080, 16); png.writeUInt32BE(1920, 20)
  assert.deepEqual(inspectImageDimensions('image/png', png), { width: 1080, height: 1920 })
  const webp = Buffer.alloc(30); webp.write('RIFF', 0); webp.write('WEBP', 8); webp.write('VP8X', 12); webp.writeUIntLE(1079, 24, 3); webp.writeUIntLE(1919, 27, 3)
  assert.deepEqual(inspectImageDimensions('image/webp', webp), { width: 1080, height: 1920 })
})

test('platform media validation rejects incompatible assets before publish', () => {
  const issues = validatePostForDestinations({ caption: 'A short caption', assets: [{ id: 'asset-1', storageKey: 'asset-1', kind: 'image', mimeType: 'image/png', byteSize: 12 }], destinations: [{ provider: 'youtube' }, { provider: 'pinterest' }] })
  assert.equal(issues.some((issue) => issue.provider === 'youtube' && issue.code === 'MEDIA_TYPE_INVALID'), true)
  assert.equal(issues.some((issue) => issue.provider === 'pinterest'), false)
  const durationIssues = validatePostForDestinations({ caption: 'Short', assets: [{ id: 'video-1', storageKey: 'video-1', kind: 'video', mimeType: 'video/mp4', byteSize: 100, durationSeconds: 601 }], destinations: [{ provider: 'tiktok' }] })
  assert.equal(durationIssues[0]?.code, 'MEDIA_DURATION_INVALID')
})

test('analytics sync is throttled per account', async () => {
  const analytics = new AnalyticsService(new InMemoryAnalyticsRepository())
  await analytics.sync('workspace-test', 'facebook', ['account-1'])
  await assert.rejects(() => analytics.sync('workspace-test', 'facebook', ['account-1']), /once every 30 minutes/)
})

test('API keys enforce the ten requests per second window', async () => {
  const keys = new ApiKeyService()
  const created = await keys.create('workspace-test', 'test')
  for (let index = 0; index < 10; index += 1) assert.equal(await keys.consumeRateLimit(created.record.id, 10), true)
  assert.equal(await keys.consumeRateLimit(created.record.id, 10), false)
})

test('publishing refreshes connections that are about to expire', async () => {
  const store = new InMemoryStore(); const account = connection('facebook-expiring', 'facebook'); account.expiresAt = new Date(Date.now() + 30_000).toISOString(); await store.saveConnection(account)
  const provider = new RefreshingProvider(); const service = new PostService(store, store, new Map([['facebook', provider]]))
  const post = await service.create({ workspaceId: 'workspace-test', authorId: 'user-1', caption: 'Refresh before publish', assets: [], destinations: [{ connectionId: account.id, provider: 'facebook' }], source: 'api' })
  const result = await service.publishDestination(post.id, post.destinations[0].id)
  assert.equal(result.status, 'published'); assert.equal(provider.refreshed, true); assert.equal((await store.getConnectionById(account.id))?.status, 'active')
})
