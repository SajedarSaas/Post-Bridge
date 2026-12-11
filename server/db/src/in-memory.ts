import type { AccountGroup, CreatePostInput, Post, PostDestination, SocialConnection } from '@post-bridge/domain'
import type { AccountGroupRepository, ConnectionRepository, PostRepository } from '@post-bridge/server-services'
import type { PublishingJob, PublishingJobStore } from '@post-bridge/server-services'
import type { RecurringSchedule, RecurringScheduleRepository } from '@post-bridge/server-services'
import { nextOccurrence } from '@post-bridge/server-services'

export class InMemoryStore implements PostRepository, ConnectionRepository, PublishingJobStore, AccountGroupRepository, RecurringScheduleRepository {
  private readonly posts = new Map<string, Post>()
  private readonly connections = new Map<string, SocialConnection>()
  private readonly jobs = new Map<string, PublishingJob>()
  private readonly groups = new Map<string, AccountGroup>()
  private readonly recurringSchedules = new Map<string, RecurringSchedule>()

  addConnection(connection: SocialConnection): void {
    this.connections.set(connection.id, connection)
  }

  async saveConnection(connection: SocialConnection): Promise<void> { this.addConnection(connection) }

  async enqueue(input: Omit<PublishingJob, 'id' | 'status' | 'attemptCount'>): Promise<PublishingJob> {
    const existing = [...this.jobs.values()].find((job) => job.idempotencyKey === input.idempotencyKey)
    if (existing) return existing
    const job: PublishingJob = { ...input, id: crypto.randomUUID(), status: 'queued', attemptCount: 0 }
    this.jobs.set(job.id, job)
    return job
  }

  async claimDue(now: string, limit: number): Promise<PublishingJob[]> {
    const due = [...this.jobs.values()].filter((job) => job.status === 'queued' && Date.parse(job.runAt) <= Date.parse(now)).slice(0, limit)
    due.forEach((job) => { job.status = 'running'; job.lockedAt = new Date().toISOString(); job.attemptCount += 1 })
    return due
  }

  async complete(jobId: string): Promise<void> { const job = this.jobs.get(jobId); if (job) { job.status = 'complete'; job.lockedAt = undefined } }

  async fail(jobId: string, error: string, retryAt?: string): Promise<void> { const job = this.jobs.get(jobId); if (job) { job.status = retryAt ? 'queued' : 'failed'; job.lastError = error; job.lockedAt = undefined; if (retryAt) job.runAt = retryAt } }

  async cancelForPost(postId: string): Promise<void> { for (const job of this.jobs.values()) if (job.postId === postId && (job.status === 'queued' || job.status === 'running')) { job.status = 'cancelled'; job.lastError = 'Cancelled by workspace user' } }

  async recoverStale(now: string, staleAfterMs: number): Promise<number> { const cutoff = Date.parse(now) - staleAfterMs; let recovered = 0; for (const job of this.jobs.values()) if (job.status === 'running' && job.lockedAt && Date.parse(job.lockedAt) <= cutoff) { job.status = 'queued'; job.lockedAt = undefined; job.runAt = now; job.lastError = 'Recovered after a worker interruption'; recovered += 1 } return recovered }

  async createSchedule(input: Omit<RecurringSchedule, 'id' | 'createdAt' | 'updatedAt'>): Promise<RecurringSchedule> {
    const now = new Date().toISOString()
    const schedule: RecurringSchedule = { ...input, id: crypto.randomUUID(), createdAt: now, updatedAt: now, template: structuredClone(input.template) }
    this.recurringSchedules.set(schedule.id, schedule)
    return structuredClone(schedule)
  }

  async listSchedules(workspaceId: string): Promise<RecurringSchedule[]> { return [...this.recurringSchedules.values()].filter((schedule) => schedule.workspaceId === workspaceId).map((schedule) => structuredClone(schedule)) }
  async getSchedule(id: string, workspaceId: string): Promise<RecurringSchedule | null> { const schedule = this.recurringSchedules.get(id); return schedule?.workspaceId === workspaceId ? structuredClone(schedule) : null }
  async updateSchedule(id: string, workspaceId: string, update: Partial<Pick<RecurringSchedule, 'template' | 'frequency' | 'interval' | 'nextRunAt' | 'active'>>): Promise<RecurringSchedule | null> {
    const schedule = this.recurringSchedules.get(id)
    if (!schedule || schedule.workspaceId !== workspaceId) return null
    Object.assign(schedule, update, { updatedAt: new Date().toISOString() })
    return structuredClone(schedule)
  }
  async deleteSchedule(id: string, workspaceId: string): Promise<boolean> { const schedule = this.recurringSchedules.get(id); return Boolean(schedule?.workspaceId === workspaceId && this.recurringSchedules.delete(id)) }
  async claimDueSchedules(now: string, limit: number): Promise<RecurringSchedule[]> {
    const due = [...this.recurringSchedules.values()].filter((schedule) => schedule.active && Date.parse(schedule.nextRunAt) <= Date.parse(now)).sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt)).slice(0, limit)
    const claimed = due.map((schedule) => structuredClone(schedule))
    due.forEach((schedule) => { schedule.nextRunAt = nextOccurrence(schedule.nextRunAt, schedule.frequency, schedule.interval); schedule.updatedAt = new Date().toISOString() })
    return claimed
  }

  async create(input: CreatePostInput): Promise<Post> {
    const now = new Date().toISOString()
    const id = crypto.randomUUID()
    const post: Post = {
      id,
      workspaceId: input.workspaceId,
      authorId: input.authorId,
      caption: input.caption,
      status: input.isDraft ? 'draft' : input.scheduledFor ? 'queued' : 'publishing',
      scheduledFor: input.scheduledFor ?? null,
      assets: input.assets ?? [],
      destinations: input.destinations.map((destination) => ({
        id: crypto.randomUUID(),
        postId: id,
        connectionId: destination.connectionId,
        provider: destination.provider,
        textOverride: destination.textOverride,
        configuration: destination.configuration,
        status: input.isDraft ? 'pending' : 'pending',
        attemptCount: 0,
      })),
      source: input.source,
      isDraft: input.isDraft,
      createdAt: now,
      updatedAt: now,
    }
    this.posts.set(id, post)
    return post
  }

  async getById(postId: string): Promise<Post | null> {
    return this.posts.get(postId) ?? null
  }

  async list(workspaceId: string, filters: { status?: Post['status']; from?: string; to?: string; limit?: number; offset?: number } = {}): Promise<Post[]> {
    const limit = Math.min(Math.max(Math.trunc(filters.limit ?? 50), 1), 100)
    const offset = Math.max(Math.trunc(filters.offset ?? 0), 0)
    return [...this.posts.values()].filter((post) => post.workspaceId === workspaceId && (!filters.status || post.status === filters.status) && (!filters.from || !post.scheduledFor || post.scheduledFor >= filters.from) && (!filters.to || !post.scheduledFor || post.scheduledFor <= filters.to)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(offset, offset + limit)
  }

  async updatePost(postId: string, workspaceId: string, update: { caption?: string; scheduledFor?: string | null; isDraft?: boolean }): Promise<Post | null> {
    const post = this.posts.get(postId)
    if (!post || post.workspaceId !== workspaceId) return null
    if (update.caption !== undefined) post.caption = update.caption
    if (update.scheduledFor !== undefined) post.scheduledFor = update.scheduledFor
    if (update.isDraft !== undefined) { post.isDraft = update.isDraft; post.status = update.isDraft ? 'draft' : post.scheduledFor ? 'queued' : post.status }
    post.updatedAt = new Date().toISOString()
    return post
  }

  async deletePost(postId: string, workspaceId: string): Promise<boolean> {
    const post = this.posts.get(postId)
    if (!post || post.workspaceId !== workspaceId) return false
    return this.posts.delete(postId)
  }

  async getConnectionById(connectionId: string): Promise<SocialConnection | null> {
    return this.connections.get(connectionId) ?? null
  }

  async listConnections(workspaceId: string): Promise<SocialConnection[]> { return [...this.connections.values()].filter((connection) => connection.workspaceId === workspaceId) }

  async listGroups(workspaceId: string): Promise<AccountGroup[]> { return [...this.groups.values()].filter((group) => group.workspaceId === workspaceId).map((group) => ({ ...group, connectionIds: [...group.connectionIds] })) }

  async createGroup(workspaceId: string, name: string, connectionIds: string[]): Promise<AccountGroup> {
    const connections = await this.listConnections(workspaceId)
    if (connectionIds.some((id) => !connections.some((connection) => connection.id === id))) throw new Error('One or more accounts do not belong to this workspace')
    const now = new Date().toISOString(); const group: AccountGroup = { id: crypto.randomUUID(), workspaceId, name, connectionIds, createdAt: now, updatedAt: now }; this.groups.set(group.id, group); return group
  }

  async deleteGroup(workspaceId: string, groupId: string): Promise<boolean> { const group = this.groups.get(groupId); if (!group || group.workspaceId !== workspaceId) return false; return this.groups.delete(groupId) }

  async deleteConnection(connectionId: string, workspaceId: string): Promise<boolean> { const connection = this.connections.get(connectionId); if (!connection || connection.workspaceId !== workspaceId) return false; return this.connections.delete(connectionId) }

  async updateDestination(destinationId: string, update: Partial<PostDestination>): Promise<PostDestination> {
    for (const post of this.posts.values()) {
      const destination = post.destinations.find((item) => item.id === destinationId)
      if (destination) {
        Object.assign(destination, update)
        post.updatedAt = new Date().toISOString()
        return destination
      }
    }
    throw new Error('Destination not found')
  }

  async updateStatus(postId: string, status: Post['status']): Promise<void> {
    const post = this.posts.get(postId)
    if (!post) throw new Error('Post not found')
    post.status = status
    post.updatedAt = new Date().toISOString()
  }

}
