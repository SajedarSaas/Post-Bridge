import { createProviderRegistry } from '@post-bridge/integrations'
import { PostService, PublishingQueue, RecurringScheduleService } from '@post-bridge/server-services'
import { PostgresStore } from '../../../server/db/src/postgres.js'

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for the scheduled worker')

const store = new PostgresStore(process.env.DATABASE_URL)
const providers = createProviderRegistry({ allowFakes: false })
const queue = new PublishingQueue(store)
const service = new PostService(store, store, providers, queue)
const recurringSchedules = new RecurringScheduleService(store)

async function runOnce(): Promise<number> {
  await store.recoverStale(new Date().toISOString(), 5 * 60_000)
  await recurringSchedules.materializeDue(new Date().toISOString(), 25, (input) => service.create(input))
  const jobs = await store.claimDue(new Date().toISOString(), 25)
  let succeeded = 0; let failed = 0; let maxLagMs = 0
  for (const job of jobs) {
    const lagMs = Math.max(0, Date.now() - Date.parse(job.runAt)); maxLagMs = Math.max(maxLagMs, lagMs)
    const provider = (await store.getById(job.postId))?.destinations.find((destination) => destination.id === job.destinationId)?.provider ?? 'unknown'
    try {
      const destination = await service.publishDestination(job.postId, job.destinationId)
      if (destination.status === 'failed') throw new Error(destination.errorMessage ?? 'Provider publish failed')
      await store.complete(job.id)
      succeeded += 1
      process.stdout.write(`${JSON.stringify({ timestamp: new Date().toISOString(), service: 'post-bridge-worker', event: 'publish_result', provider, status: 'success', jobId: job.id, queueLagMs: lagMs })}\n`)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown publishing error'
      const retryAt = job.attemptCount < 3 ? new Date(Date.now() + (2 ** Math.max(0, job.attemptCount - 1)) * 60_000).toISOString() : undefined
      await store.fail(job.id, message, retryAt)
      failed += 1
      process.stderr.write(`${JSON.stringify({ timestamp: new Date().toISOString(), service: 'post-bridge-worker', event: 'publish_result', provider, status: 'failure', jobId: job.id, queueLagMs: lagMs, retryAt, error: message })}\n`)
    }
  }
  if (jobs.length) process.stdout.write(`${JSON.stringify({ timestamp: new Date().toISOString(), service: 'post-bridge-worker', event: 'worker_cycle', claimed: jobs.length, succeeded, failed, maxQueueLagMs: maxLagMs })}\n`)
  return jobs.length
}

console.log('Publishing worker started')
setInterval(() => { void runOnce().catch((error) => console.error('Worker cycle failed', error)) }, 10_000)
void runOnce()
