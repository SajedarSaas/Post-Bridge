import type { Post, PostDestination } from '@post-bridge/domain'

export interface PublishingJob {
  id: string
  postId: string
  destinationId: string
  runAt: string
  status: 'queued' | 'running' | 'complete' | 'failed' | 'cancelled'
  idempotencyKey: string
  attemptCount: number
  lastError?: string
  lockedAt?: string
}

export interface PublishingJobStore {
  enqueue(job: Omit<PublishingJob, 'id' | 'status' | 'attemptCount'>): Promise<PublishingJob>
  claimDue(now: string, limit: number): Promise<PublishingJob[]>
  complete(jobId: string): Promise<void>
  fail(jobId: string, error: string, retryAt?: string): Promise<void>
  cancelForPost(postId: string): Promise<void>
  recoverStale(now: string, staleAfterMs: number): Promise<number>
}

export class PublishingQueue {
  constructor(private readonly jobs: PublishingJobStore) {}

  async enqueuePost(post: Post): Promise<void> {
    if (!post.scheduledFor || post.isDraft) return
    for (const destination of post.destinations) await this.enqueueDestination(post, destination)
  }

  async enqueueDestination(post: Post, destination: PostDestination): Promise<PublishingJob> {
    return this.jobs.enqueue({
      postId: post.id,
      destinationId: destination.id,
      runAt: post.scheduledFor ?? new Date().toISOString(),
      idempotencyKey: `${post.id}:${destination.id}`,
    })
  }

  async cancelPost(postId: string): Promise<void> { await this.jobs.cancelForPost(postId) }
}
