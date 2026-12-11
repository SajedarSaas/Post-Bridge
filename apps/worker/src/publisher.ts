import type { PostService, PublishingJobStore } from '@post-bridge/server-services'
import type { PublishingJob } from '@post-bridge/server-services'

export async function processPublishingJob(job: PublishingJob, postService: PostService, queue: PublishingJobStore): Promise<void> {
  if (job.status !== 'running') return
  try {
    const destination = await postService.publishDestination(job.postId, job.destinationId)
    if (destination.status === 'failed') throw new Error(destination.errorMessage ?? 'Provider publish failed')
    await queue.complete(job.id)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown publishing error'
    const retryAt = job.attemptCount < 3 ? new Date(Date.now() + (2 ** Math.max(0, job.attemptCount - 1)) * 60_000).toISOString() : undefined
    await queue.fail(job.id, message, retryAt)
  }
}
