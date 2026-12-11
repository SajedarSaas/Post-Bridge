import { derivePostStatus, validatePostForDestinations, type CreatePostInput, type Post, type PostDestination } from '@post-bridge/domain'
import type { SocialProviderAdapter } from '@post-bridge/integrations'
import type { PublishingQueue } from './publishing-queue.js'

export interface PostRepository {
  create(input: CreatePostInput): Promise<Post>
  getById(postId: string): Promise<Post | null>
  list(workspaceId: string, filters?: { status?: Post['status']; from?: string; to?: string; limit?: number; offset?: number }): Promise<Post[]>
  updatePost(postId: string, workspaceId: string, update: { caption?: string; scheduledFor?: string | null; isDraft?: boolean }): Promise<Post | null>
  deletePost(postId: string, workspaceId: string): Promise<boolean>
  updateDestination(destinationId: string, update: Partial<PostDestination>): Promise<PostDestination>
  updateStatus(postId: string, status: Post['status']): Promise<void>
}

export interface ConnectionRepository {
  getConnectionById(connectionId: string): Promise<import('@post-bridge/domain').SocialConnection | null>
  listConnections(workspaceId: string): Promise<import('@post-bridge/domain').SocialConnection[]>
  saveConnection(connection: import('@post-bridge/domain').SocialConnection): Promise<void>
  deleteConnection(connectionId: string, workspaceId: string): Promise<boolean>
}

export class PostService {
  constructor(
    private readonly posts: PostRepository,
    private readonly connections: ConnectionRepository,
    private readonly providers: Map<string, SocialProviderAdapter>,
    private readonly queue?: PublishingQueue,
  ) {}

  async create(input: CreatePostInput): Promise<Post> {
    const assetIds = input.assetIds ?? input.assets?.map((asset) => asset.id) ?? []
    if (!input.caption.trim() && assetIds.length === 0) {
      throw new Error('A post needs a caption or at least one media asset')
    }
    if (input.destinations.length === 0) {
      throw new Error('Select at least one publishing destination')
    }
    if (input.source === 'dashboard') {
      const providers = new Set<string>()
      const duplicate = input.destinations.find((destination) => {
        if (providers.has(destination.provider)) return true
        providers.add(destination.provider)
        return false
      })
      if (duplicate) throw new Error(`${duplicate.provider}: select only one account per platform in the dashboard; use the API for explicit multi-account targeting`)
    }
    const assets = input.assets ?? assetIds.map((id) => ({ id, storageKey: id, kind: 'image' as const, mimeType: 'image/*', byteSize: 0 }))
    const issues = validatePostForDestinations({ ...input, assets })
    if (issues.length > 0) {
      throw new Error(issues.map((issue) => `${issue.provider}: ${issue.message}`).join('; '))
    }
    const post = await this.posts.create(input)
    if (this.queue) await this.queue.enqueuePost(post)
    return post
  }

  async updatePost(postId: string, workspaceId: string, update: { caption?: string; scheduledFor?: string | null; isDraft?: boolean }): Promise<Post | null> {
    const post = await this.posts.updatePost(postId, workspaceId, update)
    if (post && this.queue) {
      await this.queue.cancelPost(post.id)
      await this.queue.enqueuePost(post)
    }
    return post
  }

  async cancelPost(postId: string, workspaceId: string): Promise<Post | null> {
    const post = await this.posts.getById(postId)
    if (!post || post.workspaceId !== workspaceId) return null
    if (post.status === 'published') throw new Error('Published posts cannot be cancelled')
    if (this.queue) await this.queue.cancelPost(post.id)
    for (const destination of post.destinations) await this.posts.updateDestination(destination.id, { status: 'cancelled' })
    await this.posts.updateStatus(post.id, 'cancelled')
    return this.posts.getById(post.id)
  }

  async deletePost(postId: string, workspaceId: string): Promise<boolean> {
    const post = await this.posts.getById(postId)
    if (!post || post.workspaceId !== workspaceId) return false
    if (this.queue) await this.queue.cancelPost(post.id)
    return this.posts.deletePost(postId, workspaceId)
  }

  async publishDestination(postId: string, destinationId: string): Promise<PostDestination> {
    const post = await this.posts.getById(postId)
    if (!post) throw new Error('Post not found')

    const destination = post.destinations.find((item) => item.id === destinationId)
    if (!destination) throw new Error('Destination not found')
    if (post.status === 'cancelled' || destination.status === 'cancelled') return destination
    if (destination.status === 'published') return destination

    let connection = await this.connections.getConnectionById(destination.connectionId)
    if (!connection) throw new Error('Social connection not found')

    const adapter = this.providers.get(destination.provider)
    if (!adapter) throw new Error(`No adapter registered for ${destination.provider}`)

    await this.posts.updateDestination(destination.id, { status: 'publishing', attemptCount: destination.attemptCount + 1 })

    try {
      if (connection.expiresAt && Date.parse(connection.expiresAt) <= Date.now() + 2 * 60 * 1000) {
        try {
          const refreshed = await adapter.refreshConnection(connection)
          connection = refreshed
          await this.connections.saveConnection(refreshed)
        } catch (error) {
          await this.connections.saveConnection({ ...connection, status: 'needs_reconnect' })
          throw error
        }
      }
      const result = await adapter.publish(connection, {
        caption: destination.textOverride ?? post.caption,
        assets: post.assets,
        scheduledFor: post.scheduledFor,
        configuration: destination.configuration,
      })
      const updated = await this.posts.updateDestination(destination.id, {
        status: 'published',
        providerPostId: result.providerPostId,
        providerUrl: result.providerUrl,
        publishedAt: new Date().toISOString(),
      })
      const refreshed = post.destinations.map((item) => item.id === updated.id ? updated : item)
      await this.posts.updateStatus(post.id, derivePostStatus(refreshed, post.scheduledFor))
      return updated
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown provider error'
      // Authentication failures need a recovery path at the account level.
      // Keep ordinary provider errors as post failures without hiding them
      // behind a reconnect prompt.
      if (/\b(401|403)\b|unauthori[sz]ed|access token|refresh token|token expired|invalid token|permission denied/i.test(message)) {
        await this.connections.saveConnection({ ...connection, status: 'needs_reconnect' })
      }
      const updated = await this.posts.updateDestination(destination.id, {
        status: 'failed',
        errorCode: 'PROVIDER_PUBLISH_FAILED',
        errorMessage: message,
      })
      await this.posts.updateStatus(post.id, 'failed')
      return updated
    }
  }
}
